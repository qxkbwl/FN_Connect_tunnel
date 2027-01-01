'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);
const MIN_TOKEN_LENGTH = 16;
const DEFAULT_MANAGEMENT_HOST = '127.0.0.1';
const DEFAULT_MANAGEMENT_PORT = 18081;
const MIN_GATEWAY_PORT = 1024;
// Only the SHA-256 of the retired public demo token is kept, so the literal
// value never ships in the gateway package or logs. Case/whitespace variants
// are rejected as well.
const RETIRED_DEMO_TOKEN_SHA256 = '58299516998585afcaaea5f0f4d3777230bac08f7cb6f99314f835f8c80bd1d0';

function isRetiredDemoToken(token) {
  const normalized = String(token ?? '').trim().toLowerCase();
  if (!normalized) return false;
  return crypto.createHash('sha256').update(normalized).digest('hex') === RETIRED_DEMO_TOKEN_SHA256;
}

function isLoopbackHost(host) {
  const normalized = String(host ?? '').trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

function parseGatewayPort(value) {
  if (value === undefined || value === null || value === '') return 0;
  const raw = typeof value === 'object' ? value.port : value;
  if (raw === undefined || raw === null || raw === '') return 0;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`gateway.port invalid: ${raw}`);
  }
  if (port !== 0 && port < MIN_GATEWAY_PORT) {
    throw new ConfigError(`gateway.port must be ${MIN_GATEWAY_PORT}-65535 (or 0 when unset)`);
  }
  return port;
}

function parseListen(value) {
  if (value === undefined || value === null) return { host: '0.0.0.0', port: 18081 };
  if (typeof value === 'object') {
    const port = Number(value.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new ConfigError(`listen.port invalid: ${value.port}`);
    }
    return { host: String(value.host ?? '0.0.0.0'), port };
  }
  const text = String(value).trim();
  let host;
  let portText;
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end === -1 || text[end + 1] !== ':') throw new ConfigError(`listen invalid: ${text}`);
    host = text.slice(1, end);
    portText = text.slice(end + 2);
  } else {
    const idx = text.lastIndexOf(':');
    if (idx === -1) {
      host = '0.0.0.0';
      portText = text;
    } else {
      host = text.slice(0, idx) || '0.0.0.0';
      portText = text.slice(idx + 1);
    }
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`listen port invalid: ${portText}`);
  }
  return { host, port };
}

function normalizePath(value) {
  let p = String(value ?? '/wisp/').trim();
  if (!p.startsWith('/')) p = `/${p}`;
  if (!p.endsWith('/')) p = `${p}/`;
  return p;
}

