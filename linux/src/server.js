#!/usr/bin/env node
'use strict';

const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const {
  loadConfig,
  ConfigError,
  MIN_TOKEN_LENGTH,
  MIN_GATEWAY_PORT,
  isRetiredDemoToken,
} = require('./config');
const { createLogger } = require('./logger');
const { createAcl, parseCidr } = require('./acl');
const { createWispHandler } = require('./wsHandler');

const VERSION = require('../package.json').version;

const WEB_DIR = path.join(__dirname, '..', 'web');
const SETUP_BODY_LIMIT = 16 * 1024;
const SETUP_DEVICE_ID = 'dev-main';
const MAX_SETUP_TARGETS = 64;
const MANAGEMENT_PORT_FORBIDDEN = 18081;
const DEFAULT_UI_PREFIX = '/app/fn-tunnel-gateway';
const PAGE_CSP = "default-src 'self'; style-src 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'";

class SetupError extends Error {
  constructor(message, statusCode = 400, code = null) {
    super(message);
    this.name = 'SetupError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function readWebFile(name) {
  return fs.readFileSync(path.join(WEB_DIR, name), 'utf8');
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendJson(res, statusCode, body) {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

function sendHtml(res, html, method = 'GET') {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': PAGE_CSP,
  });
  res.end(method === 'HEAD' ? undefined : html);
}

function sendScript(res, js, method = 'GET') {
  res.writeHead(200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Content-Length': Buffer.byteLength(js),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(method === 'HEAD' ? undefined : js);
}

function rejectManagementUpgrade(socket) {
  const response =
    'HTTP/1.1 404 Not Found\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    'Content-Length: 10\r\n' +
    'Connection: close\r\n' +
    'Cache-Control: no-store\r\n' +
    '\r\n' +
    'not found\n';
  try {
    socket.end(response);
  } catch {
    try { socket.destroy(); } catch {}
  }
}

function parsePortList(value, label) {
  const text = String(value ?? '').trim();
  if (!text) return { all: false, ports: [] };
  if (text.toLowerCase() === 'all') return { all: true, ports: [] };
  const out = new Set();
  for (const part of text.split(/[\s,，]+/).filter(Boolean)) {
    if (!/^\d{1,5}$/.test(part)) {
      throw new SetupError(`${label} 端口无效：${part}`);
    }
    const port = Number(part);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new SetupError(`${label} 端口超出范围：${part}`);
    }
    out.add(port);
  }
  return { all: false, ports: [...out] };
}

function parseSetupTargets(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return [];
  const targets = [];
  const seen = new Set();
  for (const part of raw.split(/[\s,，;；]+/).filter(Boolean)) {
    const cidr = parseCidr(part);
    if (!cidr) throw new SetupError(`允许访问的目标网段无效：${part}`);
    if (cidr.prefix === 0) {
      throw new SetupError('不允许填写默认路由 0.0.0.0/0 或 ::/0，请只填写明确的内网目标网段');
    }
    const key = `${cidr.family}:${cidr.base.toString()}:${cidr.prefix}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(part);
    if (targets.length > MAX_SETUP_TARGETS) {
      throw new SetupError(`允许访问的目标网段最多 ${MAX_SETUP_TARGETS} 个`);
    }
  }
  return targets;
}

function buildSetupToken(raw) {
  let token = typeof raw === 'string' ? raw.trim() : '';
  let generated = false;
  if (!token) {
    token = crypto.randomBytes(32).toString('base64url');
    generated = true;
  } else {
    if (!/^[\x21-\x7e]+$/.test(token) || token.length < MIN_TOKEN_LENGTH || token.length > 256) {
      throw new SetupError(`设备密钥需为 ${MIN_TOKEN_LENGTH}–256 位可见 ASCII 字符，且不能包含空白`);
    }
    if (isRetiredDemoToken(token)) {
      throw new SetupError('不能使用公开示例令牌，请设置独立随机密钥');
    }
  }
  return { token, generated };
}

function parseExternalGatewayPort(raw, managementPort) {
  const text = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim();
  if (!text) {
    throw new SetupError('请填写对外网关端口（1024–65535，且不能是 18081）');
  }
  if (!/^\d{1,5}$/.test(text)) {
    throw new SetupError('对外网关端口必须是 1024–65535 的整数');
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < MIN_GATEWAY_PORT || port > 65535) {
    throw new SetupError(`对外网关端口必须在 ${MIN_GATEWAY_PORT}–65535 之间`);
  }
  if (port === MANAGEMENT_PORT_FORBIDDEN || port === managementPort) {
    throw new SetupError(`对外网关端口不能使用本地管理端口 ${MANAGEMENT_PORT_FORBIDDEN}，请更换端口`);
  }
  return port;
}

function buildSetupTargets(payload) {
  const targets = parseSetupTargets(payload.targets);
  const tcp = parsePortList(payload.tcpPorts, 'TCP');
  const udp = parsePortList(payload.udpPorts, 'UDP');
  const hasTcp = tcp.all || tcp.ports.length > 0;
  const hasUdp = udp.all || udp.ports.length > 0;
  if (targets.length === 0 && (hasTcp || hasUdp)) {
    throw new SetupError('填写端口前请先填写允许访问的目标网段；留空目标与端口表示默认不允许访问任何内网目标');
  }
  if (targets.length > 0 && !hasTcp && !hasUdp) {
    throw new SetupError('填写了目标网段时，至少需要填写 TCP 或 UDP 端口之一（或 all）');
  }
  return targets.map((cidr) => ({
    cidr,
    tcp_ports: tcp.all ? 'all' : tcp.ports,
    udp_ports: udp.all ? 'all' : udp.ports,
  }));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > SETUP_BODY_LIMIT) {
        fail(new SetupError('请求体过大', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(text || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new SetupError('请求必须为 JSON 对象');
        }
        resolve(parsed);
      } catch (err) {
        reject(err instanceof SetupError ? err : new SetupError('请求不是有效的 JSON'));
      }
    });
    req.on('error', () => fail(new SetupError('读取请求失败')));
  });
}

function persistSetup(configPath, raw) {
  const content = `${JSON.stringify(raw, null, 2)}\n`;
  const tmp = `${configPath}.setup-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  let nextConfig;
  try {
    nextConfig = loadConfig(tmp);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    if (err instanceof ConfigError) throw new SetupError(err.message);
    throw err;
  }
  try {
    fs.renameSync(tmp, configPath);
  } catch (err) {
    if (process.platform === 'win32' && ['EPERM', 'EEXIST', 'EACCES'].includes(err.code)) {
      fs.writeFileSync(configPath, content, { mode: 0o600 });
      try { fs.unlinkSync(tmp); } catch {}
    } else {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }
  try { fs.chmodSync(configPath, 0o600); } catch {}
  return nextConfig;
}

function canBindPublicPort(port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (err) => {
      probe.close(() => {});
      if (err.code === 'EADDRINUSE') {
        reject(new SetupError(`对外网关端口 ${port} 已被占用，请更换端口`));
      } else if (err.code === 'EACCES' || err.code === 'EPERM') {
        reject(new SetupError(`对外网关端口 ${port} 无法绑定（权限不足），请更换 1024 以上端口`));
      } else {
        reject(new SetupError(`对外网关端口 ${port} 无法绑定，请更换端口`));
      }
    });
    probe.once('listening', () => {
      probe.close((err) => {
        if (err) reject(new SetupError(`对外网关端口 ${port} 检查失败，请更换端口`));
        else resolve();
      });
    });
    probe.listen(port, '0.0.0.0');
  });
}

