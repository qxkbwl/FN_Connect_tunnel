'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { updateConfigFile, parseHostPort } = require('../config');
const { validToken } = require('../loginBridge');
const { classifyTunError, readTunHostLog, parseCidr } = require('../tun');
const { checkGatewayLanOnHost, gatewayLanMessage } = require('../lanGuard');
const {
  hasChinese,
  tunnelStateLabel,
  connectionErrorText,
  loginErrorText,
  forwardFailureText,
} = require('../error_text');

const MAX_BODY = 8192;
const COMPONENT_LABELS = {
  controlUi: '控制界面',
  socks5: 'SOCKS5 代理',
  portForward: '端口映射',
  portForwards: '端口映射',
  forwarders: '本地转发',
  tun: '虚拟网卡',
};

function componentLabel(component) {
  const raw = String(component ?? '').trim();
  if (!raw) return '本地服务';
  return COMPONENT_LABELS[raw] || raw;
}

function localizedFailure(failure) {
  const f = failure && typeof failure === 'object' ? failure : {};
  const out = { ...f, component: componentLabel(f.component) };
  const raw = f.error;
  if (raw && !hasChinese(raw)) {
    if (out.component === '虚拟网卡') {
      out.error = classifyTunError({ message: raw }).detail;
    } else if (out.component === '控制界面') {
      out.error = connectionErrorText({ message: raw });
    } else {
      out.error = forwardFailureText(raw);
    }
  } else {
    out.error = raw || '本地服务启动失败，请检查配置后重试';
  }
  return out;
}

function localizedLoginStatus(st) {
  if (!st || typeof st !== 'object') return st;
  const out = { ...st };
  if (out.lastError && !hasChinese(out.lastError)) {
    out.lastError = loginErrorText(out.lastError);
  }
  return out;
}

function localizedTunStatus(st) {
  if (!st || typeof st !== 'object') return st;
  const out = { ...st };
  if (out.lastError && !hasChinese(out.lastError)) {
    out.lastError = classifyTunError({ message: out.lastError }).detail;
  }
  return out;
}

// Accepts ws(s):// and maps http(s):// onto ws(s)://, so a pasted web address
// works. Returns the normalized URL (no trailing slash) or null.
function normalizeEntryUrl(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > 2048 || /[\u0000-\u0020\u007f]/.test(s)) return null;
  try {
    const u = new URL(s);
    let scheme = u.protocol;
    if (scheme === 'http:') scheme = 'ws:';
    else if (scheme === 'https:') scheme = 'wss:';
    else if (scheme !== 'ws:' && scheme !== 'wss:') return null;
    if (!u.hostname) return null;
    return `${scheme}//${u.host}${u.pathname}`.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function entryOrigin(entryUrl) {
  try {
    const u = new URL(entryUrl);
    return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
  } catch {
    return '';
  }
}

// Mirrors android/lib/config.dart entryUrlFromGatewayOpen: the Docker quick
// link opens a container at https://<id>-0.<login host> externally (wss), or
// http://<login host>:<port> on a LAN login (ws). Anything else is rejected.
function entryUrlFromGatewayOpen(value, loginHost, loginPageHost = '') {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > 2048 || /[\u0000-\u0020\u007f]/.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const base = String(loginHost || '').trim().toLowerCase();
  const pageHost = String(loginPageHost || '').trim().toLowerCase();
  if (!host) return null;
  if (u.protocol === 'https:' && base && host !== base
    && host.endsWith(`.${base}`) && host.split('.')[0].endsWith('-0')) {
    return `wss://${host}`;
  }
  if (u.protocol === 'http:' && (host === base || (pageHost && host === pageHost))) {
    return `ws://${u.host}`;
  }
  return null;
}

// The login page is a normal web page: http(s) only, no whitespace.
function validLoginUrl(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > 2048 || /[\u0000-\u0020\u007f]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function loopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

// "host:port" for a listener (loopback only) or a target (any host).
function parseEndpoint(value, { loopback = false } = {}) {
  if (typeof value !== 'string') return null;
  try {
    const ep = parseHostPort(value, 'endpoint');
    if (loopback && !loopbackHost(ep.host)) return null;
    return ep;
  } catch {
    return null;
  }
}

function parseRoutes(value) {
  if (!Array.isArray(value) || value.length > 64) return null;
  const out = [];
  for (const item of value) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    try {
      const r = parseCidr(s);
      out.push(`${r.addr}/${r.prefix}`);
    } catch {
      return null;
    }
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    const onError = (err) => finish(err);
    const onAborted = () => finish(Object.assign(new Error('request aborted'), { code: 'REQUEST_ABORTED' }));
    const onEnd = () => finish(null, Buffer.concat(chunks).toString('utf8'));
    const onData = (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY) {
        // Do not destroy the request here: the handler still has to send a 413
        // on this socket. Pause reading and keep a no-op error listener so the
        // peer resetting afterwards cannot surface as an unhandled error.
        req.pause();
        finish(Object.assign(new Error('body too large'), { code: 'BODY_TOO_LARGE' }));
        return;
      }
      chunks.push(c);
    };
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('aborted', onAborted);
      req.removeListener('error', onError);
      req.on('error', () => {});
    };
    function finish(err, value) {
      if (done) return;
      done = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    }
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
    req.on('error', onError);
  });
}

