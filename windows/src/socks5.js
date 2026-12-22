'use strict';

const net = require('node:net');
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

function handleConnection(socket, client, log) {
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
        // UDP ASSOCIATE is P2 / out of scope.
        reply(socket, REP.COMMAND_NOT_SUPPORTED);
        socket.end();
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

      stream.on('open', () => {
        reply(socket, REP.SUCCEEDED);
        socket.removeListener('data', onData);
        bridgeSocketToStream(socket, stream, log);
        if (pending.length) stream.write(pending);
        pending = Buffer.alloc(0);
        phase = 'bridged';
      });
      stream.on('open-error', (reason) => {
        const rep = reason === 'TARGET_REFUSED' ? REP.CONNECTION_REFUSED
          : reason === 'TARGET_DENIED' ? REP.NOT_ALLOWED
          : REP.HOST_UNREACHABLE;
        reply(socket, rep);
        socket.end();
      });
    }
  };

  socket.on('data', onData);
}

function createSocks5Server({ listen, client, log }) {
  const server = net.createServer((socket) => handleConnection(socket, client, log));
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
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { createSocks5Server, parseRequest, REP };
