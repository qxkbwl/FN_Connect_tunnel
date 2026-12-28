'use strict';

const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const protocol = require('./protocol');
const {
  httpErrorText,
  gatewayStateErrorText,
  wsCloseErrorText,
} = require('./error_text');

const MAX_CHUNK = 64 * 1024;
const BACKOFF_STEPS = [1000, 2000, 4000, 8000, 16000, 30000];

// A Cookie header must stay on one line: control characters would split the
// handshake request, so reject the whole value rather than strip them.
function sanitizeCookie(cookie) {
  const s = String(cookie || '').trim();
  if (!s || /[\u0000-\u001f\u007f]/.test(s)) return '';
  return s;
}

// One logical tunnel stream (maps a local socket to a remote target).
class ClientStream extends EventEmitter {
  constructor({ client, streamId, host, port, transport, log }) {
    super();
    this.client = client;
    this.streamId = streamId;
    this.host = host;
    this.port = port;
    this.transport = transport;
    this.log = log;
    this.seqOut = 0;
    this.seqInExpected = 0;
    this.opened = false;
    this.closed = false;
    // Outbound window granted by the gateway (CREDIT frames). Data beyond the
    // window is queued locally, bounded by streamQueueBytes, and the local
    // socket is paused while the queue is above its low watermark.
    this.credit = 0;
    this.queue = [];
    this.queuedBytes = 0;
    this.queueLimit = Math.max(MAX_CHUNK, client.limits?.streamQueueBytes || 262144);
    this.lowWatermark = Math.floor(this.queueLimit / 2);
    this._inboundCreditPending = 0;
    this._inboundCreditTimer = null;
    this._endRequested = false;
    this._finSent = false;
    this.openTimer = null;
    const openTimeoutMs = Number(client.limits?.openTimeoutMs || 0);
    if (openTimeoutMs > 0) {
      this.openTimer = setTimeout(() => this._onOpenTimeout(), openTimeoutMs);
      if (this.openTimer.unref) this.openTimer.unref();
    }
  }

  _clearOpenTimer() {
    if (this.openTimer) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
  }

  _onOpenTimeout() {
    this.openTimer = null;
    if (this.opened || this.closed) return;
    // A gateway that never answers the OPEN would otherwise leave the local
    // socket waiting forever with no error at all.
    this.log.warn('stream.open_timeout', { streamId: this.streamId, host: this.host, port: this.port });
    this.emit('open-error', 'OPEN_TIMEOUT');
    // Tell the gateway to cancel a pending dial and free the stream slot.
    this._teardown('open_timeout', true);
  }

  _clearInboundCredit() {
    if (this._inboundCreditTimer) {
      clearImmediate(this._inboundCreditTimer);
      this._inboundCreditTimer = null;
    }
    this._inboundCreditPending = 0;
  }

  // Consumer-driven inbound credit: bytes are only returned to the gateway
  // once the local consumer has accepted them, throttling this stream alone.
  ackInbound(bytes) {
    if (this.closed || bytes <= 0) return;
    this._inboundCreditPending += bytes;
    if (this._inboundCreditTimer) return;
    this._inboundCreditTimer = setImmediate(() => {
      this._inboundCreditTimer = null;
      this._flushInboundCredit();
    });
    if (this._inboundCreditTimer.unref) this._inboundCreditTimer.unref();
  }

  _flushInboundCredit() {
    if (this.closed) {
      this._inboundCreditPending = 0;
      return;
    }
    const n = this._inboundCreditPending;
    this._inboundCreditPending = 0;
    if (n > 0) {
      this.client._send(protocol.encodeCredit({ streamId: this.streamId, bytes: n }));
    }
  }

  _sendChunk(chunk) {
    this.client.stats.txBytes += chunk.length;
    this.client._send(protocol.encodeData({ streamId: this.streamId, seq: this.seqOut, bytes: chunk }));
    this.seqOut = (this.seqOut + 1) >>> 0;
  }