function replyBodyError(req, res, err, invalidMessage = '请求内容无效') {
  if (res.destroyed || res.writableEnded || req.aborted) return;
  if (err && err.code === 'BODY_TOO_LARGE') {
    res.writeHead(413, { 'content-type': 'text/plain', connection: 'close' });
    res.end('请求内容过大');
    return;
  }
  res.writeHead(400, { 'content-type': 'text/plain' });
  res.end(invalidMessage);
}

function createControlServer({ listen, config, configPath = '', client, log, tun = null, failures = [], login = null, forwarders = null, getLastError = () => null, lanCheck = null, gatewayReadyTimeoutMs = 10000 }) {
  const pagePath = path.join(__dirname, '..', '..', 'public', 'index.html');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // Loaded configs always carry a boolean. The fallback keeps older callers
  // and tests that pass a runtime object without a normalized config usable,
  // while an explicit tun.enabled=false can never expose an initialized TUN.
  const tunEnabled = config.tun && typeof config.tun.enabled === 'boolean'
    ? config.tun.enabled
    : Boolean(tun);
  const activeTun = tunEnabled ? tun : null;

  const updateTunEntryHost = (entryUrl) => {
    if (!activeTun) return;
    try {
      activeTun.entryHost = new URL(entryUrl).hostname;
    } catch {
      activeTun.entryHost = '';
    }
  };

  const lanBlockedMessage = async (entryUrl = config.entryUrl) => {
    const routes = (config.tun && config.tun.routes) || [];
    const check = typeof lanCheck === 'function'
      ? await lanCheck({ entryUrl, routes, interfaces: os.networkInterfaces() })
      : await checkGatewayLanOnHost({ entryUrl, routes, interfaces: os.networkInterfaces() });
    return gatewayLanMessage(check);
  };

  const ensureGatewayReady = async () => {
    if (!client) return { ok: false, error: '客户端未初始化' };
    if (client.state === 'READY') return { ok: true };
    if (login && typeof login.loadSavedCookies === 'function') {
      const savedCookie = login.loadSavedCookies();
      if (savedCookie) client.setCookie(savedCookie);
    }
    try {
      if (client.state !== 'CONNECTING' && typeof client.connect === 'function') client.connect();
    } catch (err) {
      return { ok: false, error: connectionErrorText(err) };
    }
    if (client.state === 'READY') return { ok: true };
    const timeout = Math.max(0, Number(gatewayReadyTimeoutMs) || 0);
    const deadline = Date.now() + timeout;
    for (;;) {
      if (client.state === 'READY') return { ok: true };
      if (client.state === 'AUTH_REQUIRED') {
        return { ok: false, error: '隧道网关需要授权（HTTP 403），请重新登录或核对设备令牌' };
      }
      const now = Date.now();
      if (now >= deadline) break;
      await sleep(Math.min(50, deadline - now));
    }
    if (client.state === 'READY') return { ok: true };
    try { client.disconnect(); } catch {}
    return {
      ok: false,
      error: `连接隧道网关超时（当前状态：${tunnelStateLabel(client.state)}）`,
    };
  };

  // The control plane only ever answers requests addressed to loopback. Comparing
  // the Host header defeats DNS rebinding, and requiring a JSON content type on
  // POST forces a CORS preflight, which blocks cross-site form/fetch CSRF.
  const loopbackNames = (port) => ({
    hosts: new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]),
    origins: new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]),
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const bound = server.address();
    const port = bound && bound.port ? bound.port : listen.port;
    const { hosts, origins } = loopbackNames(port);

    if (!hosts.has(req.headers.host || '')) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('forbidden host');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'content-security-policy':
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:",
      });
      res.end(fs.readFileSync(pagePath));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const fwd = forwarders ? forwarders.status() : null;
      const rawLastError = getLastError();
      const lastError = rawLastError && !hasChinese(rawLastError)
        ? connectionErrorText({ message: rawLastError })
        : rawLastError;
      const allFailures = failures.concat(fwd ? fwd.failures : []).map(localizedFailure);
      res.writeHead(200, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify({
        state: client.state,
        lastError,
        streams: client.streams.size,
        stats: client.stats,
        entryUrl: config.entryUrl,
        path: config.path,
        ui: {
          tutorialSeen: Boolean(
            config.ui && typeof config.ui === 'object' && config.ui.tutorialSeen === true,
          ),
        },
        deviceToken: client.token || '',
        socks5: fwd
          ? fwd.socks5
          : (config.socks5.enabled ? `${config.socks5.host}:${config.socks5.port}` : null),
        socks5Listen: config.socks5 ? `${config.socks5.host}:${config.socks5.port}` : '',
        portForwards: fwd
          ? fwd.portForwards
          : config.portForwards.map((f) => ({
            listen: `${f.listen.host}:${f.listen.port}`,
            target: `${f.target.host}:${f.target.port}`,
          })),
        tunRoutes: (config.tun && config.tun.routes) || [],
        tunEnabled,
        tun: activeTun ? localizedTunStatus(activeTun.status) : null,
        login: login ? localizedLoginStatus(login.status()) : null,
        failures: allFailures,
      }));
      return;
    }

    // The native login helper posts here with a one-time nonce; it has no
    // Origin header, so loopback + nonce replace the origin check.
    if (req.method === 'POST' && url.pathname === '/api/login/token') {
      const remote = req.socket.remoteAddress || '';
      const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      if (!login || !loopback) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden');
        return;
      }
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'content-type': 'text/plain' });
        res.end('application/json required');
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(await readBody(req));
      } catch (err) {
        replyBodyError(req, res, err, '请求内容不是有效的 JSON');
        return;
      }
      try {
        login.acceptToken({ token: parsed && parsed.token, cookie: parsed && parsed.cookie, nonce: req.headers['x-fn-tunnel-nonce'] });
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
        res.end(JSON.stringify({ error: loginErrorText(err.message) }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Same trust model as /api/login/token: loopback + the launch nonce. The
    // helper reports the gateway URL Docker's quick link opened; the entry URL
    // is derived here from the login host, never trusted verbatim.
    if (req.method === 'POST' && url.pathname === '/api/login/entry') {
      const remote = req.socket.remoteAddress || '';
      const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      if (!login || !loopback || typeof login.checkEntryNonce !== 'function') {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden');
        return;
      }
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'content-type': 'text/plain' });
        res.end('application/json required');
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(await readBody(req));
      } catch (err) {
        replyBodyError(req, res, err, '请求内容不是有效的 JSON');
        return;
      }
      try {
        login.checkEntryNonce(req.headers['x-fn-tunnel-nonce']);
      } catch (err) {
        res.writeHead(403, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
        res.end(JSON.stringify({ error: loginErrorText(err.message) }));
        return;
      }
      const hostOf = (v) => {
        try { return new URL(v).hostname; } catch { return ''; }
      };
      const loginHost = hostOf(login.approvedOrigin);
      const loginPageHost = hostOf(login.url);
      const nextEntry = entryUrlFromGatewayOpen(parsed && parsed.gatewayUrl, loginHost, loginPageHost);
      if (!nextEntry) {
        res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
        res.end(JSON.stringify({ error: '登录回调上报的网关地址与当前登录页域名不匹配，请重新登录' }));
        return;
      }
      const nextLanMessage = await lanBlockedMessage(nextEntry);
      if (nextLanMessage) {
        const lanMessage = `${nextLanMessage}；当前设备与网关处于同一内网，不能登录飞牛账号`;
        if (typeof login.blockLan === 'function') login.blockLan(lanMessage);
        else if (typeof login.close === 'function') login.close();
        log.warn('login.gateway_lan_blocked', { entryUrl: nextEntry });
        res.writeHead(409, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
        res.end(JSON.stringify({
          error: lanMessage,
          title: '已经在内网，不能启动隧道服务',
          hint: '当前设备与网关处于同一内网，不能登录飞牛账号；已结束登录网页，请连接外网后再登录。',
          lanBlocked: true,
        }));
        return;
      }
      const nextOrigin = entryOrigin(nextEntry);
      client.setEntryUrl(nextEntry);
      config.entryUrl = nextEntry;
      updateTunEntryHost(nextEntry);
      if (typeof login.noteEntryUrl === 'function') login.noteEntryUrl(nextEntry);
      let saved = false;
      if (configPath) {
        try {
          updateConfigFile(configPath, (raw) => {
            raw.entryUrl = nextEntry;
          });
          saved = true;
        } catch (err) {
          log.warn('login.gateway_save_failed', { error: err.message });
        }
      }
      log.info('login.gateway_discovered', { entryUrl: nextEntry, saved });
      res.writeHead(200, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify({ ok: true, entryUrl: nextEntry, entryOrigin: nextOrigin, saved }));
      return;
    }

    const isPost = req.method === 'POST' && [
      '/api/connect',
      '/api/disconnect',
      '/api/settings',
      '/api/tutorial/seen',
      '/api/login/open',
      '/api/tun/start',
      '/api/tun/stop',
      '/api/tun/uninstall',
    ].includes(url.pathname);
    if (isPost) {
      const origin = req.headers.origin;
      if (origin && !origins.has(origin)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden origin');
        return;
      }
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'content-type': 'text/plain' });
        res.end('application/json required');
        return;
      }
      let body = '';
      try {
        body = await readBody(req);
      } catch (err) {
        replyBodyError(req, res, err);
        return;
      }
      if (url.pathname === '/api/tutorial/seen') {
        config.ui = {
          ...(config.ui && typeof config.ui === 'object' ? config.ui : {}),
          tutorialSeen: true,
        };
        let saved = false;
        if (configPath) {
          try {
            updateConfigFile(configPath, (raw) => {
              raw.ui = raw.ui && typeof raw.ui === 'object' ? raw.ui : {};
              raw.ui.tutorialSeen = true;
            });
            saved = true;
          } catch (err) {
            log.warn('ui.tutorial_save_failed', { error: err.message });
          }
        }
        res.writeHead(200, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
        res.end(JSON.stringify({ ok: true, ui: { tutorialSeen: true }, saved }));
        return;
      }
      if (url.pathname === '/api/settings') {
        let parsed;
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: '请求内容不是有效的 JSON' }));
          return;
        }
        const wantsEntry = parsed && parsed.entryUrl !== undefined;
        const wantsLogin = parsed && parsed.loginUrl !== undefined;
        const wantsToken = parsed && parsed.deviceToken !== undefined;
        const wantsSocks = parsed && parsed.socks5 !== undefined;
        const wantsForwards = parsed && parsed.portForwards !== undefined;
        const wantsRoutes = parsed && parsed.tunRoutes !== undefined;
        if (!wantsEntry && !wantsLogin && !wantsToken && !wantsSocks && !wantsForwards && !wantsRoutes) {
          res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: '没有可更新的设置' }));
          return;
        }
        if (wantsToken && !validToken(parsed.deviceToken)) {
          res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: '设备令牌需为 8-512 个字符，且不能包含空白字符' }));
          return;
        }
        if (wantsEntry && !normalizeEntryUrl(parsed.entryUrl)) {
          res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: '隧道入口地址（entryUrl）格式不正确，应以 ws://、wss://、http:// 或 https:// 开头' }));
          return;
        }
        const nextLogin = wantsLogin ? validLoginUrl(parsed.loginUrl) : null;
        if (wantsLogin && !nextLogin) {
          res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: '登录页地址格式不正确，应以 http:// 或 https:// 开头' }));
          return;
        }
        if (wantsLogin && !login) {
          res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: '登录桥未配置，请检查配置后重试' }));
          return;
        }
        if (wantsToken && !login) {
          res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: '登录桥未配置，请检查配置后重试' }));
          return;
        }
        let nextSocks = null;
        if (wantsSocks) {
          const ep = parsed.socks5 && parseEndpoint(parsed.socks5.listen, { loopback: true });
          if (!ep) {
            res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({ error: 'SOCKS5 监听地址必须是本机回环地址和端口（例如 127.0.0.1:1080）' }));
            return;
          }
          nextSocks = { enabled: parsed.socks5.enabled !== false, ...ep };
        }
        let nextForwards = null;
        if (wantsForwards) {
          if (!Array.isArray(parsed.portForwards) || parsed.portForwards.length > 32) {
            res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({ error: '端口映射必须为数组，最多 32 条' }));
            return;
          }
          nextForwards = [];
          for (const f of parsed.portForwards) {
            const listenEp = f && parseEndpoint(f.listen, { loopback: true });
            const targetEp = f && parseEndpoint(f.target);
            if (!listenEp || !targetEp) {
              res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
              res.end(JSON.stringify({ error: '每条端口映射都需要本机回环监听地址和目标地址（主机:端口）' }));
              return;
            }
            nextForwards.push({ listen: listenEp, target: targetEp });
          }
        }
        let nextRoutes = null;
        if (wantsRoutes) {
          nextRoutes = parseRoutes(parsed.tunRoutes);
          if (!nextRoutes) {
            res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({ error: '分流路由必须是 CIDR 网段数组，例如 192.168.1.0/24' }));
            return;
          }
        }
        if ((wantsSocks || wantsForwards) && !forwarders) {
          res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: '当前进程未管理 SOCKS5 和端口映射' }));
          return;
        }
        let nextEntry = '';
        if (wantsEntry) {
          nextEntry = normalizeEntryUrl(parsed.entryUrl);
          client.setEntryUrl(nextEntry);
          config.entryUrl = nextEntry;
          updateTunEntryHost(nextEntry);
        }
        if (wantsLogin) {
          login.url = nextLogin;
          login.approvedOrigin = new URL(nextLogin).origin;
        }
        let tokenSaved = false;
        if (wantsToken) {
          const token = parsed.deviceToken.trim();
          client.setToken(token);
          tokenSaved = login.saveToken(token);
        }
        let forwardState = null;
        let socksMoved = false;
        if (wantsSocks || wantsForwards) {
          const wasSocks = config.socks5;
          forwardState = await forwarders.apply({
            socks5: nextSocks || config.socks5,
            portForwards: nextForwards || config.portForwards,
          });
          if (nextSocks) config.socks5 = nextSocks;
          if (nextForwards) config.portForwards = nextForwards;
          // TUN dials through the SOCKS5 listener; moving or disabling it strands the adapter.
          socksMoved = Boolean(nextSocks) &&
            (wasSocks.host !== nextSocks.host || wasSocks.port !== nextSocks.port);
        }
        if (nextRoutes && config.tun) config.tun.routes = nextRoutes;
        const socksDisabled = Boolean(nextSocks) && !nextSocks.enabled;
        let tunState = null;
        if (activeTun && activeTun.status.running && (wantsRoutes || socksMoved || socksDisabled)) {
          try {
            await activeTun.stop();
            if (socksDisabled) {
              tunState = { restarted: false, error: 'SOCKS5 已停用，虚拟网卡随之停止' };
            } else {
              await activeTun.start();
              tunState = { restarted: true, ...localizedTunStatus(activeTun.status) };
            }
          } catch (err) {
            const detail = classifyTunError(err);
            tunState = { restarted: false, error: detail.detail, title: detail.title, hint: detail.hint };
          }
        }
        let saved = false;
        if (configPath) {
          try {
            updateConfigFile(configPath, (raw) => {
              if (wantsEntry) raw.entryUrl = nextEntry;
              if (wantsLogin) {
                raw.loginBridge = raw.loginBridge || {};
                raw.loginBridge.url = nextLogin;
                raw.loginBridge.approvedOrigin = new URL(nextLogin).origin;
              }
              if (nextSocks) {
                raw.socks5 = { enabled: nextSocks.enabled, listen: `${nextSocks.host}:${nextSocks.port}` };
              }
              if (nextForwards) {
                raw.portForwards = nextForwards.map((f) => ({
                  listen: `${f.listen.host}:${f.listen.port}`,
                  target: `${f.target.host}:${f.target.port}`,
                }));
              }
              if (nextRoutes) {
                raw.tun = raw.tun || {};
                raw.tun.routes = nextRoutes;
              }
            });
            saved = true;
          } catch (err) {
            log.warn('settings.save_failed', { error: err.message });
          }
        }
        res.writeHead(200, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
        res.end(JSON.stringify({
          ok: true,
          entryUrl: config.entryUrl,
          loginUrl: login ? login.url : null,
          hasToken: Boolean(client.token),
          tokenSaved,
          saved,
          socks5: forwardState ? forwardState.socks5 : null,
          portForwards: forwardState ? forwardState.portForwards : null,
          forwardFailures: forwardState ? forwardState.failures.map(localizedFailure) : [],
          tunRoutes: nextRoutes || (config.tun && config.tun.routes) || [],
          tun: tunState,
        }));
        return;
      }
      if (url.pathname === '/api/connect') {
        if (client.state === 'DISCONNECTED' || client.state === 'AUTH_REQUIRED' || client.state === 'BACKOFF') {
          const lanMessage = await lanBlockedMessage();
          if (lanMessage) {
            res.writeHead(409, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({ error: lanMessage, lanBlocked: true }));
            return;
          }
          // A login that ended with the window closed still left its cookies
          // in the DPAPI file; pick them up before the handshake.
          // Always pick up the latest saved login session: a fresh login may
          // have replaced the cookie since this client started.
          if (login) {
            const savedCookie = login.loadSavedCookies();
            if (savedCookie) client.setCookie(savedCookie);
          }
          client.connect();
        }
      } else if (url.pathname === '/api/disconnect') {
        client.disconnect();
      } else if (url.pathname === '/api/login/open') {
        if (!login) {
          res.writeHead(404, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: '登录桥未配置，请检查配置后重试' }));
          return;
        }
        let lanMessage = await lanBlockedMessage();
        if (!lanMessage && login.url) lanMessage = await lanBlockedMessage(login.url);
        if (lanMessage) {
          const fullMessage = `${lanMessage}；当前设备与网关处于同一内网，不能登录飞牛账号`;
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            error: fullMessage,
            title: '已经在内网，不能启动隧道服务',
            hint: '当前设备与网关处于同一内网，不能打开飞牛登录页；请连接外网后再登录。',
            lanBlocked: true,
          }));
          return;
        }
        try {
          login.open({ callbackUrl: `http://127.0.0.1:${port}/api/login/token` });
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: loginErrorText(err.message) }));
          return;
        }
      } else {
        if (!activeTun) {
          const error = tunEnabled
            ? '虚拟网卡尚未就绪，请确认 SOCKS5 正在监听后重启客户端'
            : '虚拟网卡已禁用，请在 config.json 中将 tun.enabled 设为 true 并重启客户端';
          res.writeHead(404, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error }));
          return;
        }
        if (url.pathname === '/api/tun/start') {
          const socksDisabled = Boolean((config.socks5 && config.socks5.enabled === false)
            || (forwarders && !forwarders.running));
          if (socksDisabled) {
            res.writeHead(409, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({
              error: '请先启用 SOCKS5 监听',
              title: 'SOCKS5 没有在监听',
              hint: '虚拟网卡依赖本机 SOCKS5 代理转发流量；请先在「代理与转发」中启用 SOCKS5 并确认端口可用。',
            }));
            return;
          }
          if (config.tun && Array.isArray(config.tun.routes) && config.tun.routes.length === 0) {
            res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({
              error: '至少填写一条分流路由',
              title: '缺少分流路由',
              hint: '请在「状态」页面填写需要走隧道的内网网段，例如 192.168.1.0/24。',
            }));
            return;
          }
          const lanMessage = await lanBlockedMessage();
          if (lanMessage) {
            res.writeHead(409, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({
              error: lanMessage,
              title: '已经在内网，不能启动隧道服务',
              hint: '当前设备与网关处于同一内网（或分流路由与本机网段重叠），无需启动隧道服务；请直接访问网关，或连接到外网后再开启。',
              lanBlocked: true,
            }));
            return;
          }
          const gateway = await ensureGatewayReady();
          if (!gateway.ok) {
            res.writeHead(502, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({
              error: gateway.error,
              title: '隧道网关连接失败',
              hint: '请确认已完成飞牛登录且网关地址正确，检查网络后再开启虚拟网卡。',
              log: '',
            }));
            return;
          }
          try {
            await activeTun.start();
          } catch (err) {
            try { client.disconnect(); } catch {}
            const detail = classifyTunError(err);
            res.writeHead(500, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({
              error: detail.detail,
              title: detail.title,
              hint: detail.hint,
              log: readTunHostLog(),
            }));
            return;
          }
        } else if (url.pathname === '/api/tun/stop') {
          let stopError = null;
          try {
            await activeTun.stop();
          } catch (err) {
            stopError = err;
          }
          try { client.disconnect(); } catch {}
          if (stopError) {
            const detail = classifyTunError(stopError);
            res.writeHead(500, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({
              error: detail.detail,
              title: detail.title,
              hint: detail.hint,
              log: readTunHostLog(),
            }));
            return;
          }
        } else {
          try {
            if (url.pathname === '/api/tun/uninstall') await activeTun.uninstall();
            else await activeTun.stop();
          } catch (err) {
            const detail = classifyTunError(err);
            res.writeHead(500, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
            res.end(JSON.stringify({
              error: detail.detail,
              title: detail.title,
              hint: detail.hint,
              log: readTunHostLog(),
            }));
            return;
          }
        }
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({
        state: client.state,
        tun: activeTun ? localizedTunStatus(activeTun.status) : null,
      }));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listen.port, listen.host, () => {
          server.removeListener('error', reject);
          log.info('control.listening', { address: `http://${listen.host}:${listen.port}/` });
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        // In-flight long requests or keep-alive sockets must not hold shutdown
        // open forever once the app is closing.
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
}

module.exports = { createControlServer, entryUrlFromGatewayOpen, readBody };
