'use strict';

// Detects when the client is already on the gateway's LAN, where starting the
// tunnel service would be pointless or loop traffic back onto itself. Mirrors
// android/lib/network.dart: compare the entry address against every local
// interface subnet, and the configured TUN routes against those subnets.

const dns = require('node:dns');
const net = require('node:net');
const os = require('node:os');
const { parseCidr } = require('./tun');

function ipToBigInt(address) {
  const clean = String(address || '').split('%')[0].trim();
  const family = net.isIP(clean);
  if (family === 4) {
    return { family, value: clean.split('.').reduce((acc, part) => (acc << 8n) + BigInt(Number(part)), 0n) };
  }
  if (family !== 6) return null;
  let hex = clean.toLowerCase();
  const v4 = hex.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const octets = v4[1].split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    hex = hex.slice(0, -v4[1].length) + `${hi}:${lo}`;
  }
  const halves = hex.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  const value = groups.reduce((acc, g) => (acc << 16n) + BigInt(parseInt(g || '0', 16)), 0n);
  return { family, value };
}

function prefixMatches(a, b, bits) {
  if (bits === 0) return true;
  const shift = BigInt((a.family === 6 ? 128 : 32) - bits);
  return (a.value >> shift) === (b.value >> shift);
}

function cidrContainsAddress(cidr, address) {
  const network = ipToBigInt(cidr.addr);
  const target = ipToBigInt(address);
  if (!network || !target || network.family !== target.family) return false;
  return prefixMatches(network, target, cidr.prefix);
}

function cidrsOverlap(a, b) {
  const na = ipToBigInt(a.addr);
  const nb = ipToBigInt(b.addr);
  if (!na || !nb || na.family !== nb.family) return false;
  return prefixMatches(na, nb, Math.min(a.prefix, b.prefix));
}

function maskToPrefix(netmask, family) {
  const parsed = ipToBigInt(netmask);
  if (!parsed || parsed.family !== family) return null;
  const total = family === 6 ? 128 : 32;
  const mask = parsed.value;
  if (mask === 0n) return 0;
  let prefix = 0;
  for (let i = total - 1; i >= 0; i--) {
    if (((mask >> BigInt(i)) & 1n) === 1n) prefix += 1;
    else break;
  }
  return prefix;
}

function localSubnets(interfaces) {
  const out = [];
  for (const list of Object.values(interfaces || {})) {
    for (const a of list || []) {
      if (!a || a.internal) continue;
      const address = String(a.address || '').split('%')[0].trim();
      const family = net.isIP(address);
      if (!family) continue;
      let prefix = null;
      if (typeof a.cidr === 'string' && a.cidr.includes('/')) {
        try {
          const c = parseCidr(a.cidr.split('%')[0]);
          prefix = c.prefix;
        } catch {}
      }
      if (prefix === null && a.netmask) prefix = maskToPrefix(a.netmask, family);
      if (prefix === null) continue;
      out.push(`${address}/${prefix}`);
    }
  }
  return out;
}

function entryHostOf(entryUrl) {
  try {
    const u = new URL(String(entryUrl || '').trim());
    let host = (u.hostname || '').trim();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    return host;
  } catch {
    return '';
  }
}

function checkGatewayLan({
  entryUrl,
  interfaces,
  routes = [],
  entryAddresses = [],
}) {
  const subnets = [];
  for (const raw of localSubnets(interfaces)) {
    try {
      subnets.push({ raw, cidr: parseCidr(raw) });
    } catch {}
  }
  if (subnets.length === 0) return { inGatewayLan: false };

  const host = entryHostOf(entryUrl);
  const candidates = [];
  if (host && net.isIP(host)) candidates.push(host);
  for (const address of entryAddresses || []) {
    const clean = String(address || '').split('%')[0].trim();
    if (net.isIP(clean)) candidates.push(clean);
  }
  for (const subnet of subnets) {
    for (const candidate of candidates) {
      if (cidrContainsAddress(subnet.cidr, candidate)) {
        return {
          inGatewayLan: true,
          detail: `网关入口 ${host || candidate} 与当前局域网 ${subnet.raw} 在同一网段`,
        };
      }
    }
  }

  const parsedRoutes = [];
  for (const raw of routes || []) {
    try {
      parsedRoutes.push({ raw: String(raw), cidr: parseCidr(raw) });
    } catch {}
  }
  for (const route of parsedRoutes) {
    for (const subnet of subnets) {
      if (cidrsOverlap(route.cidr, subnet.cidr)) {
        return {
          inGatewayLan: true,
          detail: `当前局域网 ${subnet.raw} 与分流路由 ${route.raw} 重叠`,
        };
      }
    }
  }
  return { inGatewayLan: false };
}

async function resolveGatewayEntryAddresses(
  entryUrl,
  { lookup = (host, opts) => dns.promises.lookup(host, opts), timeoutMs = 800 } = {},
) {
  const host = entryHostOf(entryUrl);
  if (!host) return [];
  if (net.isIP(host)) return [host];
  let timer = null;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve([]), timeoutMs);
      if (timer.unref) timer.unref();
    });
    const found = await Promise.race([
      lookup(host, { all: true }).then((rows) => (rows || []).map((r) => r.address).filter(Boolean)),
      timeout,
    ]);
    return Array.isArray(found) ? found : [];
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function checkGatewayLanOnHost({
  entryUrl,
  routes = [],
  interfaces = os.networkInterfaces(),
  lookup,
  timeoutMs = 800,
} = {}) {
  const entryAddresses = await resolveGatewayEntryAddresses(entryUrl, { lookup, timeoutMs });
  return checkGatewayLan({ entryUrl, interfaces, routes, entryAddresses });
}

function gatewayLanMessage(check) {
  if (!check || !check.inGatewayLan) return '';
  return check.detail
    ? `已经在内网，不能启动隧道服务（${check.detail}）`
    : '已经在内网，不能启动隧道服务';
}

module.exports = {
  checkGatewayLan,
  checkGatewayLanOnHost,
  cidrContainsAddress,
  cidrsOverlap,
  gatewayLanMessage,
  localSubnets,
  resolveGatewayEntryAddresses,
};
