'use strict';

// Wire protocol shared with the Linux gateway. Keep byte-compatible.
// Frame layout: [type:1][payload...], all multi-byte integers big-endian.
// See docs/PROTOCOL.md for the authoritative table.

const TYPES = Object.freeze({
  OPEN: 0x01,
  OPEN_RESULT: 0x02,
  DATA: 0x03,
  CREDIT: 0x04,
  FIN: 0x05,
  CLOSE: 0x06,
  STATE: 0x07,
  METRICS: 0x08,
});

const TYPE_NAMES = Object.freeze(
  Object.fromEntries(Object.entries(TYPES).map(([name, code]) => [code, name])),
);

const TRANSPORT = Object.freeze({ TCP: 0, UDP: 1 });

// Address header inside a UDP association's DATA payloads, SOCKS5-compatible:
// [atyp:1][address][port:uint16].
const ATYP = Object.freeze({ IPV4: 0x01, DOMAIN: 0x03, IPV6: 0x04 });

// Largest UDP payload a single datagram can carry over IPv4.
const MAX_UDP_PAYLOAD = 65507;

const STATE = Object.freeze({
  READY: 0,
  AUTH_REQUIRED: 1,
  AUTH_DENIED: 2,
  BACKOFF: 3,
  ERROR: 4,
});

class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProtocolError';
  }
}

const UINT32_MAX = 0xffffffff;

function assertUint(value, max, name) {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new ProtocolError(`${name} out of range: ${value}`);
  }
}

function assertBuffer(value, name) {
  if (!Buffer.isBuffer(value)) {
    throw new ProtocolError(`${name} must be a Buffer`);
  }
}

function utf8Capped(text, maxBytes) {
  const buf = Buffer.from(String(text), 'utf8');
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end);
}