function positiveInt(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${name} must be a positive integer`);
  return n;
}

function normalizeDevices(auth) {
  const devices = [];
  const seenIds = new Set();
  const seenTokens = new Set();
  for (const [i, raw] of (auth.devices ?? []).entries()) {
    if (!raw || typeof raw !== 'object') throw new ConfigError(`authorization.devices[${i}] must be an object`);
    const deviceId = String(raw.device_id ?? raw.deviceId ?? '').trim();
    const token = String(raw.token ?? '').trim();
    if (!deviceId) throw new ConfigError(`authorization.devices[${i}].device_id is required`);
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new ConfigError(`authorization.devices[${i}].token must be at least ${MIN_TOKEN_LENGTH} chars`);
    }
    if (isRetiredDemoToken(token)) {
      throw new ConfigError(`authorization.devices[${i}].token must not use the public demo token`);
    }
    if (seenIds.has(deviceId)) throw new ConfigError(`duplicate device_id: ${deviceId}`);
    if (seenTokens.has(token)) throw new ConfigError('duplicate device token');
    seenIds.add(deviceId);
    seenTokens.add(token);
    devices.push({ deviceId, token });
  }
  return devices;
}

function loadConfig(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new ConfigError(`cannot read config ${filePath}: ${err.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`invalid JSON in ${filePath}: ${err.message}`);
  }

  const authorization = raw.authorization ?? {};
  const policy = raw.policy ?? {};
  const policyLimits = policy.limits ?? {};
  const logging = raw.logging ?? {};

  const required = authorization.required !== false;
  const devices = normalizeDevices(authorization);
  // The management page is always loopback-only. Old configs that used
  // 0.0.0.0:18081 for the combined listener are migrated to the loopback
  // management address; the public tunnel now uses gateway.port.
  const rawListen = parseListen(raw.listen);
  const listen = {
    host: isLoopbackHost(rawListen.host) ? rawListen.host : DEFAULT_MANAGEMENT_HOST,
    port: rawListen.port,
  };
  const gatewayPort = parseGatewayPort(raw.gateway);
  if (gatewayPort !== 0 && gatewayPort === listen.port) {
    throw new ConfigError('gateway.port must differ from the local management listen.port');
  }
  // Required auth with no devices, or without an external gateway port, is the
  // first-run setup state: the local management page is served, /readyz reports
  // setup_required and no external tunnel listener exists until setup completes.
  const setupRequired = required && (devices.length === 0 || gatewayPort === 0);

  const limits = {
    max_streams_per_device: positiveInt(
      policy.max_streams_per_device ?? policyLimits.max_streams_per_device, 64, 'max_streams_per_device'),
    max_streams_total: positiveInt(
      policy.max_streams_total ?? policyLimits.max_streams_total, 256, 'max_streams_total'),
    max_connections: positiveInt(
      policy.max_connections ?? policyLimits.max_connections, 256, 'max_connections'),
    stream_queue_bytes: positiveInt(
      policy.stream_queue_bytes ?? policyLimits.stream_queue_bytes, 256 * 1024, 'stream_queue_bytes'),
    device_queue_bytes: positiveInt(
      policy.device_queue_bytes ?? policyLimits.device_queue_bytes, 8 * 1024 * 1024, 'device_queue_bytes'),
    max_frame_bytes: positiveInt(
      policy.max_frame_bytes ?? policyLimits.max_frame_bytes, 16 * 1024 * 1024, 'max_frame_bytes'),
    metrics_interval_sec: Number(policy.metrics_interval_sec ?? policyLimits.metrics_interval_sec ?? 30),
    heartbeat_interval_sec: Number(
      policy.heartbeat_interval_sec ?? policyLimits.heartbeat_interval_sec ?? 30),
    udp_idle_timeout_sec: positiveInt(
      policy.udp_idle_timeout_sec ?? policyLimits.udp_idle_timeout_sec, 60, 'udp_idle_timeout_sec'),
    max_udp_payload_bytes: positiveInt(
      policy.max_udp_payload_bytes ?? policyLimits.max_udp_payload_bytes, 65507, 'max_udp_payload_bytes'),
  };
  if (limits.max_udp_payload_bytes > 65507) {
    throw new ConfigError('max_udp_payload_bytes must be <= 65507');
  }
  // A datagram is sent whole, so one must fit inside the initial credit window.
  if (limits.max_udp_payload_bytes + 262 > limits.stream_queue_bytes) {
    throw new ConfigError('stream_queue_bytes must be >= max_udp_payload_bytes + 262');
  }
  limits.udp_idle_timeout_ms = limits.udp_idle_timeout_sec * 1000;
  const dialTimeoutSec = Number(policy.dial_timeout_sec ?? 10);
  if (!(dialTimeoutSec > 0)) throw new ConfigError('policy.dial_timeout_sec must be > 0');
  limits.dial_timeout_ms = Math.round(dialTimeoutSec * 1000);

  const allowedTargets = policy.allowed_targets ?? [];
  if (!Array.isArray(allowedTargets)) throw new ConfigError('policy.allowed_targets must be an array');

  const allowedOrigins = policy.allowed_origins ?? [];
  if (!Array.isArray(allowedOrigins)) throw new ConfigError('policy.allowed_origins must be an array');

  const level = String(logging.level ?? 'info').toLowerCase();
  if (!LOG_LEVELS.has(level)) throw new ConfigError(`logging.level invalid: ${level}`);

  return {
    setupRequired,
    listen,
    gateway: { port: gatewayPort },
    path: normalizePath(raw.path),
    authorization: {
      required,
      deny_by_default: authorization.deny_by_default !== false,
      devices,
    },
    policy: {
      allowed_targets: allowedTargets,
      allow_unsafe_targets: policy.allow_unsafe_targets === true,
      allowed_origins: allowedOrigins.map(String),
      require_origin: policy.require_origin === true,
      dial_timeout_sec: dialTimeoutSec,
      limits,
    },
    logging: { level },
  };
}

module.exports = {
  loadConfig,
  parseListen,
  normalizePath,
  ConfigError,
  MIN_TOKEN_LENGTH,
  isRetiredDemoToken,
  isLoopbackHost,
  parseGatewayPort,
  MIN_GATEWAY_PORT,
  DEFAULT_MANAGEMENT_HOST,
  DEFAULT_MANAGEMENT_PORT,
};
