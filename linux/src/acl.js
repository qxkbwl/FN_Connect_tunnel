'use strict';

// Target access control. Rules are deny-by-default: a target must both be in
// the allow-list and not fall into an unsafe address class (loopback,
// link-local, cloud metadata, multicast, broadcast, unspecified, reserved).
// The unsafe check can only be bypassed by an explicit opt-in flag.

const net = require('node:net');

const IPV4_BITS = 32;
const IPV6_BITS = 128;

function stripZone(ip) {
  const i = ip.indexOf('%');
  return i === -1 ? ip : ip.slice(0, i);
}

function parseIPv4(str) {
  const parts = str.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function parseIPv6(str) {
  str = stripZone(str);
  if (str.includes('.')) {
    // Embedded IPv4 tail, e.g. ::ffff:192.168.1.1
    const lastColon = str.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = parseIPv4(str.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >> 16n) & 0xffffn).toString(16);
    const lo = (v4 & 0xffffn).toString(16);
    str = `${str.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const pieces = str.split('::');
  if (pieces.length > 2) return null;
  const head = pieces[0] ? pieces[0].split(':') : [];
  const tail = pieces.length === 2 && pieces[1] ? pieces[1].split(':') : [];
  let groups;
  if (pieces.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    groups = [...head, ...Array(missing).fill('0'), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

// Normalize an IP string to { family, value, bits } or null.
// IPv4-mapped IPv6 (::ffff:0:0/96) is folded down to IPv4.
function normalizeAddress(input) {
  if (typeof input !== 'string') return null;
  const ip = stripZone(input.trim());
  const family = net.isIP(ip);
  if (family === 4) {
    const value = parseIPv4(ip);
    return value === null ? null : { family: 4, value, bits: IPV4_BITS };
  }
  if (family === 6) {
    const value = parseIPv6(ip);
    if (value === null) return null;
    if (value >> 32n === 0xffffn) {
      return { family: 4, value: value & 0xffffffffn, bits: IPV4_BITS };
    }
    return { family: 6, value, bits: IPV6_BITS };
  }
  return null;
}

function formatIPv4(value) {
  const n = Number(value);
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join('.');
}

function prefixMask(prefix, bits) {
  if (prefix === 0) return 0n;
  return ((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix);
}

function matchPrefix(value, base, prefix, bits) {
  const mask = prefixMask(prefix, bits);
  return (value & mask) === (base & mask);
}

// Returns a deny reason string when the address is inherently unsafe,
// otherwise null.
function unsafeReason(addr) {
  if (addr.family === 4) {
    const v = addr.value;
    const n = Number(v);
    const first = n >>> 24;
    if (first === 0) return 'unspecified';
    if (first === 127) return 'loopback';
    if (first === 169 && ((n >>> 16) & 0xff) === 254) {
      return n === 0xa9fea9fe ? 'cloud-metadata' : 'link-local';
    }
    if (first >= 224 && first <= 239) return 'multicast';
    if (first >= 240) return 'reserved-or-broadcast';
    return null;
  }
  // IPv6
  const v = addr.value;
  if (v === 0n) return 'unspecified';
  if (v === 1n) return 'loopback';
  if (matchPrefix(v, 0xfe80n << 112n, 10, 128)) return 'link-local';
  if (matchPrefix(v, 0xff00n << 112n, 8, 128)) return 'multicast';
  if (v === 0xfd00ec200000000000000000000000254n) return 'cloud-metadata';
  return null;
}

function parseCidr(text) {
  const s = String(text).trim();
  const slash = s.indexOf('/');
  const baseText = slash === -1 ? s : s.slice(0, slash);
  const addr = normalizeAddress(baseText);
  if (!addr) return null;
  let prefix = addr.bits;
  if (slash !== -1) {
    const raw = s.slice(slash + 1);
    if (!/^\d{1,3}$/.test(raw)) return null;
    prefix = Number(raw);
    if (prefix > addr.bits) return null;
  }
  return { family: addr.family, base: addr.value, prefix, bits: addr.bits };
}

function normalizePortList(ports, field) {
  if (ports === undefined) return [];
  if (!Array.isArray(ports)) throw new Error(`${field} must be an array`);
  const out = new Set();
  for (const p of ports) {
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new Error(`${field} contains invalid port: ${p}`);
    }
    out.add(p);
  }
  return [...out];
}

function normalizeEntry(entry, index) {
  if (!entry || typeof entry !== 'object') {
    throw new Error(`policy.allowed_targets[${index}] must be an object`);
  }
  const target = entry.cidr ?? entry.ip ?? entry.target;
  if (typeof target !== 'string' || target.trim() === '') {
    throw new Error(`policy.allowed_targets[${index}] needs an ip/cidr`);
  }
  const cidr = parseCidr(target);
  if (!cidr) throw new Error(`policy.allowed_targets[${index}] has invalid address: ${target}`);
  // tcp_ports must be explicit: an array of ports, or the string "all".
  // Omitting it allows no port at all, so a typo can never widen access.
  const raw = entry.tcp_ports;
  const ports = typeof raw === 'string' && raw.trim().toLowerCase() === 'all'
    ? null
    : new Set(normalizePortList(raw, `allowed_targets[${index}].tcp_ports`));
  // UDP is separate and also deny-by-default: omitting udp_ports allows none.
  const rawUdp = entry.udp_ports;
  const udpPorts = typeof rawUdp === 'string' && rawUdp.trim().toLowerCase() === 'all'
    ? null
    : new Set(normalizePortList(rawUdp, `allowed_targets[${index}].udp_ports`));
  return { ...cidr, ports, udpPorts, text: target };
}

function createAcl(policy = {}) {
  const entries = (policy.allowed_targets ?? []).map(normalizeEntry);
  const allowUnsafe = policy.allow_unsafe_targets === true;

  function check(ip, port, transport = 'tcp') {
    const addr = normalizeAddress(ip);
    if (!addr) {
      return { allowed: false, reason: 'TARGET_DENIED', detail: 'invalid-address' };
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { allowed: false, reason: 'TARGET_DENIED', detail: 'invalid-port' };
    }
    if (!allowUnsafe) {
      const unsafe = unsafeReason(addr);
      if (unsafe) {
        return { allowed: false, reason: 'TARGET_DENIED', detail: unsafe };
      }
    }
    for (const entry of entries) {
      if (entry.family !== addr.family) continue;
      const ports = transport === 'udp' ? entry.udpPorts : entry.ports;
      if (ports && !ports.has(port)) continue;
      if (matchPrefix(addr.value, entry.base, entry.prefix, entry.bits)) {
        return { allowed: true, reason: null, detail: null };
      }
    }
    return {
      allowed: false,
      reason: 'TARGET_DENIED',
      detail: entries.length === 0 ? 'no-allowlist' : 'not-in-allowlist',
    };
  }

  return {
    check,
    allowUnsafe,
    entries: entries.map((e) => ({
      family: e.family,
      base: e.base,
      prefix: e.prefix,
      ports: e.ports ? [...e.ports] : 'all',
      udpPorts: e.udpPorts ? [...e.udpPorts] : (e.udpPorts === null ? 'all' : []),
      text: e.text,
    })),
  };
}

module.exports = {
  createAcl,
  normalizeAddress,
  parseCidr,
  unsafeReason,
  matchPrefix,
  formatIPv4,
};