function ipv6ToBuffer(text) {
  let s = text.split('%')[0];
  if (s.includes('.')) {
    const lastColon = s.lastIndexOf(':');
    const v4 = s.slice(lastColon + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new ProtocolError(`invalid IPv6 address: ${text}`);
    }
    s = `${s.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const pieces = s.split('::');
  if (pieces.length > 2) throw new ProtocolError(`invalid IPv6 address: ${text}`);
  const head = pieces[0] ? pieces[0].split(':') : [];
  const tail = pieces.length === 2 && pieces[1] ? pieces[1].split(':') : [];
  const groups = pieces.length === 2
    ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail]
    : head;
  if (groups.length !== 8) throw new ProtocolError(`invalid IPv6 address: ${text}`);
  const buf = Buffer.alloc(16);
  groups.forEach((group, i) => {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) throw new ProtocolError(`invalid IPv6 address: ${text}`);
    buf.writeUInt16BE(parseInt(group, 16), i * 2);
  });
  return buf;
}

// Encode a SOCKS5-style address header: [atyp][address][port].
function encodeAddress({ host, port }) {
  assertUint(port, 0xffff, 'port');
  const text = String(host ?? '').trim();
  if (!text) throw new ProtocolError('address host is required');
  let atyp;
  let addr;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
    atyp = ATYP.IPV4;
    addr = Buffer.from(text.split('.').map(Number));
    if (addr.length !== 4 || addr.some((n) => n > 255)) {
      throw new ProtocolError(`invalid IPv4 address: ${text}`);
    }
  } else if (text.includes(':')) {
    atyp = ATYP.IPV6;
    addr = ipv6ToBuffer(text);
  } else {
    atyp = ATYP.DOMAIN;
    addr = Buffer.from(text, 'utf8');
    if (addr.length === 0 || addr.length > 0xff) throw new ProtocolError('domain exceeds 255 bytes');
  }
  const buf = Buffer.allocUnsafe(1 + (atyp === ATYP.DOMAIN ? 1 : 0) + addr.length + 2);
  let o = 0;
  buf.writeUInt8(atyp, o); o += 1;
  if (atyp === ATYP.DOMAIN) {
    buf.writeUInt8(addr.length, o); o += 1;
  }
  addr.copy(buf, o); o += addr.length;
  buf.writeUInt16BE(port, o);
  return buf;
}

// Decode an address header at offset. Returns { atyp, host, port, headerLength }.
function decodeAddress(buf, offset = 0) {
  assertBuffer(buf, 'address buffer');
  needLength(buf, offset + 1, 'address');
  const atyp = buf.readUInt8(offset);
  if (atyp === ATYP.IPV4) {
    needLength(buf, offset + 7, 'IPv4 address');
    const host = `${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}.${buf[offset + 4]}`;
    return { atyp, host, port: buf.readUInt16BE(offset + 5), headerLength: 7 };
  }
  if (atyp === ATYP.IPV6) {
    needLength(buf, offset + 19, 'IPv6 address');
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(offset + 1 + i).toString(16));
    return { atyp, host: parts.join(':'), port: buf.readUInt16BE(offset + 17), headerLength: 19 };
  }
  if (atyp === ATYP.DOMAIN) {
    needLength(buf, offset + 2, 'domain address');
    const len = buf.readUInt8(offset + 1);
    needLength(buf, offset + 2 + len + 2, 'domain address');
    const host = buf.subarray(offset + 2, offset + 2 + len).toString('utf8');
    return { atyp, host, port: buf.readUInt16BE(offset + 2 + len), headerLength: 4 + len };
  }
  throw new ProtocolError(`unknown address type 0x${atyp.toString(16)}`);
}

function encodeOpen({ requestId, transport = TRANSPORT.TCP, port, host }) {
  assertUint(requestId, UINT32_MAX, 'requestId');
  assertUint(transport, 0xff, 'transport');
  assertUint(port, 0xffff, 'port');
  const hostBuf = Buffer.from(String(host ?? ''), 'utf8');
  if (hostBuf.length > 0xff) throw new ProtocolError('host exceeds 255 bytes');
  const buf = Buffer.allocUnsafe(1 + 4 + 1 + 2 + 1 + hostBuf.length);
  let o = 0;
  buf.writeUInt8(TYPES.OPEN, o); o += 1;
  buf.writeUInt32BE(requestId, o); o += 4;
  buf.writeUInt8(transport, o); o += 1;
  buf.writeUInt16BE(port, o); o += 2;
  buf.writeUInt8(hostBuf.length, o); o += 1;
  hostBuf.copy(buf, o);
  return buf;
}

function encodeOpenResult({ requestId, ok, reason = '' }) {
  assertUint(requestId, UINT32_MAX, 'requestId');
  assertUint(ok, 0xff, 'ok');
  const reasonBuf = utf8Capped(reason, 0xffff);
  const buf = Buffer.allocUnsafe(1 + 4 + 1 + 2 + reasonBuf.length);
  let o = 0;
  buf.writeUInt8(TYPES.OPEN_RESULT, o); o += 1;
  buf.writeUInt32BE(requestId, o); o += 4;
  buf.writeUInt8(ok, o); o += 1;
  buf.writeUInt16BE(reasonBuf.length, o); o += 2;
  reasonBuf.copy(buf, o);
  return buf;
}

function encodeData({ streamId, seq, bytes }) {
  assertUint(streamId, UINT32_MAX, 'streamId');
  assertUint(seq, UINT32_MAX, 'seq');
  assertBuffer(bytes, 'bytes');
  const buf = Buffer.allocUnsafe(1 + 4 + 4 + bytes.length);
  let o = 0;
  buf.writeUInt8(TYPES.DATA, o); o += 1;
  buf.writeUInt32BE(streamId, o); o += 4;
  buf.writeUInt32BE(seq, o); o += 4;
  bytes.copy(buf, o);
  return buf;
}

function encodeCredit({ streamId, bytes }) {
  assertUint(streamId, UINT32_MAX, 'streamId');
  assertUint(bytes, UINT32_MAX, 'bytes');
  const buf = Buffer.allocUnsafe(1 + 4 + 4);
  buf.writeUInt8(TYPES.CREDIT, 0);
  buf.writeUInt32BE(streamId, 1);
  buf.writeUInt32BE(bytes, 5);
  return buf;
}

function encodeFin({ streamId }) {
  assertUint(streamId, UINT32_MAX, 'streamId');
  const buf = Buffer.allocUnsafe(1 + 4);
  buf.writeUInt8(TYPES.FIN, 0);
  buf.writeUInt32BE(streamId, 1);
  return buf;
}

function encodeClose({ streamId, reason = '' }) {
  assertUint(streamId, UINT32_MAX, 'streamId');
  const reasonBuf = utf8Capped(reason, 0xffff);
  const buf = Buffer.allocUnsafe(1 + 4 + 2 + reasonBuf.length);
  let o = 0;
  buf.writeUInt8(TYPES.CLOSE, o); o += 1;
  buf.writeUInt32BE(streamId, o); o += 4;
  buf.writeUInt16BE(reasonBuf.length, o); o += 2;
  reasonBuf.copy(buf, o);
  return buf;
}

function encodeState({ stateCode, err = '' }) {
  assertUint(stateCode, 0xff, 'stateCode');
  const errBuf = utf8Capped(err, 0xffff);
  const buf = Buffer.allocUnsafe(1 + 1 + 2 + errBuf.length);
  let o = 0;
  buf.writeUInt8(TYPES.STATE, o); o += 1;
  buf.writeUInt8(stateCode, o); o += 1;
  buf.writeUInt16BE(errBuf.length, o); o += 2;
  errBuf.copy(buf, o);
  return buf;
}

function encodeMetrics({ txBytes, rxBytes, activeStreams }) {
  assertUint(activeStreams, UINT32_MAX, 'activeStreams');
  const buf = Buffer.allocUnsafe(1 + 8 + 8 + 4);
  let o = 0;
  buf.writeUInt8(TYPES.METRICS, o); o += 1;
  buf.writeBigUInt64BE(BigInt(txBytes ?? 0), o); o += 8;
  buf.writeBigUInt64BE(BigInt(rxBytes ?? 0), o); o += 8;
  buf.writeUInt32BE(activeStreams, o);
  return buf;
}

function needLength(buf, min, name) {
  if (buf.length < min) {
    throw new ProtocolError(`${name} truncated: ${buf.length} < ${min}`);
  }
}

function decodeMessage(buf) {
  if (!Buffer.isBuffer(buf)) throw new ProtocolError('message must be a Buffer');
  needLength(buf, 1, 'message');
  const typeCode = buf.readUInt8(0);
  const type = TYPE_NAMES[typeCode];
  if (!type) throw new ProtocolError(`unknown message type 0x${typeCode.toString(16)}`);

  switch (typeCode) {
    case TYPES.OPEN: {
      needLength(buf, 9, 'OPEN');
      const requestId = buf.readUInt32BE(1);
      const transport = buf.readUInt8(5);
      const port = buf.readUInt16BE(6);
      const hostLen = buf.readUInt8(8);
      needLength(buf, 9 + hostLen, 'OPEN host');
      if (buf.length !== 9 + hostLen) throw new ProtocolError('OPEN has trailing bytes');
      const host = buf.subarray(9, 9 + hostLen).toString('utf8');
      return { type, typeCode, requestId, transport, port, host };
    }
    case TYPES.OPEN_RESULT: {
      needLength(buf, 8, 'OPEN_RESULT');
      const requestId = buf.readUInt32BE(1);
      const ok = buf.readUInt8(5);
      const reasonLen = buf.readUInt16BE(6);
      needLength(buf, 8 + reasonLen, 'OPEN_RESULT reason');
      if (buf.length !== 8 + reasonLen) throw new ProtocolError('OPEN_RESULT has trailing bytes');
      const reason = buf.subarray(8, 8 + reasonLen).toString('utf8');
      return { type, typeCode, requestId, ok, reason };
    }
    case TYPES.DATA: {
      needLength(buf, 8, 'DATA');
      const streamId = buf.readUInt32BE(1);
      const seq = buf.readUInt32BE(5);
      const bytes = buf.subarray(9);
      return { type, typeCode, streamId, seq, bytes };
    }
    case TYPES.CREDIT: {
      needLength(buf, 9, 'CREDIT');
      if (buf.length !== 9) throw new ProtocolError('CREDIT has trailing bytes');
      return { type, typeCode, streamId: buf.readUInt32BE(1), bytes: buf.readUInt32BE(5) };
    }
    case TYPES.FIN: {
      needLength(buf, 5, 'FIN');
      if (buf.length !== 5) throw new ProtocolError('FIN has trailing bytes');
      return { type, typeCode, streamId: buf.readUInt32BE(1) };
    }
    case TYPES.CLOSE: {
      needLength(buf, 7, 'CLOSE');
      const streamId = buf.readUInt32BE(1);
      const reasonLen = buf.readUInt16BE(5);
      needLength(buf, 7 + reasonLen, 'CLOSE reason');
      if (buf.length !== 7 + reasonLen) throw new ProtocolError('CLOSE has trailing bytes');
      const reason = buf.subarray(7, 7 + reasonLen).toString('utf8');
      return { type, typeCode, streamId, reason };
    }
    case TYPES.STATE: {
      needLength(buf, 4, 'STATE');
      const stateCode = buf.readUInt8(1);
      const errLen = buf.readUInt16BE(2);
      needLength(buf, 4 + errLen, 'STATE err');
      if (buf.length !== 4 + errLen) throw new ProtocolError('STATE has trailing bytes');
      const err = buf.subarray(4, 4 + errLen).toString('utf8');
      return { type, typeCode, stateCode, err };
    }
    case TYPES.METRICS: {
      needLength(buf, 21, 'METRICS');
      if (buf.length !== 21) throw new ProtocolError('METRICS has trailing bytes');
      return {
        type,
        typeCode,
        txBytes: buf.readBigUInt64BE(1),
        rxBytes: buf.readBigUInt64BE(9),
        activeStreams: buf.readUInt32BE(17),
      };
    }
    default:
      throw new ProtocolError(`unhandled message type ${type}`);
  }
}

module.exports = {
  TYPES,
  TYPE_NAMES,
  TRANSPORT,
  ATYP,
  MAX_UDP_PAYLOAD,
  STATE,
  ProtocolError,
  encodeAddress,
  decodeAddress,
  encodeOpen,
  encodeOpenResult,
  encodeData,
  encodeCredit,
  encodeFin,
  encodeClose,
  encodeState,
  encodeMetrics,
  decodeMessage,
};
