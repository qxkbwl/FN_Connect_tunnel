'use strict';

// WebSocket entry point: authenticate the device, enforce origin/ACL policy,
// demultiplex streams and bridge them to LAN TCP sockets.

const crypto = require('node:crypto');
const dns = require('node:dns');
const net = require('node:net');
const { WebSocketServer } = require('ws');
const protocol = require('./protocol');
const { UdpAssociation } = require('./udpAssociation');
const { maskDeviceId } = require('./logger');

const WS_OPEN = 1;
const HALF_CLOSE_TIMEOUT_MS = 60000;
const CLOSE_FLUSH_TIMEOUT_MS = 60000;

function destroyOnSocketError() {
  this.destroy();
}

function swallowSocketError() {}

function parseRequestUrl(req) {
  try {
    return new URL(req.url, 'http://gateway.invalid');
  } catch {
    return null;
  }
}

function extractToken(req, url) {
  const header = req.headers.authorization;
  if (header) {
    const trimmed = header.trim();
    const bearer = /^Bearer\s+(.+)$/i.exec(trimmed);
    return (bearer ? bearer[1] : trimmed).trim();
  }
  // Query tokens are kept for compatibility; prefer the Authorization header.
  return url.searchParams.get('token');
}

// Constant-time token check across all configured devices.
function authenticateToken(token, devices) {
  if (!token) return null;
  const provided = Buffer.from(String(token), 'utf8');
  let matched = null;
  for (const device of devices) {
    const expected = Buffer.from(device.token, 'utf8');
    if (expected.length === provided.length && crypto.timingSafeEqual(expected, provided)) {
      matched = device;
    }
  }
  return matched;
}

