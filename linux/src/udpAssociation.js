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
    this.seqInExpected = (this.seqInExpected + 1) >>> 0;
    this.txBytes += bytes.length;
    this.session.txBytes += bytes.length;
    this._touch();
    this.session.send(protocol.encodeCredit({ streamId: this.streamId, bytes: bytes.length }));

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
      this.log.warn('udp.oversize', { bytes: payload.length });
      return;
    }
    if (this.pendingResolves >= MAX_PENDING_RESOLVES) {
      this.dropped += 1;
      this.log.warn('udp.resolve_busy', { pending: this.pendingResolves });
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
          if (err) {
            this.dropped += 1;
            this.log.warn('udp.send_failed', { errorCode: err.code || 'UDP_SEND_ERROR' });
          }
        });
      })
      .catch((err) => {
        this.dropped += 1;
        this.log.warn('udp.target_rejected', {
          target: String(target.host),
          port: target.port,
          detail: err.detail || err.code || 'RESOLVE_FAILED',
        });
      })
      .finally(() => {
        this.pendingResolves -= 1;
      });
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
    socket.bind(0);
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
    if (this.queued > this.limits.stream_queue_bytes) {
      this.dropped += 1;
      this.log.warn('udp.queue_full', { queued: this.queued });
      return;
    }
    let header;
    try {
      header = protocol.encodeAddress({ host: rinfo.address, port: rinfo.port });
    } catch (err) {
      this.log.warn('udp.bad_reply_address', { error: err.message });
      return;
    }
    const payload = Buffer.concat([header, msg]);
    const frame = protocol.encodeData({ streamId: this.streamId, seq: this.seqOut, bytes: payload });
    this.seqOut = (this.seqOut + 1) >>> 0;
    this.rxBytes += payload.length;
    this.session.rxBytes += payload.length;
    this._touch();
    this.enqueue(frame, payload.length);
  }

  // ---- outbound queue --------------------------------------------------

  enqueue(frame, bytes) {
    if (this.aborted) return;
    this.queue.push({ frame, bytes });
    this.queued += bytes;
    this.session.queuedTotal += bytes;
    this.pump();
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
        return;
      }
      this.ws.send(item.frame, { binary: true }, (err) => {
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
    for (const socket of this.sockets.values()) {
      try { socket.close(); } catch {}
    }
    this.sockets.clear();
  }

  abort(reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.closeReason = reason;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.session.queuedTotal -= this.queued;
    this.queued = 0;
    this.queue = [];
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
  }
}

module.exports = { UdpAssociation };