function formatListen(host, port) {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

function splitRawPath(rawUrl) {
  const value = String(rawUrl || '/');
  const index = value.indexOf('?');
  return index === -1 ? value : value.slice(0, index);
}

function hostnameFromHostHeader(value) {
  const first = String(value ?? '').split(',')[0].trim().toLowerCase();
  if (!first) return '';
  if (first.startsWith('[')) {
    const end = first.indexOf(']');
    return end > 0 ? first.slice(1, end) : '';
  }
  const colon = first.lastIndexOf(':');
  return colon > 0 && /^\d+$/.test(first.slice(colon + 1)) ? first.slice(0, colon) : first;
}

// Browsers send an Origin for setup POSTs. Through the fnOS unified gateway the
// forwarded Host header may omit the LAN web-UI port (nginx $host) or be an
// internal name while X-Forwarded-Host / X-Trim-* headers describe the real
// authenticated request. Compare hostnames (ignoring ports) across those
// headers, and accept requests that fnOS explicitly marked as gateway-
// authenticated; a cross-site Origin without fnOS identity headers stays 403.
function isSetupOriginAllowed(req, viaGateway) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let parsedOrigin;
  try { parsedOrigin = new URL(origin); } catch { return false; }
  const originHost = hostnameFromHostHeader(parsedOrigin.hostname);
  if (!originHost) return false;
  const candidates = [];
  for (const header of ['host', 'x-forwarded-host', 'x-forwarded-server']) {
    const value = req.headers[header];
    if (!value) continue;
    for (const part of String(value).split(',')) {
      const hostname = hostnameFromHostHeader(part);
      if (hostname) candidates.push(hostname);
    }
  }
  if (candidates.includes(originHost)) return true;
  if (viaGateway && (req.headers['x-trim-userid'] || req.headers['x-trim-isadmin'])) return true;
  return false;
}