  _flush() {
    while (!this.closed && this.queue.length && this.credit > 0) {
      const head = this.queue[0];
      // A datagram must leave in one DATA frame: never split it, even when
      // credit is partial. Wait until the whole datagram fits the window.
      if (head.datagram && this.credit < head.bytes.length) break;
      const n = head.datagram ? head.bytes.length : Math.min(head.bytes.length, this.credit);
      const part = head.bytes.subarray(0, n);
      this.credit -= n;
      this.queuedBytes -= n;
      if (n === head.bytes.length) this.queue.shift();
      else this.queue[0] = { bytes: head.bytes.subarray(n), datagram: false };
      this._sendChunk(part);
    }
    if (this.queuedBytes <= this.lowWatermark) this.emit('drain');
    if (!this.closed && this._endRequested && !this._finSent && this.queue.length === 0) {
      this._finSent = true;
      this.client._send(protocol.encodeFin({ streamId: this.streamId }));
    }
  }

  // Called by the local socket when it has data to push to the remote target.
  // Returns false when the caller should pause reading until 'drain'.
  write(bytes) {
    if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
    if (bytes.length === 0 || this.closed) return true;
    for (let offset = 0; offset < bytes.length; offset += MAX_CHUNK) {
      const end = Math.min(offset + MAX_CHUNK, bytes.length);
      this.queue.push({ bytes: bytes.subarray(offset, end), datagram: false });
      this.queuedBytes += end - offset;
    }
    this._flush();
    return this.queuedBytes <= this.lowWatermark;
  }

  // Push one datagram (address header + payload) as a single DATA frame.
  // Oversized datagrams are dropped: a UDP sender gets no error channel.
  writeDatagram(bytes) {
    if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
    if (bytes.length === 0 || this.closed) return true;
    const max = this.client.limits?.maxUdpDatagramBytes || protocol.MAX_UDP_PAYLOAD;
    if (bytes.length > max) {
      this.log.warn('udp.datagram_too_large', { bytes: bytes.length, max });
      return true;
    }
    // A UDP sender cannot be paused, so drop datagrams once the bounded queue
    // is full instead of letting queuedBytes grow without limit.
    if (this.queuedBytes + bytes.length > this.queueLimit) {
      this.log.warn('udp.queue_full', {
        queuedBytes: this.queuedBytes,
        bytes: bytes.length,
        limit: this.queueLimit,
      });
      return this.queuedBytes <= this.lowWatermark;
    }
    this.queue.push({ bytes, datagram: true });
    this.queuedBytes += bytes.length;
    this._flush();
    return this.queuedBytes <= this.lowWatermark;
  }

  // Half-close: FIN follows every queued DATA frame so the gateway never
  // sees the end of the stream before bytes still waiting for credit.
  end() {
    if (this.closed) return;
    this._endRequested = true;
    this._flush();
  }

  close(reason = 'local_close') {
    if (this.closed) return;
    this._clearOpenTimer();
    this._clearInboundCredit();
    this.closed = true;
    this.queue = [];
    this.queuedBytes = 0;
    this.client._send(protocol.encodeClose({ streamId: this.streamId, reason }));
    this.client.streams.delete(this.streamId);
    this.emit('close', reason);
  }

  // ---- frames delivered from the gateway ----
  _onOpenResult(msg) {
    this._clearOpenTimer();
    if (msg.ok) {
      this.opened = true;
      this.emit('open');
    } else {
      this.log.warn('stream.open_failed', { streamId: this.streamId, reason: msg.reason });
      this.emit('open-error', msg.reason || 'OPEN_FAILED');
      this._teardown('open_failed');
    }
  }

