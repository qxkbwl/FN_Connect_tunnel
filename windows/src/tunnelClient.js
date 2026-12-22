'use strict';

const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const protocol = require('./protocol');

const MAX_CHUNK = 64 * 1024;
const BACKOFF_STEPS = [1000, 2000, 4000, 8000, 16000, 30000];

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
    this.queue.push({ bytes, datagram: true });
    this.queuedBytes += bytes.length;
    this._flush();
    return this.queuedBytes <= this.lowWatermark;
  }

  // Half-close: tell the remote target we will send no more bytes.
  end() {
    if (this.closed) return;
    this.client._send(protocol.encodeFin({ streamId: this.streamId }));
  }

  close(reason = 'local_close') {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.queuedBytes = 0;
    this.client._send(protocol.encodeClose({ streamId: this.streamId, reason }));
    this.client.streams.delete(this.streamId);
    this.emit('close', reason);
  }

  // ---- frames delivered from the gateway ----
  _onOpenResult(msg) {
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
      return;
    }
    this.seqInExpected = (this.seqInExpected + 1) >>> 0;
    this.emit('data', bytes);
    // Return flow-control credit to the gateway.
    this.client._send(protocol.encodeCredit({ streamId: this.streamId, bytes: bytes.length }));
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

  _teardown(reason) {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.queuedBytes = 0;
    this.client.streams.delete(this.streamId);
    this.emit('close', reason);
  }
}

class TunnelClient extends EventEmitter {
  constructor({
    entryUrl,
    path = '/wisp/',
    token = '',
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
    this.inboundPaused = 0;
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
    this._setState('CONNECTING');
    const headers = this.token ? { authorization: `Bearer ${this.token}` } : {};
    const ws = new this.WebSocketImpl(this._url(), {
      headers,
      rejectUnauthorized: !this.insecure,
      handshakeTimeout: this.limits.connectTimeoutMs,
    });
    this.ws = ws;
    this.inboundPaused = 0;

    ws.on('open', () => {
      this.backoffIndex = 0;
      this.log.info('ws.open', {});
      ws.send(protocol.encodeState({ stateCode: protocol.STATE.READY }));
      this.lastPongAt = this._now();
      this._startHeartbeat();
      // READY is confirmed once the gateway announces its own state; be optimistic
      // but let a STATE frame override.
      this._setState('READY');
    });

    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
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
      this.lastPongAt = this._now();
    });

    ws.on('close', (code, reason) => {
      this._stopHeartbeat();
      this.inboundPaused = 0;
      this._failAllStreams('ws_closed');
      if (code === 1008 || code === 4403) {
        this._setState('AUTH_REQUIRED', reason?.toString() || 'auth required');
        return; // do not auto-retry on auth failure
      }
      if (this.closedByUser) {
        this._setState('DISCONNECTED');
        return;
      }
      this._setState('BACKOFF', `ws closed: ${code}`);
      this._scheduleReconnect();
    });

    ws.on('error', (err) => {
      this.log.warn('ws.error', { error: err.message });
      this.emit('error', err);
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

  disconnect() {
    this.closedByUser = true;
    this._clearReconnect();
    this._stopHeartbeat();
    this._failAllStreams('user_disconnect');
    if (this.ws) {
      try { this.ws.close(1000, 'user disconnect'); } catch {}
      this.ws = null;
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
        this._forceReconnect('pong_timeout', false);
        return;
      }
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

  // Whole-WS inbound backpressure: pause reading while any bridged local
  // socket is backed up, resume when the last one drains.
  _pauseInbound() {
    this.inboundPaused += 1;
    if (this.inboundPaused === 1 && this.ws && typeof this.ws.pause === 'function') {
      try { this.ws.pause(); } catch {}
    }
  }

  _resumeInbound() {
    if (this.inboundPaused === 0) return;
    this.inboundPaused -= 1;
    if (this.inboundPaused === 0 && this.ws && typeof this.ws.resume === 'function') {
      try { this.ws.resume(); } catch {}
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
    switch (msg.stateCode) {
      case protocol.STATE.READY: this._setState('READY'); break;
      case protocol.STATE.AUTH_REQUIRED: this._setState('AUTH_REQUIRED', msg.err); break;
      case protocol.STATE.AUTH_DENIED: this._setState('AUTH_REQUIRED', msg.err || 'denied'); break;
      case protocol.STATE.BACKOFF: this._setState('BACKOFF', msg.err); break;
      default: this._setState('ERROR', msg.err); break;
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
    if (this.ws && this.ws.readyState !== this.WebSocketImpl.OPEN) {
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
