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
  socket.write(response, () => socket.destroy());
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
    this.queue = [];
    this.queued = 0;
    this.pumping = false;
    this.released = false;
    this.aborted = false;
    this.sentFin = false;
    this.sentClose = false;
    this.closeReason = null;
    this.wsPaused = false;
    this.halfCloseTimer = null;
    this.startedAt = Date.now();

    socket.on('data', (chunk) => this.onTargetData(chunk));
    socket.on('end', () => this.onTargetEnd());
    socket.on('close', () => this.onTargetClose());
    socket.on('error', (err) => this.onTargetError(err));
    socket.on('drain', () => this.resumeWs());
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
    this.seqInExpected = (this.seqInExpected + 1) >>> 0;
    const length = bytes.length;
    if (length === 0) return;
    this.txBytes += length;
    this.session.txBytes += length;
    if (!this.socket.write(bytes)) this.pauseWs();
    this.session.send(protocol.encodeCredit({ streamId: this.streamId, bytes: length }));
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
    if (this.aborted) return;
    this.abort(reason || 'CLIENT_CLOSE');
  }

  // ---- target -> client -------------------------------------------------

  onTargetData(chunk) {
    if (this.released || this.aborted) return;
    const frame = protocol.encodeData({ streamId: this.streamId, seq: this.seqOut, bytes: chunk });
    this.seqOut = (this.seqOut + 1) >>> 0;
    this.rxBytes += chunk.length;
    this.session.rxBytes += chunk.length;
    this.enqueue(frame, chunk.length);
  }

  onTargetEnd() {
    if (this.released || this.aborted) return;
    this.sendFinOnce();
    // Wait for the client FIN, but do not hold a half-open stream forever.
    if (!this.halfCloseTimer) {
      this.halfCloseTimer = setTimeout(() => this.onTargetClose(), 60000);
      this.halfCloseTimer.unref();
    }
  }

  onTargetClose() {
    if (this.released) return;
    this.sendFinOnce();
    this.sendCloseOnce('TARGET_CLOSED');
    this.release();
  }

  onTargetError(err) {
    if (this.released) return;
    this.log.warn('stream.target_error', { errorCode: err.code || 'TARGET_ERROR' });
    this.sendCloseOnce(err.code || 'TARGET_ERROR');
    this.release();
  }

  // ---- outbound queue / backpressure ------------------------------------

  enqueue(frame, bytes) {
    if (this.aborted) return;
    this.queue.push({ frame, bytes });
    this.queued += bytes;
    this.session.queuedTotal += bytes;
    this.pump();
    this.maybePauseSocket();
  }

  pump() {
    if (this.pumping || this.aborted) return;
    this.pumping = true;
    const step = () => {
      if (this.aborted) {
        this.pumping = false;
        return;
      }
      const item = this.queue.shift();
      if (!item) {
        this.pumping = false;
        this.maybeResumeSocket();
        return;
      }
      this.ws.send(item.frame, { binary: true }, (err) => {
        // abort() may already have zeroed the queued counters.
        if (!this.aborted) {
          this.queued -= item.bytes;
          this.session.queuedTotal -= item.bytes;
        }
        if (err) {
          this.abort('WS_SEND_ERROR');
          return;
        }
        if (this.aborted) return;
        step();
      });
    };
    step();
  }

  maybePauseSocket() {
    if (this.released) return;
    const overStream = this.queued > this.limits.stream_queue_bytes;
    const overDevice = this.session.queuedTotal > this.limits.device_queue_bytes;
    if ((overStream || overDevice) && !this.socket.isPaused()) this.socket.pause();
  }

  maybeResumeSocket() {
    if (this.released) return;
    if (
      this.queued <= this.limits.stream_queue_bytes &&
      this.session.queuedTotal <= this.limits.device_queue_bytes &&
      this.socket.isPaused()
    ) {
      this.socket.resume();
    }
  }

  pauseWs() {
    if (this.wsPaused || this.aborted) return;
    this.wsPaused = true;
    this.session.pauseWs();
  }

  resumeWs() {
    if (!this.wsPaused) return;
    this.wsPaused = false;
    this.session.resumeWs();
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
    if (this.sentFin) return;
    this.sentFin = true;
    this.enqueue(protocol.encodeFin({ streamId: this.streamId }), 0);
  }

  sendCloseOnce(reason) {
    if (this.sentClose) return;
    this.sentClose = true;
    this.closeReason = reason;
    this.enqueue(protocol.encodeClose({ streamId: this.streamId, reason }), 0);
  }

  // Remove the stream and socket but keep flushing queued frames.
  release() {
    if (this.released) return;
    this.released = true;
    clearTimeout(this.halfCloseTimer);
    this.halfCloseTimer = null;
    this.session.streams.delete(this.streamId);
    this._releaseDeviceSlot();
    this.socket.destroy();
    this.resumeWs();
    this.log.info('stream.close', {
      reason: this.closeReason || 'TARGET_CLOSED',
      durationMs: Date.now() - this.startedAt,
      txBytes: this.txBytes,
      rxBytes: this.rxBytes,
    });
  }

  // Hard stop: drop pending frames (client closed or websocket gone).
  abort(reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.session.queuedTotal -= this.queued;
    this.queued = 0;
    this.queue = [];
    this.resumeWs();
    if (!this.released) {
      this.released = true;
      clearTimeout(this.halfCloseTimer);
      this.halfCloseTimer = null;
      this.session.streams.delete(this.streamId);
      this._releaseDeviceSlot();
      this.socket.destroy();
      this.log.info('stream.close', {
        reason,
        durationMs: Date.now() - this.startedAt,
        txBytes: this.txBytes,
        rxBytes: this.rxBytes,
      });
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
    this.pendingOpens = new Map(); // requestId -> release() for in-flight dials
    this.queuedTotal = 0;
    this.txBytes = 0;
    this.rxBytes = 0;
    this.wsPauseCount = 0;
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

  pauseWs() {
    this.wsPauseCount += 1;
    if (this.wsPauseCount !== 1) return;
    try {
      this.ws._socket?.pause();
    } catch {
      // best effort
    }
  }

  resumeWs() {
    if (this.wsPauseCount === 0) return;
    this.wsPauseCount -= 1;
    if (this.wsPauseCount !== 0) return;
    try {
      this.ws._socket?.resume();
    } catch {
      // best effort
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
      case protocol.TYPES.CREDIT:
        // Advisory from the client; outbound backpressure is queue-based.
        break;
      case protocol.TYPES.FIN: {
        const stream = this.streams.get(msg.streamId);
        if (stream) stream.onClientFin();
        break;
      }
      case protocol.TYPES.CLOSE: {
        const stream = this.streams.get(msg.streamId);
        if (stream) stream.onClientClose(msg.reason);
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
    const releasePending = () => {
      if (!this.pendingOpens.delete(requestId)) return;
      gateway.pendingTotal -= 1;
      const left = (gateway.pendingByDevice.get(deviceId) || 1) - 1;
      if (left > 0) gateway.pendingByDevice.set(deviceId, left);
      else gateway.pendingByDevice.delete(deviceId);
    };
    this.pendingOpens.set(requestId, releasePending);

    let ip;
    try {
      ip = await this.resolveTarget(msg.host, msg.port);
    } catch (err) {
      releasePending();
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
    if (this.closed) {
      releasePending();
      return;
    }

    const started = Date.now();
    const socket = net.connect({ host: ip, port: msg.port, allowHalfOpen: true });
    socket.setNoDelay(true);
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      releasePending();
      this.log.warn('dial.timeout', { target: ip, port: msg.port, durationMs: Date.now() - started });
      this.send(protocol.encodeOpenResult({ requestId, ok: 0, reason: 'DIAL_TIMEOUT' }));
    }, this.limits.dial_timeout_ms);
    timer.unref();

    const onDialError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
    socket.once('error', onDialError);
    socket.once('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      releasePending();
    });

    socket.once('connect', () => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeListener('error', onDialError);
      releasePending();
      if (this.closed) {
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
    for (const release of [...this.pendingOpens.values()]) release();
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
  const devices = config.authorization.devices;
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
    socket.on('error', () => {});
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
      device = authenticateToken(token, devices);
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
      ws.isAlive = true;
      ws.on('pong', () => {
        ws.isAlive = true;
      });
      const timer = setInterval(() => {
        if (ws.isAlive === false) {
          ws.terminate();
          return;
        }
        ws.isAlive = false;
        ws.ping();
      }, heartbeatSec * 1000);
      timer.unref();
      ws.on('close', () => clearInterval(timer));
    }

    session.start();
  }

  return { handleUpgrade, wss, gateway };
}

module.exports = { createWispHandler };