  _onData(seq, bytes) {
    if (seq !== this.seqInExpected) {
      this.log.warn('data.sequence_mismatch', { streamId: this.streamId, expected: this.seqInExpected, received: seq });
      this.ackInbound(bytes.length);
      return;
    }
    this.seqInExpected = (this.seqInExpected + 1) >>> 0;
    if (!this.emit('data', bytes)) this.ackInbound(bytes.length);
  }

  _onFin() {
    this.emit('fin');
  }

  _onClose(reason) {
    this._teardown(reason || 'remote_close');
  }

  _onCredit(bytes) {
    this.credit += bytes;
    this.emit('credit', bytes);
    this._flush();
  }

  _teardown(reason, notifyGateway = false) {
    if (this.closed) return;
    this._clearOpenTimer();
    this._clearInboundCredit();
    this.closed = true;
    this.queue = [];
    this.queuedBytes = 0;
    this.client.streams.delete(this.streamId);
    if (notifyGateway) {
      this.client._send(protocol.encodeClose({ streamId: this.streamId, reason }));
    }
    this.emit('close', reason);
  }
}

class TunnelClient extends EventEmitter {
  constructor({
    entryUrl,
    path = '/wisp/',
    token = '',
    cookie = '',
    insecure = false,
    limits = {},
    log,
    webSocketImpl = WebSocket,
    now = () => Date.now(),
  }) {
    super();
    this.entryUrl = entryUrl;
    this.path = path;
    this.token = token;
    this.cookie = sanitizeCookie(cookie);
    this.insecure = insecure;
    this.limits = { connectTimeoutMs: 10000, heartbeatMs: 30000, ...limits };
    this.log = log;
    this.WebSocketImpl = webSocketImpl;
    this._now = now;
    this.ws = null;
    this.state = 'DISCONNECTED';
    this.streams = new Map();
    this.pending = new Map(); // requestId -> { resolve } until OPEN_RESULT
    this.nextRequestId = 1;
    this.backoffIndex = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.closedByUser = false;
    this.stats = { txBytes: 0, rxBytes: 0 };
    this.lastPongAt = 0;
    this.lastTickAt = 0;
    this._openedAt = 0;
    this._lastPingAt = 0;
    this.gatewayReady = false;
  }

