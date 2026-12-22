'use strict';

const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const protocol = require('./protocol');

const MAX_CHUNK = 64 * 1024;
const BACKOFF_STEPS = [1000, 2000, 4000, 8000, 16000, 30000];

// One logical tunnel stream (maps a local socket to a remote target).
class ClientStream extends EventEmitter {
  constructor({ client, streamId, host, port, log }) {
    super();
    this.client = client;
    this.streamId = streamId;
    this.host = host;
    this.port = port;
    this.log = log;
    this.seqOut = 0;
    this.seqInExpected = 0;
    this.opened = false;
    this.closed = false;
    this.creditOutstanding = 0;
  }

  _sendData(bytes) {
    if (this.closed) return;
    let offset = 0;
    while (offset < bytes.length) {
      const chunk = bytes.subarray(offset, Math.min(offset + MAX_CHUNK, bytes.length));
      offset += chunk.length;
      this.client.stats.txBytes += chunk.length;
      this.client._send(protocol.encodeData({ streamId: this.streamId, seq: this.seqOut, bytes: chunk }));
      this.seqOut = (this.seqOut + 1) >>> 0;
    }
  }

  // Called by the local socket when it has data to push to the remote target.
  write(bytes) {
    if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
    if (bytes.length === 0) return;
    this._sendData(bytes);
  }

  // Half-close: tell the remote target we will send no more bytes.
  end() {
    if (this.closed) return;
    this.client._send(protocol.encodeFin({ streamId: this.streamId }));
  }

  close(reason = 'local_close') {
    if (this.closed) return;
    this.closed = true;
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
    this.creditOutstanding += bytes;
    this.emit('credit', bytes);
  }

  _teardown(reason) {
    if (this.closed) return;
    this.closed = true;
    this.client.streams.delete(this.streamId);
    this.emit('close', reason);
  }
}

class TunnelClient extends EventEmitter {
  constructor({ entryUrl, path = '/wisp/', token = '', insecure = false, limits = {}, log }) {
    super();
    this.entryUrl = entryUrl;
    this.path = path;
    this.token = token;
    this.insecure = insecure;
    this.limits = { connectTimeoutMs: 10000, heartbeatMs: 30000, ...limits };
    this.log = log;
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
    const ws = new WebSocket(this._url(), {
      headers,
      rejectUnauthorized: !this.insecure,
      handshakeTimeout: this.limits.connectTimeoutMs,
    });
    this.ws = ws;

    ws.on('open', () => {
      this.backoffIndex = 0;
      this.log.info('ws.open', {});
      ws.send(protocol.encodeState({ stateCode: protocol.STATE.READY }));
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

    ws.on('close', (code, reason) => {
      this._stopHeartbeat();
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
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try { this.ws.ping(); } catch {}
      }
    }, this.limits.heartbeatMs);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _send(buf) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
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
  openStream({ host, port }) {
    if (this.ws && this.ws.readyState !== WebSocket.OPEN) {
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
      log: this.log.child({ streamId: id }),
    });
    this.streams.set(id, stream);
    this._send(protocol.encodeOpen({ requestId: id, transport: protocol.TRANSPORT.TCP, port, host }));
    this.log.info('stream.open', { streamId: id, target: `${host}:${port}` });
    return stream;
  }
}

module.exports = { TunnelClient, ClientStream };
