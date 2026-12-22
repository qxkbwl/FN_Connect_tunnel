'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const protocol = require('../src/protocol');

function roundtrip(frame) {
  return protocol.decodeMessage(frame);
}

test('OPEN encodes big-endian fields and round-trips', () => {
  const frame = protocol.encodeOpen({
    requestId: 0x01020304,
    transport: protocol.TRANSPORT.TCP,
    port: 8080,
    host: '10.0.0.1',
  });
  assert.equal(frame[0], 0x01);
  assert.equal(frame.readUInt32BE(1), 0x01020304);
  assert.equal(frame[5], 0x00);
  assert.equal(frame.readUInt16BE(6), 8080);
  assert.equal(frame[8], 8);
  assert.equal(frame.subarray(9).toString(), '10.0.0.1');

  const msg = roundtrip(frame);
  assert.deepEqual(
    { type: msg.type, requestId: msg.requestId, transport: msg.transport, port: msg.port, host: msg.host },
    { type: 'OPEN', requestId: 0x01020304, transport: 0, port: 8080, host: '10.0.0.1' },
  );
});

test('OPEN supports non-ASCII hosts and rejects over-long hosts', () => {
  const msg = roundtrip(protocol.encodeOpen({ requestId: 1, port: 22, host: '内网主机' }));
  assert.equal(msg.host, '内网主机');
  assert.throws(
    () => protocol.encodeOpen({ requestId: 1, port: 22, host: 'a'.repeat(256) }),
    protocol.ProtocolError,
  );
});

test('OPEN_RESULT round-trips success and denial', () => {
  const ok = roundtrip(protocol.encodeOpenResult({ requestId: 7, ok: 1, reason: '' }));
  assert.equal(ok.type, 'OPEN_RESULT');
  assert.equal(ok.requestId, 7);
  assert.equal(ok.ok, 1);
  assert.equal(ok.reason, '');

  const denied = roundtrip(
    protocol.encodeOpenResult({ requestId: 8, ok: 0, reason: 'TARGET_DENIED' }),
  );
  assert.equal(denied.ok, 0);
  assert.equal(denied.reason, 'TARGET_DENIED');
});

test('DATA carries streamId, seq and the remaining bytes', () => {
  const payload = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  const frame = protocol.encodeData({ streamId: 42, seq: 3, bytes: payload });
  assert.equal(frame[0], 0x03);
  assert.equal(frame.readUInt32BE(1), 42);
  assert.equal(frame.readUInt32BE(5), 3);
  const msg = roundtrip(frame);
  assert.equal(msg.streamId, 42);
  assert.equal(msg.seq, 3);
  assert.deepEqual(msg.bytes, payload);
});

test('DATA allows an empty payload', () => {
  const msg = roundtrip(protocol.encodeData({ streamId: 1, seq: 0, bytes: Buffer.alloc(0) }));
  assert.equal(msg.bytes.length, 0);
});

test('CREDIT and FIN round-trip', () => {
  const credit = roundtrip(protocol.encodeCredit({ streamId: 5, bytes: 262144 }));
  assert.equal(credit.type, 'CREDIT');
  assert.equal(credit.streamId, 5);
  assert.equal(credit.bytes, 262144);

  const fin = roundtrip(protocol.encodeFin({ streamId: 5 }));
  assert.equal(fin.type, 'FIN');
  assert.equal(fin.streamId, 5);
});

test('CLOSE round-trips its reason', () => {
  const msg = roundtrip(protocol.encodeClose({ streamId: 9, reason: 'TARGET_CLOSED' }));
  assert.equal(msg.type, 'CLOSE');
  assert.equal(msg.streamId, 9);
  assert.equal(msg.reason, 'TARGET_CLOSED');
});

test('STATE round-trips state code and error text', () => {
  const msg = roundtrip(protocol.encodeState({ stateCode: protocol.STATE.AUTH_DENIED, err: 'AUTH_DENIED' }));
  assert.equal(msg.type, 'STATE');
  assert.equal(msg.stateCode, protocol.STATE.AUTH_DENIED);
  assert.equal(msg.err, 'AUTH_DENIED');
});

test('METRICS round-trips 64-bit counters', () => {
  const txBytes = 0x1_0000_0001n;
  const rxBytes = 0xffff_ffff_ffff_ffffn;
  const frame = protocol.encodeMetrics({ txBytes, rxBytes, activeStreams: 12 });
  assert.equal(frame.length, 21);
  const msg = roundtrip(frame);
  assert.equal(msg.txBytes, txBytes);
  assert.equal(msg.rxBytes, rxBytes);
  assert.equal(msg.activeStreams, 12);
});

test('decodeMessage rejects malformed input', () => {
  assert.throws(() => protocol.decodeMessage(Buffer.alloc(0)), protocol.ProtocolError);
  assert.throws(() => protocol.decodeMessage('not a buffer'), protocol.ProtocolError);
  assert.throws(() => protocol.decodeMessage(Buffer.from([0x99])), /unknown message type/);
  assert.throws(() => protocol.decodeMessage(Buffer.from([0x05, 0x00])), /truncated/);
  // FIN with trailing bytes
  assert.throws(
    () => protocol.decodeMessage(Buffer.concat([protocol.encodeFin({ streamId: 1 }), Buffer.from([0])])),
    /trailing bytes/,
  );
  // OPEN whose declared host length exceeds the frame
  assert.throws(
    () => protocol.decodeMessage(Buffer.from([0x01, 0, 0, 0, 1, 0, 0, 22, 5, 0x61])),
    /truncated/,
  );
});

test('encodeData rejects non-Buffer payloads', () => {
  assert.throws(() => protocol.encodeData({ streamId: 1, seq: 0, bytes: 'nope' }), protocol.ProtocolError);
});

test('address headers round-trip IPv4, IPv6 and domains', () => {
  const cases = [
    { host: '192.168.1.10', port: 18081, atyp: protocol.ATYP.IPV4, length: 7 },
    { host: 'fd00::1', port: 443, atyp: protocol.ATYP.IPV6, length: 19 },
    { host: 'example.com', port: 53, atyp: protocol.ATYP.DOMAIN, length: 15 },
  ];
  for (const c of cases) {
    const buf = protocol.encodeAddress(c);
    const out = protocol.decodeAddress(buf, 0);
    assert.equal(out.atyp, c.atyp);
    assert.equal(out.port, c.port);
    assert.equal(out.headerLength, c.length);
    if (c.atyp === protocol.ATYP.IPV6) assert.equal(require('node:net').isIPv6(out.host), true);
    else assert.equal(out.host, c.host);
  }
  // Offset decoding and truncation.
  const framed = Buffer.concat([Buffer.from([9, 9, 9]), protocol.encodeAddress({ host: '10.0.0.1', port: 22 })]);
  assert.equal(protocol.decodeAddress(framed, 3).host, '10.0.0.1');
  assert.throws(() => protocol.decodeAddress(framed, 4), protocol.ProtocolError);
  assert.throws(() => protocol.encodeAddress({ host: 'x'.repeat(256), port: 1 }), protocol.ProtocolError);
});
