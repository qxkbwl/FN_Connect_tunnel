'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRequest, REP } = require('../src/socks5');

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