function rejectUpgrade(socket, statusCode, statusText, body) {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const text = `${body}\n`;
  const response =
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(text)}\r\n` +
    'Connection: close\r\n' +
    'Cache-Control: no-store\r\n' +
    '\r\n' +
    text;
  try {
    socket.write(response, () => socket.destroy());
  } catch {
    socket.destroy();
  }
}

function withTimeout(promise, ms, code) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(code);
      err.code = code;
      reject(err);
    }, ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class Stream {
  constructor({ session, socket, streamId, log }) {
    this.session = session;
    this.ws = session.ws;
    this.socket = socket;
    this.streamId = streamId;
    this.log = log;
    this.limits = session.limits;
    this.seqOut = 0;
    this.seqInExpected = 0;
    this.txBytes = 0;
    this.rxBytes = 0;
    // Frames waiting to go to the client, in strict order. DATA is only
    // encoded when the per-stream client credit allows it, so a slow local
    // consumer throttles this stream alone instead of the whole WebSocket.
    this.outbound = [];
    this.queued = 0; // DATA bytes handed to ws.send whose callback has not fired
    this.pendingFrames = 0;
    this.pumping = false;
    this.clientCredit = this.limits.stream_queue_bytes;
    this.inboundCreditRemaining = this.limits.stream_queue_bytes;
    this.socketPaused = false;
    this.closeWhenFlushed = false;
    this.inboundCreditPending = 0;
    this.inboundCreditScheduled = false;
    this.inboundCreditBlocked = false;
    this.inboundCreditTimer = null;
    this.released = false;
    this.aborted = false;
    this.sentFin = false;
    this.sentClose = false;
    this.closeReason = null;
    this.halfCloseTimer = null;
    this.closeFlushTimer = null;
    this.startedAt = Date.now();

    this._onTargetData = (chunk) => this.onTargetData(chunk);
    this._onTargetEnd = () => this.onTargetEnd();
    this._onTargetClose = () => this.onTargetClose();
    this._onTargetError = (err) => this.onTargetError(err);
    this._onTargetDrain = () => this.onTargetDrain();

    socket.on('data', this._onTargetData);
    socket.on('end', this._onTargetEnd);
    socket.on('close', this._onTargetClose);
    socket.on('error', this._onTargetError);
    socket.on('drain', this._onTargetDrain);
  }

  start() {
    // Advertise the initial receive window for credit-aware clients.
    this.session.send(
      protocol.encodeCredit({ streamId: this.streamId, bytes: this.limits.stream_queue_bytes }),
    );
  }

  // ---- client -> target -------------------------------------------------

  onClientData(seq, bytes) {
    if (this.released || this.aborted) return;
    if (seq !== this.seqInExpected) {
      this.log.warn('data.sequence_mismatch', { expected: this.seqInExpected, received: seq });
      return;
    }
    const length = bytes.length;
    if (length > this.inboundCreditRemaining) {
      this.log.warn('data.credit_exceeded', {
        streamId: this.streamId,
        bytes: length,
        remaining: this.inboundCreditRemaining,
      });
      this.session.send(
        protocol.encodeClose({ streamId: this.streamId, reason: 'FLOW_CONTROL' }),
      );
      this.abort('FLOW_CONTROL');
      return;
    }
    this.seqInExpected = (this.seqInExpected + 1) >>> 0;
    if (length === 0) return;
    this.inboundCreditRemaining -= length;
    this.txBytes += length;
    this.session.txBytes += length;
    let ok = true;
    try {
      ok = this.socket.write(bytes);
    } catch {
      ok = false;
    }
    this.inboundCreditPending += length;
    if (!ok) this.inboundCreditBlocked = true;
    if (!this.inboundCreditBlocked) this.scheduleInboundCredit();
  }

  // Return client->target credit only once the target socket accepted the
  // bytes, batching per event-loop turn instead of one CREDIT per DATA frame.
  scheduleInboundCredit() {
    if (this.inboundCreditScheduled || this.released || this.aborted) return;
    this.inboundCreditScheduled = true;
    this.inboundCreditTimer = setImmediate(() => {
      this.inboundCreditTimer = null;
      this.inboundCreditScheduled = false;
      this.flushInboundCredit();
    });
    if (this.inboundCreditTimer.unref) this.inboundCreditTimer.unref();
  }

  flushInboundCredit() {
    if (this.released || this.aborted || this.inboundCreditBlocked) return;
    const n = this.inboundCreditPending;
    this.inboundCreditPending = 0;
    if (n > 0) {
      this.inboundCreditRemaining = Math.min(
        this.limits.stream_queue_bytes,
        this.inboundCreditRemaining + n,
      );
      this.session.send(protocol.encodeCredit({ streamId: this.streamId, bytes: n }));
    }
  }

  onTargetDrain() {
    if (this.released || this.aborted) return;
    this.inboundCreditBlocked = false;
    if (this.inboundCreditPending > 0) this.scheduleInboundCredit();
  }

  clearInboundCredit() {
    if (this.inboundCreditTimer) {
      clearImmediate(this.inboundCreditTimer);
      this.inboundCreditTimer = null;
    }
    this.inboundCreditScheduled = false;
    this.inboundCreditPending = 0;
  }

  onClientFin() {
    if (this.released || this.aborted) return;
    clearTimeout(this.halfCloseTimer);
    this.halfCloseTimer = null;
    try {
      this.socket.end();
    } catch {
      // socket already gone
    }
  }

  onClientClose(reason) {
    if (this.aborted || this.released) return;
    this.abort(reason || 'CLIENT_CLOSE');
  }

  // ---- target -> client -------------------------------------------------

  onTargetData(chunk) {
    if (this.released || this.aborted) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (bytes.length === 0) return;
    this.rxBytes += bytes.length;
    this.session.rxBytes += bytes.length;
    this.outbound.push({ kind: 'data', bytes, offset: 0 });
    this.pump();
    this.updateTargetPause();
  }

  onClientCredit(bytes) {
    if (this.released || this.aborted || !(bytes > 0)) return;
    this.clientCredit = Math.min(this.limits.stream_queue_bytes, this.clientCredit + bytes);
    this.pump();
    this.updateTargetPause();
  }

  onTargetEnd() {
    if (this.released || this.aborted) return;
    this.sendFinOnce();
    // Wait for the client FIN, but do not hold a half-open stream forever.
    if (!this.halfCloseTimer) {
      this.halfCloseTimer = setTimeout(() => {
        this.halfCloseTimer = null;
        this.onTargetClose();
      }, HALF_CLOSE_TIMEOUT_MS);
      this.halfCloseTimer.unref();
    }
  }

  onTargetClose() {
    if (this.released || this.aborted) return;
    this._clearHalfCloseTimer();
    this.sendFinOnce();
    this.sendCloseOnce('TARGET_CLOSED');
    // Keep the mapping alive until every queued frame (including DATA still
    // waiting for client credit) has left, otherwise late CREDIT frames
    // from the client would have no stream to land on.
    this.closeWhenFlushed = true;
    this._armCloseFlushTimer();
    this.pump();
    this.maybeFinish();
  }

  onTargetError(err) {
    if (this.released || this.aborted) return;
    this._clearHalfCloseTimer();
    this.log.warn('stream.target_error', { errorCode: err.code || 'TARGET_ERROR' });
    try {
      this.socket.destroy();
    } catch {
      // socket already gone
    }
    this.sendCloseOnce(err.code || 'TARGET_ERROR');
    this.closeWhenFlushed = true;
    this._armCloseFlushTimer();
    this.pump();
    this.maybeFinish();
  }

  _clearHalfCloseTimer() {
    if (this.halfCloseTimer) {
      clearTimeout(this.halfCloseTimer);
      this.halfCloseTimer = null;
    }
  }

  // A client that never returns credit must not pin a closed stream (and its
  // buffered DATA) in the session forever.
  _armCloseFlushTimer() {
    if (this.closeFlushTimer || this.released || this.aborted) return;
    const configured = Number(this.limits.close_flush_timeout_ms);
    const timeoutMs = Number.isFinite(configured) && configured > 0
      ? configured
      : CLOSE_FLUSH_TIMEOUT_MS;
    this.closeFlushTimer = setTimeout(() => {
      this.closeFlushTimer = null;
      if (this.released || this.aborted) return;
      this.log.warn('stream.close_timeout', {
        streamId: this.streamId,
        pendingFrames: this.pendingFrames,
        queued: this.queued,
      });
      this.session.send(protocol.encodeClose({
        streamId: this.streamId,
        reason: this.closeReason || 'CLOSE_TIMEOUT',
      }));
      this.abort('CLOSE_FLUSH_TIMEOUT');
    }, timeoutMs);
    if (this.closeFlushTimer.unref) this.closeFlushTimer.unref();
  }

  // ---- outbound queue / backpressure ------------------------------------

  pump() {
    if (this.pumping || this.aborted || this.released) return;
    this.pumping = true;
    while (!this.aborted && !this.released) {
      const item = this.outbound[0];
      if (!item) break;
      if (item.kind === 'data') {
        if (this.clientCredit <= 0) break;
        const room = Math.min(
          this.limits.stream_queue_bytes - this.queued,
          this.limits.device_queue_bytes - this.session.queuedTotal,
        );
        if (room <= 0) break;
        const remaining = item.bytes.length - item.offset;
        const n = Math.min(remaining, this.clientCredit, room);
        const part = item.offset === 0 && n === item.bytes.length
          ? item.bytes
          : item.bytes.subarray(item.offset, item.offset + n);
        const frame = protocol.encodeData({
          streamId: this.streamId,
          seq: this.seqOut,
          bytes: part,
        });
        this.seqOut = (this.seqOut + 1) >>> 0;
        this.clientCredit -= n;
        item.offset += n;
        if (item.offset >= item.bytes.length) this.outbound.shift();
        this.queued += n;
        this.session.queuedTotal += n;
        this._sendFrame(frame, () => this.onDataSent(n));
        if (this.aborted) break;
        continue;
      }
      this.outbound.shift();
      if (item.kind === 'fin') {
        this._sendFrame(protocol.encodeFin({ streamId: this.streamId }));
      } else if (item.kind === 'close') {
        this._sendFrame(protocol.encodeClose({ streamId: this.streamId, reason: item.reason }));
      }
      if (this.aborted) break;
    }
    this.pumping = false;
    if (this.aborted || this.released) return;
    this.updateTargetPause();
    this.maybeFinish();
  }

  _sendFrame(frame, onSent) {
    if (this.aborted || this.released) return;
    if (this.ws.readyState !== WS_OPEN) {
      this.abort('WS_CLOSED');
      return;
    }
    this.pendingFrames += 1;
    try {
      this.ws.send(frame, { binary: true }, (err) => {
        this.pendingFrames -= 1;
        if (err) {
          this.abort('WS_SEND_ERROR');
          return;
        }
        if (onSent) onSent();
        this.maybeFinish();
      });
    } catch {
      this.pendingFrames -= 1;
      this.abort('WS_SEND_ERROR');
    }
  }

  onDataSent(bytes) {
    if (this.aborted || this.released) return;
    this.queued = Math.max(0, this.queued - bytes);
    const before = this.session.queuedTotal;
    this.session.queuedTotal = Math.max(0, before - bytes);
    this.updateTargetPause();
    const cap = this.limits.device_queue_bytes;
    if (before >= cap && this.session.queuedTotal < cap) {
      this.session.recheckTargetPauses();
    } else {
      this.pump();
    }
  }

  updateTargetPause() {
    if (this.released || this.aborted || this.socket.destroyed) return;
    const shouldPause =
      this.clientCredit <= 0 ||
      this.queued >= this.limits.stream_queue_bytes ||
      this.session.queuedTotal >= this.limits.device_queue_bytes;
    if (shouldPause && !this.socketPaused) {
      this.socketPaused = true;
      try {
        this.socket.pause();
      } catch {
        // socket already gone
      }
    } else if (!shouldPause && this.socketPaused) {
      this.socketPaused = false;
      try {
        this.socket.resume();
      } catch {
        // socket already gone
      }
    }
  }

  // ---- lifecycle --------------------------------------------------------

  _releaseDeviceSlot() {
    const gateway = this.session.gateway;
    const deviceId = this.session.device.deviceId;
    const active = gateway.streamsByDevice.get(deviceId) || 0;
    if (active <= 1) gateway.streamsByDevice.delete(deviceId);
    else gateway.streamsByDevice.set(deviceId, active - 1);
    gateway.activeStreams -= 1;
  }

  sendFinOnce() {
    if (this.sentFin || this.aborted || this.released) return;
    this.sentFin = true;
    this.outbound.push({ kind: 'fin' });
    this.pump();
  }

  sendCloseOnce(reason) {
    if (this.sentClose || this.aborted || this.released) return;
    this.sentClose = true;
    this.closeReason = reason;
    this.outbound.push({ kind: 'close', reason });
    this.pump();
  }

  maybeFinish() {
    if (this.released || this.aborted || !this.closeWhenFlushed) return;
    if (this.outbound.length === 0 && this.pendingFrames === 0) this.release();
  }

  _finalize(reason, useCloseReason) {
    if (this.released) return;
    this.released = true;
    this._clearHalfCloseTimer();
    if (this.closeFlushTimer) {
      clearTimeout(this.closeFlushTimer);
      this.closeFlushTimer = null;
    }
    this.clearInboundCredit();
    this.session.streams.delete(this.streamId);
    this._releaseDeviceSlot();
    this.socket.removeListener('data', this._onTargetData);
    this.socket.removeListener('end', this._onTargetEnd);
    this.socket.removeListener('close', this._onTargetClose);
    this.socket.removeListener('error', this._onTargetError);
    this.socket.removeListener('drain', this._onTargetDrain);
    // Keep an error listener so a late socket error cannot crash the process,
    // but do not retain the Stream through it.
    this.socket.on('error', swallowSocketError);
    try {
      this.socket.destroy();
    } catch {
      // socket already gone
    }
    this.log.info('stream.close', {
      reason: useCloseReason && this.closeReason ? this.closeReason : reason,
      durationMs: Date.now() - this.startedAt,
      txBytes: this.txBytes,
      rxBytes: this.rxBytes,
    });
  }

  // All frames were handed to ws.send and flushed: remove the stream.
  release() {
    if (this.released) return;
    this._finalize(this.closeReason || 'TARGET_CLOSED', true);
  }

  // Hard stop: drop pending frames (client closed or websocket gone).
  abort(reason) {
    if (this.aborted || this.released) return;
    this.aborted = true;
    this._clearHalfCloseTimer();
    const before = this.session.queuedTotal;
    this.session.queuedTotal = Math.max(0, before - this.queued);
    this.queued = 0;
    this.outbound = [];
    this.pendingFrames = 0;
    this._finalize(reason, false);
    if (typeof this.session.notifyQueuedTotalDecreased === 'function') {
      this.session.notifyQueuedTotalDecreased(before);
    }
  }
}

class Session {
  constructor({ ws, device, connectionId, log, config, acl, gateway }) {
    this.ws = ws;
    this.device = device;
    this.connectionId = connectionId;
    this.log = log;
    this.config = config;
    this.acl = acl;
    this.gateway = gateway;
    this.limits = config.policy.limits;
    this.streams = new Map();
    this.pendingOpens = new Map(); // requestId -> { release, cancel }
    this.queuedTotal = 0;
    this.txBytes = 0;
    this.rxBytes = 0;
    this.closed = false;
    this.metricsTimer = null;
    this.startedAt = Date.now();
  }

  start() {
    this.send(protocol.encodeState({ stateCode: protocol.STATE.READY }));
    const interval = this.limits.metrics_interval_sec;
    if (interval > 0) {
      this.metricsTimer = setInterval(() => {
        this.send(
          protocol.encodeMetrics({
            txBytes: this.txBytes,
            rxBytes: this.rxBytes,
            activeStreams: this.streams.size,
          }),
        );
      }, interval * 1000);
      this.metricsTimer.unref();
    }
  }

  send(frame) {
    if (this.ws.readyState !== WS_OPEN) return;
    this.ws.send(frame, { binary: true }, () => {});
  }

  recheckTargetPauses() {
    if (this.closed) return;
    for (const stream of this.streams.values()) {
      if (typeof stream.updateTargetPause === 'function') stream.updateTargetPause();
      if (typeof stream.pump === 'function') stream.pump();
    }
  }

  notifyQueuedTotalDecreased(before) {
    const cap = this.limits.device_queue_bytes;
    if (!this.closed && before >= cap && this.queuedTotal < cap) {
      this.recheckTargetPauses();
    }
  }

  onMessage(data, isBinary) {
    if (!isBinary) {
      this.log.warn('ws.text_frame_rejected');
      this.ws.close(1003, 'binary frames only');
      return;
    }
    let msg;
    try {
      msg = protocol.decodeMessage(Buffer.isBuffer(data) ? data : Buffer.from(data));
    } catch (err) {
      this.log.warn('protocol.error', { errorCode: 'PROTOCOL_ERROR', detail: err.message });
      this.send(protocol.encodeState({ stateCode: protocol.STATE.ERROR, err: 'PROTOCOL_ERROR' }));
      return;
    }
    switch (msg.typeCode) {
      case protocol.TYPES.OPEN:
        this.handleOpen(msg);
        break;
      case protocol.TYPES.DATA:
        this.handleData(msg);
        break;
      case protocol.TYPES.CREDIT: {
        const stream = this.streams.get(msg.streamId);
        if (stream && typeof stream.onClientCredit === 'function') {
          stream.onClientCredit(msg.bytes);
        }
        break;
      }
      case protocol.TYPES.FIN: {
        const stream = this.streams.get(msg.streamId);
        if (stream) stream.onClientFin();
        break;
      }
      case protocol.TYPES.CLOSE: {
        const stream = this.streams.get(msg.streamId);
        if (stream) {
          stream.onClientClose(msg.reason);
        } else {
          const pending = this.pendingOpens.get(msg.streamId);
          if (pending) pending.cancel();
        }
        break;
      }
      default:
        this.log.debug('protocol.unexpected_from_client', { type: msg.type });
    }
  }

  async handleOpen(msg) {
    const requestId = msg.requestId;
    if (this.closed) return;
    if (msg.transport !== protocol.TRANSPORT.TCP && msg.transport !== protocol.TRANSPORT.UDP) {
      this.send(protocol.encodeOpenResult({ requestId, ok: 0, reason: 'TRANSPORT_UNSUPPORTED' }));
      return;
    }
    if (this.streams.has(requestId) || this.pendingOpens.has(requestId)) {
      this.send(protocol.encodeOpenResult({ requestId, ok: 0, reason: 'STREAM_EXISTS' }));
      return;
    }

    // Caps are per device (shared across its sessions), not per connection.
    const deviceId = this.device.deviceId;
    const gateway = this.gateway;
    const deviceStreams = gateway.streamsByDevice.get(deviceId) || 0;
    const devicePending = gateway.pendingByDevice.get(deviceId) || 0;
    if (deviceStreams + devicePending >= this.limits.max_streams_per_device) {
      this.send(protocol.encodeOpenResult({ requestId, ok: 0, reason: 'STREAM_LIMIT' }));
      return;
    }
    if (gateway.activeStreams + gateway.pendingTotal >= this.limits.max_streams_total) {
      this.send(protocol.encodeOpenResult({ requestId, ok: 0, reason: 'STREAM_LIMIT' }));
      return;
    }

    if (msg.transport === protocol.TRANSPORT.UDP) {
      // A UDP association has no single target: every datagram names its own,
      // and each one is checked against the ACL in UdpAssociation.
      const stream = new UdpAssociation({
        session: this,
        streamId: requestId,
        log: this.log.child({ streamId: requestId }),
      });
      this.streams.set(requestId, stream);
      gateway.activeStreams += 1;
      gateway.streamsByDevice.set(deviceId, deviceStreams + 1);
      this.send(protocol.encodeOpenResult({ requestId, ok: 1, reason: '' }));
      this.log.info('udp.open', { streamId: requestId });
      stream.start();
      return;
    }

    // Reserve the slot synchronously before the first await so a burst of OPEN
    // frames cannot overshoot the limits.
    gateway.pendingTotal += 1;
    gateway.pendingByDevice.set(deviceId, devicePending + 1);
    let pendingDone = false;
    const releasePending = () => {
      if (pendingDone) return;
      pendingDone = true;
      this.pendingOpens.delete(requestId);
      gateway.pendingTotal -= 1;
      const left = (gateway.pendingByDevice.get(deviceId) || 1) - 1;
      if (left > 0) gateway.pendingByDevice.set(deviceId, left);
      else gateway.pendingByDevice.delete(deviceId);
    };
    let settled = false;
    let cancelled = false;
    let dialSocket = null;
    let dialTimer = null;
    const cancelPending = () => {
      if (settled || pendingDone) return;
      cancelled = true;
      settled = true;
      if (dialTimer) {
        clearTimeout(dialTimer);
        dialTimer = null;
      }
      if (dialSocket) dialSocket.destroy();
      releasePending();
      this.log.debug('dial.cancelled', { requestId });
    };
    this.pendingOpens.set(requestId, {
      release: releasePending,
      cancel: cancelPending,
    });

    let ip;
    try {
      ip = await this.resolveTarget(msg.host, msg.port);
    } catch (err) {
      releasePending();
      if (cancelled || this.closed) return;
      if (err.code === 'TARGET_DENIED') {
        this.log.warn('acl.deny', {
          target: String(msg.host),
          port: msg.port,
          detail: err.detail || 'denied',
        });
        this.send(protocol.encodeOpenResult({ requestId, ok: 0, reason: 'TARGET_DENIED' }));
      } else {
        this.send(protocol.encodeOpenResult({ requestId, ok: 0, reason: 'DIAL_TIMEOUT' }));
      }
      return;
    }
    if (this.closed || cancelled || settled) {
      releasePending();
      if (dialSocket) dialSocket.destroy();
      return;
    }

    const started = Date.now();
    const socket = net.connect({ host: ip, port: msg.port, allowHalfOpen: true });
    dialSocket = socket;
    socket.setNoDelay(true);

    dialTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      dialTimer = null;
      socket.destroy();
      releasePending();
      this.log.warn('dial.timeout', { target: ip, port: msg.port, durationMs: Date.now() - started });
      this.send(protocol.encodeOpenResult({ requestId, ok: 0, reason: 'DIAL_TIMEOUT' }));
    }, this.limits.dial_timeout_ms);
    if (dialTimer.unref) dialTimer.unref();

    const onDialError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(dialTimer);
      dialTimer = null;
      socket.destroy();
      releasePending();
      this.log.warn('dial.failed', {
        target: ip,
        port: msg.port,
        errorCode: err.code || 'DIAL_FAILED',
        durationMs: Date.now() - started,
      });
      this.send(protocol.encodeOpenResult({ requestId, ok: 0, reason: 'TARGET_REFUSED' }));
    };
    const onDialClose = () => {
      if (settled) return;
      settled = true;
      clearTimeout(dialTimer);
      dialTimer = null;
      releasePending();
    };
    socket.once('error', onDialError);
    socket.once('close', onDialClose);

    socket.once('connect', () => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(dialTimer);
      dialTimer = null;
      socket.removeListener('error', onDialError);
      socket.removeListener('close', onDialClose);
      releasePending();
      if (this.closed || cancelled) {
        socket.destroy();
        return;
      }
      const stream = new Stream({
        session: this,
        socket,
        streamId: requestId,
        log: this.log.child({ streamId: requestId }),
      });
      this.streams.set(requestId, stream);
      gateway.activeStreams += 1;
      gateway.streamsByDevice.set(deviceId, (gateway.streamsByDevice.get(deviceId) || 0) + 1);
      this.log.info('dial.ok', {
        target: ip,
        port: msg.port,
        streamId: requestId,
        durationMs: Date.now() - started,
      });
      this.send(protocol.encodeOpenResult({ requestId, ok: 1, reason: '' }));
      stream.start();
    });
  }

  async resolveTarget(host, port, transport = 'tcp') {
    const text = String(host ?? '').trim();
    if (!text) {
      const err = new Error('empty host');
      err.code = 'TARGET_DENIED';
      err.detail = 'empty-host';
      throw err;
    }
    if (net.isIP(text)) {
      const verdict = this.acl.check(text, port, transport);
      if (!verdict.allowed) {
        const err = new Error('target denied');
        err.code = 'TARGET_DENIED';
        err.detail = verdict.detail;
        throw err;
      }
      return text;
    }

    let addresses;
    try {
      addresses = await withTimeout(
        dns.promises.lookup(text, { all: true, verbatim: true }),
        this.limits.dial_timeout_ms,
        'DIAL_TIMEOUT',
      );
    } catch (err) {
      const out = new Error('dns failed');
      out.code = err.code === 'DIAL_TIMEOUT' ? 'DIAL_TIMEOUT' : 'TARGET_DENIED';
      out.detail = 'dns-failed';
      throw out;
    }

    let detail = 'not-in-allowlist';
    for (const { address } of addresses) {
      const verdict = this.acl.check(address, port, transport);
      if (verdict.allowed) return address;
      detail = verdict.detail;
    }
    const err = new Error('resolved target denied');
    err.code = 'TARGET_DENIED';
    err.detail = detail;
    throw err;
  }

  handleData(msg) {
    const stream = this.streams.get(msg.streamId);
    if (!stream) {
      this.log.debug('data.unknown_stream', { streamId: msg.streamId });
      return;
    }
    stream.onClientData(msg.seq, msg.bytes);
  }

  onWsClose(code) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.metricsTimer);
    this.metricsTimer = null;
    for (const pending of [...this.pendingOpens.values()]) pending.cancel();
    for (const stream of [...this.streams.values()]) stream.abort('WS_CLOSED');
    this.streams.clear();
    this.log.info('session.close', {
      closeCode: code,
      durationMs: Date.now() - this.startedAt,
      txBytes: this.txBytes,
      rxBytes: this.rxBytes,
    });
  }
}

function createWispHandler({ config, logger, acl }) {
  const limits = config.policy.limits;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: limits.max_frame_bytes,
    perMessageDeflate: false,
  });
  const gateway = {
    activeStreams: 0,
    connections: 0,
    pendingTotal: 0,
    pendingByDevice: new Map(),
    streamsByDevice: new Map(),
  };

  wss.on('error', (err) => logger.warn('ws.server_error', { errorCode: err.code || 'WS_ERROR' }));

  function handleUpgrade(req, socket, head) {
    socket.on('error', destroyOnSocketError);
    const url = parseRequestUrl(req);
    if (!url) {
      rejectUpgrade(socket, 400, 'Bad Request', 'bad request');
      return;
    }
    const pathName = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
    if (pathName !== config.path) {
      rejectUpgrade(socket, 404, 'Not Found', 'not found');
      return;
    }

    const origin = req.headers.origin;
    if (origin) {
      if (!config.policy.allowed_origins.includes(origin)) {
        logger.warn('ws.reject', { reason: 'APP_ORIGIN_MISMATCH', path: pathName });
        rejectUpgrade(socket, 403, 'Forbidden', 'origin not allowed');
        return;
      }
    } else if (config.policy.require_origin) {
      logger.warn('ws.reject', { reason: 'APP_ORIGIN_MISMATCH', path: pathName });
      rejectUpgrade(socket, 403, 'Forbidden', 'origin required');
      return;
    }

    let device;
    if (config.authorization.required) {
      const token = extractToken(req, url);
      // Read devices at upgrade time: the first-run setup page can install a
      // private token in the live config without restarting the server.
      device = authenticateToken(token, config.authorization.devices);
      if (!device) {
        logger.warn('ws.reject', {
          reason: token ? 'AUTH_DENIED' : 'AUTH_REQUIRED',
          path: pathName,
        });
        rejectUpgrade(socket, 403, 'Forbidden', 'unauthorized');
        return;
      }
    } else {
      device = { deviceId: 'anonymous' };
    }

    if (gateway.connections >= limits.max_connections) {
      logger.warn('ws.reject', { reason: 'TOO_MANY_CONNECTIONS', path: pathName });
      rejectUpgrade(socket, 503, 'Service Unavailable', 'too many connections');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, device));
  }

  function onConnection(ws, device) {
    gateway.connections += 1;
    const connectionId = crypto.randomUUID();
    const log = logger.child({ deviceId: maskDeviceId(device.deviceId), connectionId });
    const session = new Session({
      ws,
      device,
      connectionId,
      log,
      config,
      acl,
      gateway,
    });
    log.info('session.open', {});

    ws.on('message', (data, isBinary) => session.onMessage(data, isBinary));
    ws.on('error', (err) => log.warn('ws.error', { errorCode: err.code || 'WS_ERROR' }));
    ws.on('close', (code) => {
      session.onWsClose(code);
      gateway.connections -= 1;
    });

    const heartbeatSec = limits.heartbeat_interval_sec;
    if (heartbeatSec > 0) {
      // Tolerate one missed pong round: a paused/busy client gets ~3
      // heartbeat intervals before the socket is torn down.
      ws.isAlive = true;
      let missed = 0;
      ws.on('pong', () => {
        ws.isAlive = true;
        missed = 0;
      });
      const timer = setInterval(() => {
        if (ws.isAlive === false) {
          missed += 1;
          if (missed >= 2) {
            ws.terminate();
            return;
          }
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          // socket already gone
        }
      }, heartbeatSec * 1000);
      timer.unref();
      ws.on('close', () => clearInterval(timer));
    }

    session.start();
  }

  return { handleUpgrade, wss, gateway };
}

module.exports = { createWispHandler, Session, Stream };
