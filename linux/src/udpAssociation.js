'use strict';

// One UDP association: relays datagrams between a tunnel client and LAN UDP
// targets. Each DATA payload is [address header][datagram]; the header keeps
// datagram boundaries and tells us the target of every datagram. Targets are
// checked against the ACL individually, and replies are only accepted from
// addresses this association actually sent to (no open relay / spoofing).

const dgram = require('node:dgram');
const protocol = require('./protocol');

const MAX_TARGETS = 256;
const DNS_CACHE_TTL_MS = 30000;
const DNS_CACHE_MAX = 128;
const MAX_PENDING_RESOLVES = 64;

class UdpAssociation {
  constructor({ session, streamId, log }) {
    this.session = session;
    this.ws = session.ws;
    this.streamId = streamId;
    this.log = log;
    this.limits = session.limits;
    this.seqOut = 0;
    this.seqInExpected = 0;
    this.txBytes = 0;
    this.rxBytes = 0;
    this.dropped = 0;
    this.queue = [];
    this.queued = 0;
    this.pumping = false;
    // Outbound (gateway -> client) window, driven by client CREDIT frames.
    this.clientCredit = this.limits.stream_queue_bytes;
    this.inboundCreditRemaining = this.limits.stream_queue_bytes;
    this.inboundCreditPending = 0;
    this.inboundCreditScheduled = false;
    this.inboundCreditTimer = null;
    this.logSuppressed = new Map();
    this.released = false;
    this.aborted = false;
    this.sentClose = false;
    this.closeReason = null;
    this.sockets = new Map();
    this.targets = new Map();
    this.dnsCache = new Map();
    this.pendingResolves = 0;
    this.lastActivity = Date.now();
    this.idleTimeoutMs = this.limits.udp_idle_timeout_ms;
    this.idleTimer = null;
    this.startedAt = Date.now();
  }

  start() {
    this.session.send(
      protocol.encodeCredit({ streamId: this.streamId, bytes: this.limits.stream_queue_bytes }),
    );
    this._armIdle();
  }

  _touch() {
    this.lastActivity = Date.now();
  }

  _armIdle() {
    if (this.idleTimer || this.released || !(this.idleTimeoutMs > 0)) return;
    const tick = () => {
      this.idleTimer = null;
      if (this.released) return;
      const idle = Date.now() - this.lastActivity;
      if (idle >= this.idleTimeoutMs) {
        this.abort('UDP_IDLE_TIMEOUT');
        return;
      }
      this.idleTimer = setTimeout(tick, Math.min(this.idleTimeoutMs - idle, 10000));
      this.idleTimer.unref();
    };
    this.idleTimer = setTimeout(tick, Math.min(this.idleTimeoutMs, 10000));
    this.idleTimer.unref();
  }

  // ---- client -> target -------------------------------------------------

  onClientData(seq, bytes) {
    if (this.released || this.aborted) return;
    if (seq !== this.seqInExpected) {
      this.log.warn('data.sequence_mismatch', { expected: this.seqInExpected, received: seq });
      return;
    }
    if (bytes.length > this.inboundCreditRemaining) {
      this.dropped += 1;
      this.log.warn('udp.credit_exceeded', {
        bytes: bytes.length,
        remaining: this.inboundCreditRemaining,
      });
      this.abort('FLOW_CONTROL');
      return;
    }
    this.seqInExpected = (this.seqInExpected + 1) >>> 0;
    this.inboundCreditRemaining -= bytes.length;
    this.txBytes += bytes.length;
    this.session.txBytes += bytes.length;
    this._touch();
    this._creditInbound(bytes.length);

    let target;
    try {
      target = protocol.decodeAddress(bytes, 0);
    } catch (err) {
      this.log.warn('udp.bad_address', { error: err.message });
      return;
    }
    const payload = bytes.subarray(target.headerLength);
    if (payload.length === 0) return;
    if (payload.length > this.limits.max_udp_payload_bytes) {
      this.dropped += 1;
      this._warnThrottled('oversize', 'udp.oversize', { bytes: payload.length });
      return;
    }
    if (this.pendingResolves >= MAX_PENDING_RESOLVES) {
      this.dropped += 1;
      this._warnThrottled('resolve_busy', 'udp.resolve_busy', { pending: this.pendingResolves });
      return;
    }
    this.pendingResolves += 1;
    this._resolve(target.host, target.port)
      .then((ip) => {
        if (this.released || this.aborted) return;
        this._rememberTarget(ip, target.port);
        const family = ip.includes(':') ? 6 : 4;
        const socket = this._socketFor(family);
        socket.send(payload, target.port, ip, (err) => {
          if (this.released || this.aborted) return;
          if (err) {
            this.dropped += 1;
            this._warnThrottled('send_failed', 'udp.send_failed', {
              errorCode: err.code || 'UDP_SEND_ERROR',
            });
          }
        });
      })
      .catch((err) => {
        if (this.released || this.aborted) return;
        this.dropped += 1;
        this._warnThrottled('target_rejected', 'udp.target_rejected', {
          target: String(target.host),
          port: target.port,
          detail: err.detail || err.code || 'RESOLVE_FAILED',
        });
      })
      .finally(() => {
        this.pendingResolves -= 1;
      });
  }