  _setState(state, err) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', { state, err });
  }

  _url() {
    return `${this.entryUrl}${this.path}`;
  }

  connect() {
    this.closedByUser = false;
    this._clearReconnect();
    const current = this.ws;
    if (current) {
      const readyState = current.readyState;
      if (readyState === 0 && this.state === 'CONNECTING') return;
      if (readyState === 1 && this.state === 'READY') return;
      if (readyState === 0 || readyState === 1) {
        // Replace a live-but-unusable socket instead of orphaning it: drop its
        // heartbeat, fail its streams, and detach it before terminating so its
        // late close/error events cannot clobber the new connection.
        this.ws = null;
        this.gatewayReady = false;
        this._stopHeartbeat();
        this._failAllStreams('ws_replaced');
        try {
          current.terminate();
        } catch {
          try { current.close(); } catch {}
        }
      }
    }
    this._setState('CONNECTING');
    const headers = {};
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (this.cookie) headers.cookie = this.cookie;
    this.log.info('ws.handshake', { url: this._url(), hasToken: Boolean(this.token), hasCookie: Boolean(this.cookie) });
    const ws = new this.WebSocketImpl(this._url(), {
      headers,
      rejectUnauthorized: !this.insecure,
      handshakeTimeout: this.limits.connectTimeoutMs,
    });
    this.ws = ws;
    this.gatewayReady = false;

    ws.on('upgrade', (res) => {
      const h = (res && res.headers) || {};
      this.log.info('ws.upgrade', {
        statusCode: res && res.statusCode,
        server: h.server || '',
        via: h.via || '',
        upgrade: h.upgrade || '',
      });
    });

    // Without a listener ws would only surface the HTTP status via an error;
    // reading the body tells us which hop (FN Connect relay vs. gateway)
    // refused the upgrade.
    ws.on('unexpected-response', (req, res) => {
      const code = res.statusCode;
      let body = '';
      let reported = false;
      let drainTimer = null;
      const report = () => {
        if (reported) return;
        reported = true;
        this.log.warn('ws.unexpected_response', {
          statusCode: code,
          statusMessage: res.statusMessage || '',
          server: (res.headers && res.headers.server) || '',
          body: body.slice(0, 400),
        });
      };
      const finish = () => {
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        report();
        try { res.destroy(); } catch {}
        try { req.destroy(); } catch {}
      };
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 512) body += chunk; });
      res.on('end', finish);
      res.on('aborted', finish);
      res.on('error', finish);
      res.on('close', finish);
      // A relay that neither finishes nor closes the body must not leak the socket.
      drainTimer = setTimeout(finish, 1000);
      if (drainTimer.unref) drainTimer.unref();

      if (this.ws !== ws) { finish(); return; }
      this.ws = null;
      this._stopHeartbeat();
      this._failAllStreams('ws_closed');
      if (this.closedByUser) {
        this._setState('DISCONNECTED');
        return;
      }
      if (code === 403) {
        // 401/403-style auth failures do not heal by retrying; wait for a new
        // device token or login cookie via setToken/setCookie.
        this._clearReconnect();
        this._setState('AUTH_REQUIRED', httpErrorText(403));
        return;
      }
      this._setState('BACKOFF', httpErrorText(code));
      this._scheduleReconnect();
    });

    ws.on('open', () => {
      if (this.ws !== ws) {
        try { ws.terminate(); } catch { try { ws.close(); } catch {} }
        return;
      }
      this.backoffIndex = 0;
      this._openedAt = this._now();
      const sock = ws._socket || ws.socket;
      this.log.info('ws.open', {
        remote: sock ? `${sock.remoteAddress}:${sock.remotePort}` : '',
        protocol: ws.protocol || '',
      });
      ws.send(protocol.encodeState({ stateCode: protocol.STATE.READY }));
      this.lastPongAt = this._now();
      this._startHeartbeat();
      // READY is confirmed once the gateway announces its own state; be optimistic
      // but let a STATE frame override.
      this._setState('READY');
    });

    ws.on('message', (data, isBinary) => {
      if (this.ws !== ws || !isBinary) return;
      let msg;
      try {
        msg = protocol.decodeMessage(Buffer.isBuffer(data) ? data : Buffer.from(data));
      } catch (err) {
        this.log.warn('frame.decode_error', { error: err.message });
        return;
      }
      this._onMessage(msg);
    });

    ws.on('pong', () => {
      if (this.ws !== ws) return;
      this.lastPongAt = this._now();
      this.log.debug('ws.pong', { rttMs: this._lastPingAt ? this._now() - this._lastPingAt : null });
    });

    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.gatewayReady = false;
      this.log.info('ws.close', {
        code,
        reason: reason ? reason.toString() : '',
        uptimeMs: this._openedAt ? this._now() - this._openedAt : 0,
      });
      this._stopHeartbeat();
      this._failAllStreams('ws_closed');
      if (code === 1008 || code === 4403) {
        this._setState('AUTH_REQUIRED', wsCloseErrorText(code, reason?.toString()));
        return; // do not auto-retry on auth failure
      }
      if (this.closedByUser) {
        this._setState('DISCONNECTED');
        return;
      }
      this._setState('BACKOFF', wsCloseErrorText(code, reason?.toString()));
      this._scheduleReconnect();
    });

    ws.on('error', (err) => {
      this.log.warn('ws.error', { error: err.message });
      // A stale socket must not reach listeners after disconnect/replacement,
      // and a client without an error listener must not crash the process.
      if (this.ws === ws && this.listenerCount('error') > 0) this.emit('error', err);
    });
  }

  // Replace the device token. An active connection reconnects so the next
  // handshake carries the new token; a waiting client retries immediately.
  setToken(token) {
    const next = String(token || '');
    if (next === this.token) return false;
    this.token = next;
    const ws = this.ws;
    const live = ws && (ws.readyState === 0 || ws.readyState === 1);
    if (live) {
      this._forceReconnect('token_updated', true);
    } else if (this.state === 'BACKOFF' || this.state === 'AUTH_REQUIRED') {
      this.closedByUser = false;
      this.backoffIndex = 0;
      this.ws = null;
      this.connect();
    }
    return true;
  }

  // Replace the login session cookie sent on the handshake. Same reconnect
  // rules as setToken: the gateway only sees it on a fresh connection.
  setCookie(cookie) {
    const next = sanitizeCookie(cookie);
    if (next === this.cookie) return false;
    this.cookie = next;
    const ws = this.ws;
    const live = ws && (ws.readyState === 0 || ws.readyState === 1);
    if (live) {
      this._forceReconnect('cookie_updated', true);
    } else if (this.state === 'BACKOFF' || this.state === 'AUTH_REQUIRED') {
      this.closedByUser = false;
      this.backoffIndex = 0;
      this.ws = null;
      this.connect();
    }
    return true;
  }

  // Replace the gateway entry URL. Same reconnect rules as setToken: the
  // target is fixed when a connection starts, so a live one is dropped first.
  setEntryUrl(entryUrl) {
    const next = String(entryUrl || '').replace(/\/+$/, '');
    if (!next || next === this.entryUrl) return false;
    this.entryUrl = next;
    const ws = this.ws;
    const live = ws && (ws.readyState === 0 || ws.readyState === 1);
    if (live) {
      this._forceReconnect('entry_updated', true);
    } else if (this.state === 'BACKOFF' || this.state === 'AUTH_REQUIRED') {
      this.closedByUser = false;
      this.backoffIndex = 0;
      this.ws = null;
      this.connect();
    }
    return true;
  }

  disconnect() {
    this.closedByUser = true;
    this._clearReconnect();
    this._stopHeartbeat();
    this._failAllStreams('user_disconnect');
    const ws = this.ws;
    this.ws = null;
    this.gatewayReady = false;
    if (ws) {
      try { ws.close(1000, 'user disconnect'); } catch {}
    }
    this._setState('DISCONNECTED');
  }

  _scheduleReconnect() {
    this._clearReconnect();
    const base = BACKOFF_STEPS[Math.min(this.backoffIndex, BACKOFF_STEPS.length - 1)];
    this.backoffIndex += 1;
    const jitter = Math.floor(Math.random() * Math.min(1000, base));
    const delay = base + jitter;
    this.log.info('ws.reconnect_scheduled', { delayMs: delay });
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  _clearReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    if (!this.limits.heartbeatMs) return;
    this.lastTickAt = this._now();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== this.WebSocketImpl.OPEN) return;
      const now = this._now();
      // A tick far later than scheduled means the machine slept or was
      // suspended: the socket is likely dead, reconnect instead of waiting
      // for the OS to notice.
      const jumpedMs = now - this.lastTickAt;
      if (jumpedMs > this.limits.heartbeatMs * 3) {
        this.lastTickAt = now;
        this.log.warn('ws.resume_detected', { jumpedMs });
        this._forceReconnect('resume_detected', true);
        return;
      }
      this.lastTickAt = now;
      if (now - this.lastPongAt > this.limits.heartbeatMs * 3) {
        this.log.warn('ws.pong_missing', {
          silentMs: now - this.lastPongAt,
          heartbeatMs: this.limits.heartbeatMs,
        });
        this._forceReconnect('pong_timeout', false);
        return;
      }
      this._lastPingAt = now;
      try { this.ws.ping(); } catch {}
    }, this.limits.heartbeatMs);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  // Drop a connection that is no longer healthy; the close handler performs
  // the state transition and reconnect.
  _forceReconnect(reason, resetBackoff) {
    if (resetBackoff) this.backoffIndex = 0;
    this.log.warn('ws.force_reconnect', { reason });
    const ws = this.ws;
    if (!ws) return;
    try {
      ws.terminate();
    } catch {
      try { ws.close(); } catch {}
    }
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _send(buf) {
    if (this.ws && this.ws.readyState === this.WebSocketImpl.OPEN) {
      this.ws.send(buf, { binary: true });
    }
  }

  _onMessage(msg) {
    switch (msg.typeCode) {
      case protocol.TYPES.STATE:
        this._onState(msg);
        break;
      case protocol.TYPES.OPEN_RESULT: {
        const stream = this.streams.get(msg.requestId);
        if (stream) stream._onOpenResult(msg);
        break;
      }
      case protocol.TYPES.DATA: {
        this.stats.rxBytes += msg.bytes.length;
        const stream = this.streams.get(msg.streamId);
        if (stream) stream._onData(msg.seq, msg.bytes);
        break;
      }
      case protocol.TYPES.FIN: {
        const stream = this.streams.get(msg.streamId);
        if (stream) stream._onFin();
        break;
      }
      case protocol.TYPES.CLOSE: {
        const stream = this.streams.get(msg.streamId);
        if (stream) stream._onClose(msg.reason);
        break;
      }
      case protocol.TYPES.CREDIT: {
        const stream = this.streams.get(msg.streamId);
        if (stream) stream._onCredit(msg.bytes);
        break;
      }
      case protocol.TYPES.METRICS:
        this.emit('metrics', msg);
        break;
      default:
        break;
    }
  }

  _onState(msg) {
    this.log.info('gateway.state', { stateCode: msg.stateCode, err: msg.err || '' });
    switch (msg.stateCode) {
      case protocol.STATE.READY:
        this.gatewayReady = true;
        this._setState('READY');
        break;
      case protocol.STATE.AUTH_REQUIRED:
        this._setState('AUTH_REQUIRED', gatewayStateErrorText(msg.err, { authRequired: true }));
        break;
      case protocol.STATE.AUTH_DENIED:
        this._setState('AUTH_REQUIRED', gatewayStateErrorText(msg.err, { authDenied: true }));
        break;
      case protocol.STATE.BACKOFF:
        this._setState('BACKOFF', gatewayStateErrorText(msg.err, {
          fallback: '网关要求稍后重试，正在自动重连',
        }));
        break;
      default:
        this._setState('ERROR', gatewayStateErrorText(msg.err));
        break;
    }
  }

  _failAllStreams(reason) {
    for (const stream of [...this.streams.values()]) {
      stream._teardown(reason);
    }
    this.streams.clear();
    this.pending.clear();
  }

  // Open a stream to a remote target. Returns a ClientStream immediately;
  // listen for 'open' / 'open-error' / 'data' / 'fin' / 'close'.
  openStream({ host, port, transport = protocol.TRANSPORT.TCP }) {
    // Without a live socket the OPEN frame would be dropped silently and the
    // caller would wait forever, so refuse instead.
    if (!this.ws || this.ws.readyState !== this.WebSocketImpl.OPEN) {
      throw new Error('tunnel not connected');
    }
    let id = this.nextRequestId;
    while (this.streams.has(id) || id === 0) {
      id = (id + 1) >>> 0;
    }
    this.nextRequestId = (id + 1) >>> 0;

    const stream = new ClientStream({
      client: this,
      streamId: id,
      host,
      port,
      transport,
      log: this.log.child({ streamId: id }),
    });
    this.streams.set(id, stream);
    this._send(protocol.encodeOpen({ requestId: id, transport, port, host }));
    this.log.info('stream.open', {
      streamId: id,
      target: transport === protocol.TRANSPORT.UDP ? 'udp-associate' : `${host}:${port}`,
    });
    return stream;
  }
}

module.exports = { TunnelClient, ClientStream };
