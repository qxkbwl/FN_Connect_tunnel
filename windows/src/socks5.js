'use strict';

const dgram = require('node:dgram');
const net = require('node:net');
const protocol = require('./protocol');
const { bridgeSocketToStream } = require('./streamBridge');

const REP = {
  SUCCEEDED: 0x00,
  GENERAL_FAILURE: 0x01,
  NOT_ALLOWED: 0x02,
  NETWORK_UNREACHABLE: 0x03,
  HOST_UNREACHABLE: 0x04,
  CONNECTION_REFUSED: 0x05,
  TTL_EXPIRED: 0x06,
  COMMAND_NOT_SUPPORTED: 0x07,
  ADDRESS_TYPE_NOT_SUPPORTED: 0x08,
};

// Parse the SOCKS5 CONNECT request target from a buffer.
// Returns { addrType, host, port, need } or null if more bytes are required.
function parseRequest(buf) {
  if (buf.length < 4) return null;
  const ver = buf[0];
  const cmd = buf[1];
  const atyp = buf[3];
  if (ver !== 5) return { error: 'bad_version' };
  if (atyp === 0x01) {
    if (buf.length < 4 + 4 + 2) return null;
    const host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
    const port = buf.readUInt16BE(8);
    return { cmd, addrType: atyp, host, port, consumed: 10 };
  }
  if (atyp === 0x04) {
    if (buf.length < 4 + 16 + 2) return null;
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(4 + i).toString(16));
    const host = parts.join(':');
    const port = buf.readUInt16BE(4 + 16);
    return { cmd, addrType: atyp, host, port, consumed: 4 + 16 + 2 };
  }
  if (atyp === 0x03) {
    if (buf.length < 5) return null;
    const len = buf[4];
    if (buf.length < 5 + len + 2) return null;
    const host = buf.subarray(5, 5 + len).toString('utf8');
    const port = buf.readUInt16BE(5 + len);
    return { cmd, addrType: atyp, host, port, consumed: 5 + len + 2 };
  }
  return { error: 'bad_atyp' };
}

function reply(socket, rep, atyp = 0x01, addr = Buffer.from([0, 0, 0, 0]), port = 0) {
  const head = Buffer.from([0x05, rep, 0x00, atyp]);
  const portBuf = Buffer.allocUnsafe(2);
  portBuf.writeUInt16BE(port);
  socket.write(Buffer.concat([head, addr, portBuf]));
}

const MAX_BUFFERED = 256 * 1024;
const UDP_IDLE_DEFAULT_MS = 60000;

// UDP ASSOCIATE: the TCP control connection stays open while datagrams flow
// over a local UDP relay. Every datagram keeps its SOCKS5 address header, which
// the tunnel carries verbatim as [address][payload] inside one DATA frame.
function handleUdpAssociate({ socket, client, log, listen }) {
  const peerIp = String(socket.remoteAddress || '').replace(/^::ffff:/, '');
  let stream;
  try {
    stream = client.openStream({ host: '', port: 0, transport: protocol.TRANSPORT.UDP });
  } catch (err) {
    log.warn('socks5.udp_open_failed', { error: err.message });
    reply(socket, REP.GENERAL_FAILURE);
    socket.end();
    return;
  }

  let relay = null;
  let clientEndpoint = null;
  let closed = false;
  let idleTimer = null;
  const idleMs = client.limits?.udpIdleTimeoutMs || UDP_IDLE_DEFAULT_MS;

  const cleanup = (reason) => {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    idleTimer = null;
    if (relay) {
      try { relay.close(); } catch {}
      relay = null;
    }
    stream.close(reason || 'udp_associate_closed');
    if (!socket.destroyed) socket.end();
    log.info('socks5.udp_closed', { reason });
  };

  const touch = () => {
    if (!(idleMs > 0) || closed) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => cleanup('udp_idle_timeout'), idleMs);
    if (idleTimer.unref) idleTimer.unref();
  };

  socket.on('close', () => cleanup('tcp_closed'));
  socket.on('error', () => cleanup('tcp_error'));

  stream.on('open-error', (reason) => {
    log.warn('socks5.udp_open_failed', { reason });
    reply(socket, reason === 'TARGET_DENIED' ? REP.NOT_ALLOWED : REP.HOST_UNREACHABLE);
    socket.end();
  });

  stream.on('open', () => {
    if (closed) return;
    const configured = String(listen.host || '');
    const local = String(socket.localAddress || '').replace(/^::ffff:/, '');
    const bindHost = configured && configured !== '0.0.0.0' && configured !== '::'
      ? configured
      : (local || '127.0.0.1');
    const family = net.isIPv6(bindHost) ? 'udp6' : 'udp4';
    relay = dgram.createSocket(family);
    relay.on('error', (err) => {
      log.warn('socks5.udp_socket_error', { error: err.message });
      cleanup('udp_socket_error');
    });
    relay.on('message', (msg, rinfo) => {
      if (closed) return;
      if (!clientEndpoint) {
        if (peerIp && rinfo.address !== peerIp) {
          log.warn('socks5.udp_foreign_source', { source: `${rinfo.address}:${rinfo.port}` });
          return;
        }
        clientEndpoint = { address: rinfo.address, port: rinfo.port };
      } else if (rinfo.address !== clientEndpoint.address || rinfo.port !== clientEndpoint.port) {
        return;
      }
      if (msg.length < 4 || msg[0] !== 0 || msg[1] !== 0) return;
      if (msg[2] !== 0) {
        log.warn('socks5.udp_frag_unsupported');
        return;
      }
      try {
        protocol.decodeAddress(msg, 3);
      } catch (err) {
        log.warn('socks5.udp_bad_datagram', { error: err.message });
        return;
      }
      touch();
      stream.writeDatagram(msg.subarray(3));
    });
    relay.bind(0, bindHost, () => {
      if (closed) return;
      const port = relay.address().port;
      const tail = protocol.encodeAddress({ host: bindHost, port });
      socket.write(Buffer.concat([Buffer.from([0x05, REP.SUCCEEDED, 0x00]), tail]));
      log.info('socks5.udp_associate', { address: `${bindHost}:${port}` });
      touch();
    });
  });

  stream.on('data', (bytes) => {
    try {
      if (closed || !relay || !clientEndpoint) return;
      try {
        protocol.decodeAddress(bytes, 0);
      } catch (err) {
        log.warn('socks5.udp_bad_reply', { error: err.message });
        return;
      }
      const out = Buffer.concat([Buffer.from([0, 0, 0]), bytes]);
      if (out.length > protocol.MAX_UDP_PAYLOAD + 262) {
        log.warn('socks5.udp_reply_too_large', { bytes: out.length });
        return;
      }
      relay.send(out, clientEndpoint.port, clientEndpoint.address, (err) => {
        if (err) log.debug('socks5.udp_send_failed', { error: err.message });
      });
      touch();
    } finally {
      // The datagram left (or was discarded): release its inbound window so
      // the gateway can keep sending, without pausing the whole WebSocket.
      stream.ackInbound?.(bytes.length);
    }
  });

  stream.on('close', (reason) => cleanup(reason || 'stream_closed'));
}