  // Batch client -> gateway credit per event-loop turn instead of one CREDIT
  // frame per datagram.
  _creditInbound(bytes) {
    if (this.released || this.aborted || !(bytes > 0)) return;
    this.inboundCreditPending += bytes;
    if (this.inboundCreditScheduled) return;
    this.inboundCreditScheduled = true;
    this.inboundCreditTimer = setImmediate(() => {
      this.inboundCreditTimer = null;
      this.inboundCreditScheduled = false;
      if (this.released || this.aborted) return;
      const n = this.inboundCreditPending;
      this.inboundCreditPending = 0;
      if (n > 0) {
        this.inboundCreditRemaining = Math.min(
          this.limits.stream_queue_bytes,
          this.inboundCreditRemaining + n,
        );
        this.session.send(protocol.encodeCredit({ streamId: this.streamId, bytes: n }));
      }
    });
    if (this.inboundCreditTimer.unref) this.inboundCreditTimer.unref();
  }

  // Datagram-level rejections can fire per packet; aggregate repeats so a
  // chatty LAN host (mDNS, SSDP, blocked targets) cannot flood the log.
  _warnThrottled(key, event, fields, windowMs = 30000) {
    const now = Date.now();
    const rec = this.logSuppressed.get(key);
    if (rec && now - rec.start < windowMs) {
      rec.suppressed += 1;
      return;
    }
    const suppressed = rec ? rec.suppressed : 0;
    this.logSuppressed.set(key, { start: now, suppressed: 0 });
    this.log.warn(event, suppressed > 0 ? { ...fields, suppressed } : fields);
  }

  onClientFin() {
    this.abort('CLIENT_FIN');
  }

  onClientClose(reason) {
    this.abort(reason || 'CLIENT_CLOSE');
  }

  async _resolve(host, port) {
    const key = `${host}:${port}`;
    const cached = this.dnsCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.ip;
    const ip = await this.session.resolveTarget(host, port, 'udp');
    if (this.dnsCache.size >= DNS_CACHE_MAX) {
      this.dnsCache.delete(this.dnsCache.keys().next().value);
    }
    this.dnsCache.set(key, { ip, expires: Date.now() + DNS_CACHE_TTL_MS });
    return ip;
  }

  _rememberTarget(ip, port) {
    const key = `${ip}:${port}`;
    if (!this.targets.has(key) && this.targets.size >= MAX_TARGETS) {
      this.targets.delete(this.targets.keys().next().value);
    }
    this.targets.delete(key);
    this.targets.set(key, Date.now());
  }

  _socketFor(family) {
    const type = family === 6 ? 'udp6' : 'udp4';
    let socket = this.sockets.get(type);
    if (socket) return socket;
    socket = dgram.createSocket(type);
    socket.on('message', (msg, rinfo) => this._onReply(msg, rinfo));
    socket.on('error', (err) => {
      this.log.warn('udp.socket_error', { errorCode: err.code || 'UDP_ERROR' });
      this.abort('UDP_SOCKET_ERROR');
    });
    try {
      socket.bind(0);
    } catch (err) {
      socket.removeAllListeners();
      try { socket.close(); } catch {}
      throw err;
    }
    this.sockets.set(type, socket);
    return socket;
  }

  // ---- target -> client ------------------------------------------------