function normalizeUiPrefix(value) {
  let prefix = String(value ?? '').trim();
  if (!prefix) return '';
  if (!prefix.startsWith('/')) prefix = `/${prefix}`;
  if (prefix.length > 1 && prefix.endsWith('/')) prefix = prefix.slice(0, -1);
  return prefix;
}

function createGatewayServer({
  config,
  logger,
  configPath = null,
  uiSocket = '',
  uiPrefix = DEFAULT_UI_PREFIX,
} = {}) {
  const aclState = { current: createAcl(config.policy) };
  // Sessions hold this stable view; a successful first-run setup swaps the
  // underlying ACL so the new allow-list applies without restarting the process.
  const acl = {
    check: (...args) => aclState.current.check(...args),
    get entries() { return aclState.current.entries; },
    get allowUnsafe() { return aclState.current.allowUnsafe; },
  };
  const wisp = createWispHandler({ config, logger, acl });
  const web = {
    indexHtml: readWebFile('index.html'),
    indexJs: readWebFile('index.js'),
    setupHtml: readWebFile('setup.html'),
    setupJs: readWebFile('setup.js'),
  };

  // External tunnel listener: bound on 0.0.0.0 at the port chosen during the
  // one-time setup. It only accepts WebSocket upgrades for the tunnel path and
  // never serves the management page, setup API or health endpoints.
  const gatewayServer = http.createServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 10, 'Cache-Control': 'no-store' });
    res.end('not found\n');
  });
  gatewayServer.on('upgrade', (req, socket, head) => wisp.handleUpgrade(req, socket, head));
  gatewayServer.on('error', (err) => {
    logger.error('gateway.server_error', { errorCode: err.code || 'GATEWAY_SERVER_ERROR' });
  });

  function listenGateway(port) {
    if (gatewayServer.listening) {
      return Promise.resolve(gatewayServer.address());
    }
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        gatewayServer.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        gatewayServer.removeListener('error', onError);
        resolve(gatewayServer.address());
      };
      gatewayServer.once('error', onError);
      gatewayServer.once('listening', onListening);
      gatewayServer.listen(port, '0.0.0.0');
    });
  }

  function closeGateway() {
    if (!gatewayServer.listening) return Promise.resolve();
    return new Promise((resolve) => gatewayServer.close(() => resolve()));
  }

  const setupRequired = () => config.setupRequired === true;
  const setupHtml = () => web.setupHtml
    .replace(/__LISTEN_PORT__/g, escapeHtml(config.listen.port))
    .replace(/__LISTEN_HOST__/g, escapeHtml(config.listen.host))
    .replace(/__MANAGEMENT_ADDR__/g, escapeHtml(formatListen(config.listen.host, config.listen.port)));
  const indexHtml = () => web.indexHtml
    .replace(/__GATEWAY_PORT__/g, escapeHtml(config.gateway && config.gateway.port > 0 ? config.gateway.port : '—'));

  async function handleSetup(req, res, { viaGateway = false } = {}) {
    if (!setupRequired()) {
      sendJson(res, 409, {
        ok: false,
        error: 'already_setup',
        message: '首次安全设置已完成并锁定，网页不再允许修改设备密钥、对外网关端口或访问策略；忘记或需要修改请卸载并重新安装应用。',
      });
      return;
    }
    if (!configPath) {
      sendJson(res, 500, { ok: false, error: 'no_config_path', message: '未提供配置文件路径，无法保存首次设置。' });
      return;
    }
    if (!isSetupOriginAllowed(req, viaGateway)) {
      logger.warn('setup.origin_rejected', {
        viaGateway,
        host: req.headers.host || '',
        forwardedHost: req.headers['x-forwarded-host'] || '',
        originHost: (() => { try { return new URL(req.headers.origin).hostname; } catch { return ''; } })(),
      });
      sendJson(res, 403, { ok: false, error: 'bad_origin', message: '请求来源不被允许。' });
      return;
    }
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      sendJson(res, 415, { ok: false, error: 'unsupported_media_type', message: '请求必须为 application/json。' });
      return;
    }
    let payload;
    try {
      payload = await readJsonBody(req);
    } catch (err) {
      if (err instanceof SetupError) {
        sendJson(res, err.statusCode, { ok: false, error: err.code || 'bad_request', message: err.message });
      } else {
        sendJson(res, 400, { ok: false, error: 'bad_request', message: '读取请求失败。' });
      }
      return;
    }
    let token;
    let generated;
    let entries;
    let gatewayPort;
    try {
      ({ token, generated } = buildSetupToken(payload.token));
      entries = buildSetupTargets(payload);
      gatewayPort = parseExternalGatewayPort(payload.gatewayPort, config.listen.port);
      await canBindPublicPort(gatewayPort);
    } catch (err) {
      if (err instanceof SetupError) {
        logger.warn('setup.rejected', { reason: err.message });
        sendJson(res, err.statusCode, { ok: false, error: 'invalid_setup', message: err.message });
        return;
      }
      throw err;
    }

    // Bind the public gateway listener before persisting, so a port conflict
    // leaves the config untouched and the setup page can retry another port.
    try {
      await listenGateway(gatewayPort);
    } catch (err) {
      logger.warn('setup.gateway_port_failed', { errorCode: err.code || 'LISTEN_FAILED', port: gatewayPort });
      sendJson(res, 400, { ok: false, error: 'invalid_setup', message: `对外网关端口 ${gatewayPort} 无法监听（${err.code || 'LISTEN_FAILED'}），请更换端口` });
      return;
    }

    let existingRaw = {};
    try {
      const text = fs.readFileSync(configPath, 'utf8');
      existingRaw = JSON.parse(text);
      if (!existingRaw || typeof existingRaw !== 'object' || Array.isArray(existingRaw)) existingRaw = {};
    } catch (err) {
      if (err.code !== 'ENOENT') {
        await closeGateway();
        sendJson(res, 500, { ok: false, error: 'read_config_failed', message: '无法读取当前配置文件。' });
        return;
      }
    }
    const raw = {
      ...existingRaw,
      listen: formatListen(config.listen.host, config.listen.port),
      gateway: { ...(existingRaw.gateway || {}), port: gatewayPort },
      authorization: {
        ...(existingRaw.authorization || {}),
        required: true,
        deny_by_default: true,
        devices: [{ device_id: SETUP_DEVICE_ID, token }],
      },
      policy: {
        ...(existingRaw.policy || {}),
        allowed_targets: entries,
        allow_unsafe_targets: false,
      },
      setup: {
        completed: true,
        completed_at: new Date().toISOString(),
        version: 2,
      },
    };

    let nextConfig;
    try {
      nextConfig = persistSetup(configPath, raw);
    } catch (err) {
      await closeGateway();
      logger.error('setup.persist_failed', { error: err.code || err.name || 'SETUP_WRITE_FAILED' });
      sendJson(res, 500, { ok: false, error: 'persist_failed', message: '保存首次设置失败，请检查配置文件目录权限后重试。' });
      return;
    }

    Object.assign(config, nextConfig);
    aclState.current = createAcl(nextConfig.policy);
    logger.info('setup.completed', {
      deviceId: SETUP_DEVICE_ID,
      allowedTargets: entries.length,
      tokenGenerated: generated,
      gatewayPort,
    });
    sendJson(res, 200, {
      ok: true,
      token,
      tokenGenerated: generated,
      deviceId: SETUP_DEVICE_ID,
      allowedTargets: entries.length,
      gateway: { host: '0.0.0.0', port: gatewayPort },
      management: { host: config.listen.host, port: config.listen.port },
      message: '首次安全设置已完成并锁定；后续如需修改密钥或端口，请卸载并重新安装应用。',
    });
  }

  function serveManagement(req, res, rawPath, prefix = '', viaGateway = false) {
    let pathname = rawPath;
    if (prefix && pathname === prefix) {
      res.writeHead(308, { Location: `${prefix}/`, 'Content-Length': 0, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (prefix && pathname.startsWith(`${prefix}/`)) pathname = pathname.slice(prefix.length);
    const method = req.method || 'GET';
    if (pathname === '/api/setup') {
      if (method !== 'POST') {
        res.writeHead(405, { Allow: 'POST', 'Content-Length': 0 });
        res.end();
        return;
      }
      handleSetup(req, res, { viaGateway }).catch((err) => {
        logger.error('setup.error', { error: err && err.code ? err.code : 'SETUP_ERROR' });
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'internal_error', message: '首次设置失败，请查看网关日志。' });
        } else {
          try { res.end(); } catch {}
        }
      });
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': 0 });
      res.end();
      return;
    }
    switch (pathname) {
      case '/':
      case '/index.html':
      case '/setup':
        if (setupRequired()) sendHtml(res, setupHtml(), method);
        else sendHtml(res, indexHtml(), method);
        return;
      case '/setup.js':
        sendScript(res, web.setupJs, method);
        return;
      case '/index.js':
        sendScript(res, web.indexJs, method);
        return;
      case '/healthz':
        sendJson(res, 200, { status: 'ok' });
        return;
      case '/readyz':
        if (setupRequired()) sendJson(res, 503, { status: 'setup_required' });
        else if (gatewayServer.listening) sendJson(res, 200, { status: 'ready' });
        else sendJson(res, 503, { status: 'gateway_unavailable' });
        return;
      default:
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 10 });
        res.end('not found\n');
    }
  }

  const server = http.createServer((req, res) => serveManagement(req, res, splitRawPath(req.url)));
  // The management port is intentionally loopback-only and must never accept
  // tunnel WebSocket traffic; upgrades on it are rejected.
  server.on('upgrade', (req, socket) => rejectManagementUpgrade(socket));

  // Optional fnOS unified-gateway listener (Unix domain socket). fnOS serves
  // the authenticated app entry /app/fn-tunnel-gateway/ and forwards it to this socket,
  // so the "open app" button works without exposing TCP management port 18081
  // to the LAN. Requests may arrive with the gateway prefix intact or stripped.
  let gatewayUiServer = null;
  const normalizedUiPrefix = normalizeUiPrefix(uiPrefix);
  if (uiSocket) {
    gatewayUiServer = http.createServer((req, res) => {
      serveManagement(req, res, splitRawPath(req.url), normalizedUiPrefix, true);
    });
    gatewayUiServer.on('upgrade', (req, socket) => rejectManagementUpgrade(socket));
    gatewayUiServer.on('error', (err) => {
      logger.error('ui_socket.server_error', { errorCode: err.code || 'UI_SOCKET_SERVER_ERROR' });
    });
  }

  function listenUiSocket() {
    if (!gatewayUiServer) return Promise.resolve(null);
    if (process.platform === 'win32') {
      // Windows has no filesystem Unix sockets; Node exposes named pipes via
      // the \\\\.\\pipe\\ path form. Production runs on Linux/fnOS only, but
      // this keeps the gateway UI route testable on Windows development hosts.
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          gatewayUiServer.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          gatewayUiServer.removeListener('error', onError);
          resolve(uiSocket);
        };
        gatewayUiServer.once('error', onError);
        gatewayUiServer.once('listening', onListening);
        gatewayUiServer.listen(uiSocket);
      });
    }
    try {
      fs.mkdirSync(path.dirname(uiSocket), { recursive: true });
      let existing = null;
      try { existing = fs.lstatSync(uiSocket); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (existing) {
        if (existing.isSocket()) fs.unlinkSync(uiSocket);
        else throw new Error(`ui socket path exists and is not a socket: ${uiSocket}`);
      }
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        gatewayUiServer.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        gatewayUiServer.removeListener('error', onError);
        try { fs.chmodSync(uiSocket, 0o660); } catch {}
        resolve(uiSocket);
      };
      gatewayUiServer.once('error', onError);
      gatewayUiServer.once('listening', onListening);
      gatewayUiServer.listen(uiSocket);
    });
  }

  function closeUiSocket() {
    if (!gatewayUiServer || !gatewayUiServer.listening) return Promise.resolve();
    return new Promise((resolve) => gatewayUiServer.close(() => resolve()));
  }

  return {
    server,
    gatewayServer,
    gatewayUiServer,
    listenGateway,
    closeGateway,
    listenUiSocket,
    closeUiSocket,
    wisp,
    acl,
  };
}