function handleConnection(socket, client, log, listen) {
  let phase = 'greeting';
  let pending = Buffer.alloc(0);
  let stream = null;

  socket.on('error', (err) => log.warn('socks5.socket_error', { error: err.message }));

  const onData = (chunk) => {
    if (phase === 'bridged') return; // the bridge owns the socket from here
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > MAX_BUFFERED) {
      log.warn('socks5.buffer_overflow', { buffered: pending.length });
      reply(socket, REP.GENERAL_FAILURE);
      socket.destroy();
      return;
    }

    if (phase === 'greeting') {
      if (pending.length < 2) return;
      const nmethods = pending[1];
      if (pending.length < 2 + nmethods) return;
      const methods = pending.subarray(2, 2 + nmethods);
      if (!methods.includes(0x00)) {
        socket.end(Buffer.from([0x05, 0xff]));
        return;
      }
      socket.write(Buffer.from([0x05, 0x00]));
      pending = pending.subarray(2 + nmethods);
      phase = 'request';
    }

    if (phase === 'request') {
      const req = parseRequest(pending);
      if (!req) return;
      if (req.error) {
        reply(socket, REP.GENERAL_FAILURE);
        socket.end();
        return;
      }
      pending = pending.subarray(req.consumed);

      if (req.cmd === 0x03) {
        phase = 'udp';
        socket.removeListener('data', onData);
        handleUdpAssociate({ socket, client, log, listen });
        return;
      }
      if (req.cmd !== 0x01) {
        reply(socket, REP.COMMAND_NOT_SUPPORTED);
        socket.end();
        return;
      }

      log.info('socks5.connect', { target: `${req.host}:${req.port}` });
      try {
        stream = client.openStream({ host: req.host, port: req.port });
      } catch (err) {
        log.warn('socks5.open_failed', { error: err.message });
        reply(socket, REP.GENERAL_FAILURE);
        socket.end();
        return;
      }
      phase = 'opening';

      let replied = false;
      // A client that gives up while the gateway is still dialing must not
      // leave the stream registered in client.streams until WS teardown.
      const onEarlyClose = () => {
        if (replied) return;
        stream.close('client_closed');
      };
      socket.once('close', onEarlyClose);
      stream.on('open', () => {
        if (socket.destroyed) {
          onEarlyClose();
          return;
        }
        replied = true;
        socket.removeListener('close', onEarlyClose);
        reply(socket, REP.SUCCEEDED);
        socket.removeListener('data', onData);
        bridgeSocketToStream(socket, stream, log);
        if (pending.length) stream.write(pending);
        pending = Buffer.alloc(0);
        phase = 'bridged';
      });
      stream.on('open-error', (reason) => {
        replied = true;
        socket.removeListener('close', onEarlyClose);
        const rep = reason === 'TARGET_REFUSED' ? REP.CONNECTION_REFUSED
          : reason === 'TARGET_DENIED' ? REP.NOT_ALLOWED
          : REP.HOST_UNREACHABLE;
        reply(socket, rep);
        socket.end();
      });
      stream.on('close', (reason) => {
        // Closed before it ever opened (websocket dropped, open timeout):
        // answer the request instead of leaving the client hanging.
        if (replied) return;
        replied = true;
        socket.removeListener('close', onEarlyClose);
        log.warn('socks5.stream_closed', { reason });
        reply(socket, REP.GENERAL_FAILURE);
        socket.end();
      });
    }
  };

  socket.on('data', onData);
}

function createSocks5Server({ listen, client, log }) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    log.debug('socks5.tcp_accept', { peer: `${socket.remoteAddress}:${socket.remotePort}` });
    handleConnection(socket, client, log, listen);
  });
  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listen.port, listen.host, () => {
          server.removeListener('error', reject);
          log.info('socks5.listening', { address: `${listen.host}:${listen.port}` });
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) {
          try { socket.destroy(); } catch {}
        }
        sockets.clear();
      });
    },
  };
}

module.exports = { createSocks5Server, parseRequest, REP };