  _onReply(msg, rinfo) {
    if (this.released || this.aborted) return;
    if (!this.targets.has(`${rinfo.address}:${rinfo.port}`)) {
      this.log.debug('udp.unmatched_reply', { source: `${rinfo.address}:${rinfo.port}` });
      return;
    }
    let header;
    try {
      header = protocol.encodeAddress({ host: rinfo.address, port: rinfo.port });
    } catch (err) {
      this.log.warn('udp.bad_reply_address', { error: err.message });
      return;
    }
    const payloadBytes = header.length + msg.length;
    if (
      this.queued + payloadBytes > this.limits.stream_queue_bytes ||
      this.session.queuedTotal + payloadBytes > this.limits.device_queue_bytes
    ) {
      this.dropped += 1;
      this._warnThrottled('queue_full', 'udp.queue_full', { queued: this.queued });
      return;
    }
    const payload = Buffer.concat([header, msg]);
    this.rxBytes += payload.length;
    this.session.rxBytes += payload.length;
    this._touch();
    this.enqueue(payload);
  }

  onClientCredit(bytes) {
    if (this.released || this.aborted || !(bytes > 0)) return;
    this.clientCredit = Math.min(this.limits.stream_queue_bytes, this.clientCredit + bytes);
    this.pump();
  }

  // ---- outbound queue --------------------------------------------------

  enqueue(payload) {
    if (this.aborted || this.released) return;
    this.queue.push({ payload, bytes: payload.length });
    this.queued += payload.length;
    this.session.queuedTotal += payload.length;
    this.pump();
  }

  pump() {
    if (this.pumping || this.aborted || this.released) return;
    this.pumping = true;
    while (!this.aborted && !this.released) {
      const item = this.queue[0];
      if (!item) break;
      // A datagram is never split across DATA frames: wait for a full window.
      if (this.clientCredit < item.bytes) break;
      this.queue.shift();
      this.clientCredit -= item.bytes;
      const frame = protocol.encodeData({
        streamId: this.streamId,
        seq: this.seqOut,
        bytes: item.payload,
      });
      this.seqOut = (this.seqOut + 1) >>> 0;
      this._sendFrame(frame, item.bytes);
      if (this.aborted) break;
    }
    this.pumping = false;
  }

  _sendFrame(frame, bytes) {
    if (this.aborted || this.released) return;
    if (this.ws.readyState !== 1) {
      this.abort('WS_CLOSED');
      return;
    }
    let threw = false;
    try {
      this.ws.send(frame, { binary: true }, (err) => {
        if (!this.aborted && !this.released) {
          this.queued = Math.max(0, this.queued - bytes);
          const before = this.session.queuedTotal;
          this.session.queuedTotal = Math.max(0, before - bytes);
          if (typeof this.session.notifyQueuedTotalDecreased === 'function') {
            this.session.notifyQueuedTotalDecreased(before);
          }
        }
        if (err) this.abort('WS_SEND_ERROR');
      });
    } catch {
      threw = true;
    }
    if (threw) this.abort('WS_SEND_ERROR');
  }

  // ---- lifecycle -------------------------------------------------------

  _releaseDeviceSlot() {
    const gateway = this.session.gateway;
    const deviceId = this.session.device.deviceId;
    const active = gateway.streamsByDevice.get(deviceId) || 0;
    if (active <= 1) gateway.streamsByDevice.delete(deviceId);
    else gateway.streamsByDevice.set(deviceId, active - 1);
    gateway.activeStreams -= 1;
  }

  _closeSockets() {
    const sockets = [...this.sockets.values()];
    this.sockets.clear();
    for (const socket of sockets) {
      try { socket.close(); } catch {}
      socket.removeAllListeners();
    }
  }

  abort(reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.closeReason = reason;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.inboundCreditTimer) {
      clearImmediate(this.inboundCreditTimer);
      this.inboundCreditTimer = null;
    }
    this.inboundCreditScheduled = false;
    this.inboundCreditPending = 0;
    const before = this.session.queuedTotal;
    this.session.queuedTotal = Math.max(0, before - this.queued);
    this.queued = 0;
    this.queue = [];
    this.targets.clear();
    this.dnsCache.clear();
    this.logSuppressed.clear();
    this.session.send(protocol.encodeClose({ streamId: this.streamId, reason }));
    this._closeSockets();
    if (!this.released) {
      this.released = true;
      this.session.streams.delete(this.streamId);
      this._releaseDeviceSlot();
      this.log.info('udp.close', {
        reason,
        durationMs: Date.now() - this.startedAt,
        txBytes: this.txBytes,
        rxBytes: this.rxBytes,
        dropped: this.dropped,
      });
    }
    if (typeof this.session.notifyQueuedTotalDecreased === 'function') {
      this.session.notifyQueuedTotalDecreased(before);
    }
  }
}

module.exports = { UdpAssociation };