function usage() {
  return 'Usage: node src/server.js --config <path-to-config.json>\n';
}

async function listenManagement(server, host, port) {
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string', short: 'c' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(usage());
    return;
  }
  const configPath = values.config || path.join(__dirname, '..', 'config', 'config.json');
  const config = loadConfig(configPath);
  const logger = createLogger({ level: config.logging.level, version: VERSION });
  const uiSocket = String(process.env.FN_GATEWAY_SOCKET || '').trim();
  const uiPrefix = normalizeUiPrefix(process.env.FN_GATEWAY_PREFIX || DEFAULT_UI_PREFIX);
  const {
    server,
    listenGateway,
    closeGateway,
    listenUiSocket,
    closeUiSocket,
    wisp,
  } = createGatewayServer({ config, logger, configPath, uiSocket, uiPrefix });

  try {
    await listenManagement(server, config.listen.host, config.listen.port);
  } catch (err) {
    logger.error('server.listen_failed', { errorCode: err.code || 'SERVER_ERROR', host: config.listen.host, port: config.listen.port });
    process.exit(1);
  }
  logger.info('server.listen', {
    host: config.listen.host,
    port: server.address().port,
    path: config.path,
    managementOnly: true,
    setupRequired: config.setupRequired === true,
    gatewayPort: config.gateway.port,
  });

  if (uiSocket) {
    try {
      await listenUiSocket();
      logger.info('ui_socket.listen', { path: uiSocket, prefix: uiPrefix });
    } catch (err) {
      // The loopback management port and external tunnel still work even if
      // the fnOS app entry socket cannot be created.
      logger.error('ui_socket.listen_failed', { errorCode: err.code || err.message, path: uiSocket });
    }
  }

  if (config.gateway.port > 0) {
    try {
      await listenGateway(config.gateway.port);
      logger.info('gateway.listen', { host: '0.0.0.0', port: config.gateway.port, path: config.path });
    } catch (err) {
      logger.error('gateway.listen_failed', {
        errorCode: err.code || 'GATEWAY_LISTEN_FAILED',
        port: config.gateway.port,
      });
      process.exit(1);
    }
  } else {
    logger.info('gateway.not_listening', { reason: 'first_run_setup_required' });
  }

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server.shutdown', { signal });
    for (const client of wisp.wss.clients) client.close(1001, 'server shutdown');
    Promise.all([
      new Promise((resolve) => server.close(() => resolve())),
      closeGateway(),
      closeUiSocket(),
    ]).finally(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`${err.name || 'Error'}: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  createGatewayServer,
  parsePortList,
  parseSetupTargets,
  parseExternalGatewayPort,
  buildSetupToken,
  buildSetupTargets,
  SetupError,
};
