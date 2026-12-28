'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { parseRequest, REP, createSocks5Server } = require('../src/socks5');

function connectRequest(host, port, atyp) {
  if (atyp === 0x03) {
    const h = Buffer.from(host, 'utf8');
    const b = Buffer.alloc(4 + 1 + h.length + 2);
    b[0] = 5; b[1] = 1; b[2] = 0; b[3] = 3; b[4] = h.length;
    h.copy(b, 5); b.writeUInt16BE(port, 5 + h.length);
    return b;
  }
  if (atyp === 0x04) {
    const b = Buffer.alloc(4 + 16 + 2);
    b[0] = 5; b[1] = 1; b[2] = 0; b[3] = 4;
    b.writeUInt16BE(port, 4 + 16);
    return b;
  }
  const parts = host.split('.').map(Number);
  const b = Buffer.from([5, 1, 0, 1, ...parts, 0, 0]);
  b.writeUInt16BE(port, 8);
  return b;
}

test('parseRequest handles IPv4 CONNECT', () => {
  const buf = connectRequest('192.168.1.10', 22, 0x01);
  const req = parseRequest(buf);
  assert.equal(req.cmd, 1);
  assert.equal(req.host, '192.168.1.10');
  assert.equal(req.port, 22);
  assert.equal(req.consumed, buf.length);
});

test('parseRequest handles domain CONNECT', () => {
  const buf = connectRequest('nas.local', 3389, 0x03);
  const req = parseRequest(buf);
  assert.equal(req.host, 'nas.local');
  assert.equal(req.port, 3389);
});

test('parseRequest returns null when the frame is incomplete', () => {
  const buf = connectRequest('10.0.0.1', 80, 0x01);
  assert.equal(parseRequest(buf.subarray(0, 5)), null);
});

test('parseRequest flags a non-v5 version', () => {
  const buf = connectRequest('10.0.0.1', 80, 0x01);
  buf[0] = 4;
  assert.equal(parseRequest(buf).error, 'bad_version');
});

test('REP codes are the SOCKS5 standard values', () => {
  assert.equal(REP.SUCCEEDED, 0x00);
  assert.equal(REP.CONNECTION_REFUSED, 0x05);
  assert.equal(REP.COMMAND_NOT_SUPPORTED, 0x07);
});

test('a stream that closes before open ends the request with a failure reply', async () => {
  const stream = new EventEmitter();
  stream.write = () => true;
  stream.end = () => {};
  stream.close = () => {};
  let onOpenStream;
  const opened = new Promise((resolve) => { onOpenStream = resolve; });
  const client = {
    limits: {},
    openStream() {
      onOpenStream();
      return stream;
    },
  };
  const log = { info() {}, warn() {}, debug() {}, error() {} };
  const server = createSocks5Server({ listen: { host: '127.0.0.1', port: 0 }, client, log });
  await server.listen();
  const sock = net.connect(server.server.address().port, '127.0.0.1');
  await new Promise((resolve) => sock.once('connect', resolve));
  sock.write(Buffer.from([5, 1, 0]));
  await new Promise((resolve) => sock.once('data', resolve));
  sock.write(connectRequest('10.0.0.1', 80, 0x01));

  let replyBuf = Buffer.alloc(0);
  const replyPromise = new Promise((resolve) => {
    sock.on('data', (d) => {
      replyBuf = Buffer.concat([replyBuf, d]);
      if (replyBuf.length >= 10) resolve();
    });
  });
  await opened;
  stream.emit('close', 'ws_closed');
  await replyPromise;
  assert.equal(replyBuf[0], 5);
  assert.equal(replyBuf[1], REP.GENERAL_FAILURE);
  sock.destroy();
  await server.close();
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

test('closing the SOCKS5 server destroys live connections and resolves promptly', async () => {
  const client = { limits: {}, openStream() { throw new Error('not used'); } };
  const log = { info() {}, warn() {}, debug() {}, error() {} };
  const server = createSocks5Server({ listen: { host: '127.0.0.1', port: 0 }, client, log });
  await server.listen();
  const sock = net.connect(server.server.address().port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
  });
  sock.write(Buffer.from([5, 1, 0]));
  await new Promise((resolve) => sock.once('data', resolve));

  const sockClosed = new Promise((resolve) => sock.once('close', resolve));
  await withTimeout(server.close(), 500, 'socks5 close with a live connection');
  await withTimeout(sockClosed, 500, 'client socket closed with the server');
  assert.equal(server.server.listening, false);
  sock.destroy();
});

test('a client that aborts while the SOCKS5 request is still opening releases its stream', async () => {
  const closes = [];
  let onOpened;
  const opened = new Promise((resolve) => { onOpened = resolve; });
  const stream = new EventEmitter();
  stream.write = () => true;
  stream.end = () => {};
  stream.close = (reason) => { closes.push(reason); };
  const client = {
    limits: {},
    openStream() {
      onOpened();
      return stream;
    },
  };
  const log = { info() {}, warn() {}, debug() {}, error() {} };
  const server = createSocks5Server({ listen: { host: '127.0.0.1', port: 0 }, client, log });
  await server.listen();
  const sock = net.connect(server.server.address().port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
  });
  sock.write(Buffer.from([5, 1, 0]));
  await new Promise((resolve) => sock.once('data', resolve));
  sock.write(connectRequest('10.0.0.1', 80, 0x01));
  await opened;
  sock.destroy();
  for (let i = 0; i < 50 && closes.length === 0; i++) await tick();
  assert.deepEqual(closes, ['client_closed']);
  await withTimeout(server.close(), 500, 'socks5 close after early abort');
});
