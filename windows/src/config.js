'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = Object.freeze({
  entryUrl: 'wss://example.invalid/',
  path: '/wisp/',
  insecure: false,
  socks5: { listen: '127.0.0.1:1080', enabled: true },
  portForwards: [],
  tun: {
    enabled: false,
    name: 'FNTunnel',
    mtu: 1500,
    ipv4: '198.18.0.1',
    ipv6: 'fc00::1',
    routes: [],
    logLevel: 'warn',
  },
  controlUi: { listen: '127.0.0.1:18090' },
  loginBridge: {
    enabled: true,
    url: '',
    approvedOrigin: '',
    helper: '',
    tokenFile: '',
  },
  limits: {
    streamQueueBytes: 262144,
    connectTimeoutMs: 10000,
    heartbeatMs: 30000,
    maxUdpDatagramBytes: 65507,
    udpIdleTimeoutMs: 60000,
  },
  logging: { level: 'info' },
});

function parseHostPort(value, name) {
  const s = String(value ?? '').trim();
  const idx = s.lastIndexOf(':');
  if (idx <= 0) throw new Error(`${name} must be "host:port", got "${s}"`);
  const host = s.slice(0, idx);
  const port = Number(s.slice(idx + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} has invalid port: ${s}`);
  }
  return { host, port };
}

function normalizePath(p) {
  let s = String(p ?? '/wisp/');
  if (!s.startsWith('/')) s = '/' + s;
  if (!s.endsWith('/')) s = s + '/';
  return s;
}

function deepMerge(base, override) {
  if (override === undefined) return base;
  if (Array.isArray(base) || Array.isArray(override)) return override;
  if (
    base && override &&
    typeof base === 'object' && typeof override === 'object'
  ) {
    const out = { ...base };
    for (const key of Object.keys(override)) {
      out[key] = deepMerge(base[key], override[key]);
    }
    return out;
  }
  return override;
}

function loadConfig(file) {
  const raw = file && fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : {};
  const merged = deepMerge(DEFAULTS, raw);
  const cfg = {
    entryUrl: String(merged.entryUrl).replace(/\/+$/, ''),
    path: normalizePath(merged.path),
    insecure: Boolean(merged.insecure),
    deviceToken: merged.deviceToken || process.env.FN_TUNNEL_TOKEN || '',
    socks5: {
      enabled: merged.socks5.enabled !== false,
      ...parseHostPort(merged.socks5.listen, 'socks5.listen'),
    },
    portForwards: (merged.portForwards || []).map((f, i) => {
      const listen = parseHostPort(f.listen, `portForwards[${i}].listen`);
      const target = parseHostPort(f.target, `portForwards[${i}].target`);
      return { listen, target };
    }),
    tun: {
      enabled: merged.tun.enabled === true,
      name: String(merged.tun.name ?? 'FNTunnel'),
      mtu: Number(merged.tun.mtu ?? 1500),
      ipv4: String(merged.tun.ipv4 ?? '198.18.0.1'),
      ipv6: merged.tun.ipv6 === null ? '' : String(merged.tun.ipv6 ?? 'fc00::1'),
      routes: (merged.tun.routes || []).map(String),
      logLevel: String(merged.tun.logLevel ?? 'warn'),
    },
    controlUi: parseHostPort(merged.controlUi.listen, 'controlUi.listen'),
    loginBridge: {
      enabled: merged.loginBridge.enabled !== false,
      url: String(merged.loginBridge.url || ''),
      approvedOrigin: String(merged.loginBridge.approvedOrigin || ''),
      helper: String(merged.loginBridge.helper || ''),
      tokenFile: String(merged.loginBridge.tokenFile || ''),
    },
    limits: merged.limits,
    logging: merged.logging,
  };
  if (!cfg.entryUrl) throw new Error('entryUrl is required');
  return cfg;
}

function configPathFromArgs(argv) {
  const i = argv.indexOf('--config');
  if (i >= 0 && argv[i + 1]) return path.resolve(argv[i + 1]);
  const env = process.env.FN_TUNNEL_CONFIG;
  if (env) return path.resolve(env);
  return path.resolve('config.json');
}

module.exports = {
  DEFAULTS,
  loadConfig,
  parseHostPort,
  normalizePath,
  configPathFromArgs,
};
