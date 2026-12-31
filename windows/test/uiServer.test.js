'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createControlServer, entryUrlFromGatewayOpen, readBody } = require('../src/ui/server');

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };

function makeClient() {
  const calls = [];
  return {
    calls,
    connects: 0,
    disconnects: 0,
    cookies: [],
    token: '',
    cookie: '',
    state: 'DISCONNECTED',
    streams: new Map(),
    stats: { txBytes: 0, rxBytes: 0 },
    onConnect: null,
    setEntryUrl(u) { calls.push(u); return true; },
    setToken(t) { this.token = t; calls.push('token:' + t); return true; },
    setCookie(c) { this.cookie = c; this.cookies.push(c); return true; },
    connect() {
      this.connects += 1;
      calls.push('connect');
      if (this.onConnect) this.onConnect(this);
    },
    disconnect() {
      this.disconnects += 1;
      calls.push('disconnect');
      this.state = 'DISCONNECTED';
    },
  };
}

function makeForwarders() {
  let socks = null;
  let forwards = [];
  const applied = [];
  return {
    applied,
    get running() { return Boolean(socks); },
    status() { return { socks5: socks, portForwards: forwards, failures: [] }; },
    async apply({ socks5, portForwards }) {
      applied.push({ socks5, portForwards });
      socks = socks5 && socks5.enabled ? `${socks5.host}:${socks5.port}` : null;
      forwards = (portForwards || []).map((f) => ({
        listen: `${f.listen.host}:${f.listen.port}`,
        target: `${f.target.host}:${f.target.port}`,
      }));
      return this.status();
    },
  };
}

async function startServer(t, {
  withConfigFile = true,
  tun = null,
  forwarders = null,
  loginOverrides = {},
  lanCheck = async () => ({ inGatewayLan: false }),
  gatewayReadyTimeoutMs = 10000,
  getLastError = () => null,
  failures = [],
  config: configOverrides = {},
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-ui-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ entryUrl: 'ws://127.0.0.1:1', other: 'keep-me' }));
  const config = {
    entryUrl: 'ws://127.0.0.1:1',
    path: '/wisp/',
    ...configOverrides,
    socks5: { enabled: false, host: '127.0.0.1', port: 1080, ...(configOverrides.socks5 || {}) },
    portForwards: configOverrides.portForwards || [],
    tun: { routes: [], ...(configOverrides.tun || {}) },
  };
  const client = makeClient();
  const fwd = forwarders || makeForwarders();
  if (!forwarders && config.socks5.enabled) {
    await fwd.apply({ socks5: config.socks5, portForwards: config.portForwards });
  }
  const savedTokens = [];
  const login = {
    approvedOrigin: 'http://127.0.0.1:1',
    url: 'http://127.0.0.1:1/',
    savedTokens,
    savedCookies: null,
    loadSavedCookies() { return this.savedCookies; },
    saveToken(t) { savedTokens.push(t); return true; },
    status() {
      return {
        enabled: true, available: true, running: false,
        url: this.url, approvedOrigin: this.approvedOrigin,
        hasToken: Boolean(client.token), savedToken: false,
        hasCookie: false, savedCookie: false,
        lastError: null, lastResult: null, completionSeq: 0,
      };
    },
    ...loginOverrides,
  };
  const control = createControlServer({
    listen: { host: '127.0.0.1', port: 0 },
    config,
    configPath: withConfigFile ? configPath : '',
    client,
    log,
    login,
    tun,
    forwarders: fwd,
    failures,
    getLastError,
    lanCheck,
    gatewayReadyTimeoutMs,
  });
  await control.listen();
  t.after(() => control.close());
  const base = `http://127.0.0.1:${control.server.address().port}`;
  return { base, config, client, login, configPath, forwarders: fwd, control };
}

function post(base, body, headers = {}) {
  return fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function postEntry(base, body, nonce, headers = {}) {
  return fetch(`${base}/api/login/entry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-fn-tunnel-nonce': nonce, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('POST /api/settings switches the entry URL and saves config without touching the login bridge', async (t) => {
  const { base, config, client, login, configPath } = await startServer(t);
  const res = await post(base, { entryUrl: 'ws://10.0.0.5:18081/' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.entryUrl, 'ws://10.0.0.5:18081');
  assert.equal(body.loginUrl, 'http://127.0.0.1:1/', 'entry changes leave the login URL alone');
  assert.equal(body.saved, true);
  assert.deepEqual(client.calls, ['ws://10.0.0.5:18081']);
  assert.equal(config.entryUrl, 'ws://10.0.0.5:18081');
  assert.equal(login.approvedOrigin, 'http://127.0.0.1:1');
  assert.equal(login.url, 'http://127.0.0.1:1/');
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(saved.entryUrl, 'ws://10.0.0.5:18081');
  assert.equal(saved.loginBridge, undefined, 'entry changes do not rewrite the login bridge');
  assert.equal(saved.other, 'keep-me', 'unrelated config keys survive the save');
});

test('POST /api/settings converts http(s) entry URLs to ws(s)', async (t) => {
  const { base, client } = await startServer(t);
  const res = await post(base, { entryUrl: 'https://example.5ddd.com/' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.entryUrl, 'wss://example.5ddd.com');
  assert.deepEqual(client.calls, ['wss://example.5ddd.com']);
});

test('POST /api/settings rejects invalid entry URLs and keeps everything unchanged', async (t) => {
  const { base, config, client } = await startServer(t);
  for (const bad of ['ftp://10.0.0.5:18081', 'not a url', 'ws://', '', 42]) {
    const res = await post(base, { entryUrl: bad });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
    const body = await res.json();
    assert.match(body.error, /entryUrl/);
  }
  assert.equal(config.entryUrl, 'ws://127.0.0.1:1');
  assert.deepEqual(client.calls, []);
});

test('POST /api/settings requires a JSON content type', async (t) => {
  const { base } = await startServer(t);
  const res = await post(base, { entryUrl: 'ws://10.0.0.5:18081' }, { 'content-type': 'text/plain' });
  assert.equal(res.status, 415);
});

test('POST /api/settings sets the login page URL and its approved origin', async (t) => {
  const { base, login, configPath } = await startServer(t);
  const res = await post(base, { loginUrl: 'https://5ddd.com/example-fn-id' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.loginUrl, 'https://5ddd.com/example-fn-id');
  assert.equal(login.url, 'https://5ddd.com/example-fn-id');
  assert.equal(login.approvedOrigin, 'https://5ddd.com');
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(saved.loginBridge.url, 'https://5ddd.com/example-fn-id');
  assert.equal(saved.loginBridge.approvedOrigin, 'https://5ddd.com');
  assert.equal(saved.entryUrl, 'ws://127.0.0.1:1', 'entry URL untouched');
});

test('POST /api/settings rejects a non-http login URL and an empty body', async (t) => {
  const { base, login } = await startServer(t);
  const before = login.url;
  for (const bad of ['ws://5ddd.com/x', 'not a url', '', 42]) {
    const res = await post(base, { loginUrl: bad });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
  }
  const empty = await post(base, {});
  assert.equal(empty.status, 400);
  const body = await empty.json();
  assert.match(body.error, /没有可更新的设置/);
  assert.equal(login.url, before);
});

test('POST /api/settings without a config path applies the change for this run only', async (t) => {
  const { base, client } = await startServer(t, { withConfigFile: false });
  const res = await post(base, { entryUrl: 'ws://10.0.0.5:18081' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.saved, false);
  assert.deepEqual(client.calls, ['ws://10.0.0.5:18081']);
});

test('POST /api/settings applies a device token and saves it through the login bridge', async (t) => {
  const { base, client, login } = await startServer(t);
  const res = await post(base, { deviceToken: 'test-device-token-1234' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.hasToken, true);
  assert.equal(body.tokenSaved, true);
  assert.deepEqual(client.calls, ['token:test-device-token-1234']);
  assert.deepEqual(login.savedTokens, ['test-device-token-1234']);
});

test('POST /api/settings rejects a malformed device token', async (t) => {
  const { base, client } = await startServer(t);
  for (const bad of ['short', 'has space in it', '', 42]) {
    const res = await post(base, { deviceToken: bad });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(client.calls, []);
});

test('POST /api/settings applies SOCKS5 and port forwards and saves them', async (t) => {
  const { base, forwarders, configPath } = await startServer(t);
  const res = await post(base, {
    socks5: { enabled: true, listen: '127.0.0.1:1081' },
    portForwards: [{ listen: '127.0.0.1:13389', target: '192.168.1.10:3389' }],
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.socks5, '127.0.0.1:1081');
  assert.deepEqual(body.portForwards, [{ listen: '127.0.0.1:13389', target: '192.168.1.10:3389' }]);
  assert.equal(forwarders.applied.length, 1);
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(raw.socks5, { enabled: true, listen: '127.0.0.1:1081' });
  assert.deepEqual(raw.portForwards, [{ listen: '127.0.0.1:13389', target: '192.168.1.10:3389' }]);
});

test('POST /api/settings rejects non-loopback listeners and bad endpoints', async (t) => {
  const { base, forwarders } = await startServer(t);
  const badBodies = [
    { socks5: { enabled: true, listen: '0.0.0.0:1080' } },
    { socks5: { enabled: true, listen: 'nope' } },
    { portForwards: [{ listen: '0.0.0.0:1', target: '192.168.1.10:3389' }] },
    { portForwards: [{ listen: '127.0.0.1:1', target: 'bad' }] },
    { portForwards: 'x' },
    { tunRoutes: ['10.0.0.0/33'] },
    { tunRoutes: 'x' },
  ];
  for (const bad of badBodies) {
    const res = await post(base, bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  assert.equal(forwarders.applied.length, 0);
});

test('POST /api/settings saves TUN routes and restarts a running TUN', async (t) => {
  const steps = [];
  const tun = {
    status: { running: true, routes: ['10.0.0.0/8'] },
    async stop() { steps.push('stop'); this.status = { running: false, routes: [] }; },
    async start() { steps.push('start'); this.status = { running: true, routes: ['192.168.1.0/24'] }; },
  };
  const { base, config, configPath } = await startServer(t, { tun });
  const res = await post(base, { tunRoutes: ['192.168.1.0/24'] });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.tun.restarted, true);
  assert.deepEqual(steps, ['stop', 'start']);
  assert.deepEqual(config.tun.routes, ['192.168.1.0/24']);
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(raw.tun.routes, ['192.168.1.0/24']);
});

test('POST /api/settings saves TUN routes without rewriting tun.enabled or autoStart', async (t) => {
  const { base, config, configPath } = await startServer(t);
  fs.writeFileSync(configPath, JSON.stringify({
    entryUrl: 'ws://127.0.0.1:1',
    other: 'keep-me',
    tun: {
      enabled: false,
      autoStart: true,
      mode: 'direct',
      custom: 'keep-tun-field',
      routes: ['10.0.0.0/8'],
    },
  }));
  const res = await post(base, { tunRoutes: ['192.168.1.0/24'] });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.tunRoutes, ['192.168.1.0/24']);
  assert.deepEqual(config.tun.routes, ['192.168.1.0/24']);

  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(raw.tun.enabled, false, 'saving routes must not silently enable TUN');
  assert.equal(raw.tun.autoStart, true, 'saving routes must not change autoStart');
  assert.equal(raw.tun.mode, 'direct');
  assert.equal(raw.tun.custom, 'keep-tun-field');
  assert.deepEqual(raw.tun.routes, ['192.168.1.0/24']);
});

test('POST /api/settings reports a TUN restart failure without losing the route', async (t) => {
  const tun = {
    status: { running: true, routes: [] },
    async stop() { this.status = { running: false, routes: [] }; },
    async start() { throw new Error('tun.routes conflict with local networks: 192.168.1.0/24 overlaps Ethernet (192.168.1.65)'); },
  };
  const { base } = await startServer(t, { tun });
  const res = await post(base, { tunRoutes: ['192.168.1.0/24'] });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.tun.restarted, false);
  assert.match(body.tun.error, /冲突/);
  assert.match(body.tun.title, /冲突/);
});

test('entryUrlFromGatewayOpen derives wss/ws entry URLs and rejects foreign hosts', () => {
  assert.equal(entryUrlFromGatewayOpen('https://examplecontainer1234-0.example-fn-id.5ddd.com/', '5ddd.com', '5ddd.com'),
    'wss://examplecontainer1234-0.example-fn-id.5ddd.com');
  assert.equal(entryUrlFromGatewayOpen('https://examplecontainer1234-0.example-fn-id.5ddd.com/x', '5ddd.com'),
    'wss://examplecontainer1234-0.example-fn-id.5ddd.com');
  assert.equal(entryUrlFromGatewayOpen('https://examplecontainer1234-1.example-fn-id.5ddd.com/', '5ddd.com'), null);
  assert.equal(entryUrlFromGatewayOpen('https://examplecontainer1234-0.example-fn-id.5ddd.com.evil.test/', '5ddd.com'), null);
  assert.equal(entryUrlFromGatewayOpen('http://192.0.2.83:50864/', '5ddd.com', '192.0.2.83'),
    'ws://192.0.2.83:50864');
  assert.equal(entryUrlFromGatewayOpen('http://192.0.2.83/', '192.0.2.83'), 'ws://192.0.2.83');
  assert.equal(entryUrlFromGatewayOpen('http://192.0.2.84:50864/', '5ddd.com', '192.0.2.83'), null);
  assert.equal(entryUrlFromGatewayOpen('wss://examplecontainer1234-0.example-fn-id.5ddd.com/', '5ddd.com'), null);
  assert.equal(entryUrlFromGatewayOpen('https://bad host/', '5ddd.com'), null);
});

test('POST /api/login/entry derives the entry, keeps the login bridge and saves config', async (t) => {
  const noted = [];
  let expectedNonce = '';
  const { base, config, client, login, configPath } = await startServer(t, {
    loginOverrides: {
      checkEntryNonce(nonce) {
        if (nonce !== expectedNonce) throw new Error('invalid or expired nonce');
      },
      noteEntryUrl(u) { noted.push(u); },
    },
  });
  expectedNonce = 'a'.repeat(32);
  // entryOrigin of the ws://127.0.0.1:1 entry is http://127.0.0.1:1.
  const res = await postEntry(base, { gatewayUrl: 'http://127.0.0.1:18081/' }, expectedNonce);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.entryUrl, 'ws://127.0.0.1:18081');
  assert.equal(body.entryOrigin, 'http://127.0.0.1:18081');
  assert.equal(body.saved, true);
  assert.equal(body.loginFollowed, undefined);
  assert.equal(config.entryUrl, 'ws://127.0.0.1:18081');
  assert.deepEqual(client.calls, ['ws://127.0.0.1:18081']);
  assert.equal(login.approvedOrigin, 'http://127.0.0.1:1', 'login origin stays pinned');
  assert.equal(login.url, 'http://127.0.0.1:1/', 'login URL stays pinned');
  assert.deepEqual(noted, ['ws://127.0.0.1:18081']);
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(saved.entryUrl, 'ws://127.0.0.1:18081');
  assert.equal(saved.loginBridge, undefined, 'login entry update does not rewrite the login bridge');
  assert.equal(saved.other, 'keep-me');
});

test('POST /api/login/entry derives an external wss entry and keeps a pinned login URL', async (t) => {
  const noted = [];
  const { base, config, client, login, configPath } = await startServer(t, {
    loginOverrides: {
      approvedOrigin: 'https://5ddd.com',
      url: 'https://5ddd.com/myfn',
      checkEntryNonce() {},
      noteEntryUrl(u) { noted.push(u); },
    },
  });
  const res = await postEntry(base, { gatewayUrl: 'https://examplecontainer1234-0.myfn.5ddd.com/' }, 'anything');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.entryUrl, 'wss://examplecontainer1234-0.myfn.5ddd.com');
  assert.equal(body.entryOrigin, 'https://examplecontainer1234-0.myfn.5ddd.com');
  assert.equal(body.loginFollowed, undefined);
  assert.equal(config.entryUrl, 'wss://examplecontainer1234-0.myfn.5ddd.com');
  assert.deepEqual(client.calls, ['wss://examplecontainer1234-0.myfn.5ddd.com']);
  assert.equal(login.approvedOrigin, 'https://5ddd.com');
  assert.equal(login.url, 'https://5ddd.com/myfn');
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(saved.entryUrl, 'wss://examplecontainer1234-0.myfn.5ddd.com');
  assert.equal(saved.loginBridge, undefined, 'pinned login bridge is not rewritten');
  assert.deepEqual(noted, ['wss://examplecontainer1234-0.myfn.5ddd.com']);
});

test('POST /api/login/entry rejects a bad nonce, foreign gateway and non-JSON body', async (t) => {
  const { base, config, client } = await startServer(t, {
    loginOverrides: {
      approvedOrigin: 'https://5ddd.com',
      url: 'https://5ddd.com/myfn',
      checkEntryNonce(nonce) {
        if (nonce !== 'b'.repeat(32)) throw new Error('invalid or expired nonce');
      },
      noteEntryUrl() {},
    },
  });
  const badNonce = await postEntry(base, { gatewayUrl: 'https://a-0.myfn.5ddd.com/' }, 'c'.repeat(32));
  assert.equal(badNonce.status, 403);
  const foreign = await postEntry(base, { gatewayUrl: 'https://evil.example.com/' }, 'b'.repeat(32));
  assert.equal(foreign.status, 400);
  const notJson = await postEntry(base, { gatewayUrl: 'https://a-0.myfn.5ddd.com/' }, 'b'.repeat(32),
    { 'content-type': 'text/plain' });
  assert.equal(notJson.status, 415);
  assert.equal(config.entryUrl, 'ws://127.0.0.1:1');
  assert.deepEqual(client.calls, []);
});

test('POST /api/login/entry is forbidden when the login bridge has no entry nonce check', async (t) => {
  const { base, config, client } = await startServer(t);
  const res = await postEntry(base, { gatewayUrl: 'http://127.0.0.1:18081/' }, 'a'.repeat(32));
  assert.equal(res.status, 403);
  assert.equal(config.entryUrl, 'ws://127.0.0.1:1');
  assert.deepEqual(client.calls, []);
});

test('control page uses a collapsible sidebar and auto-saves without save buttons', async (t) => {
  const { base } = await startServer(t);
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();

  const nav = [...html.matchAll(/class="navItem[^"]*"[^>]*data-panel="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(nav, ['status', 'login', 'overview', 'forward', 'tutorial']);
  for (const name of nav) {
    assert.match(html, new RegExp(`id="panel-${name}"`), `missing panel ${name}`);
  }
  assert.match(html, /id="sidebar"[^>]*class="sidebar"/);
  assert.match(html, /id="menuToggle"/);
  assert.doesNotMatch(html, /class="layout"|class="topbar"/);
  assert.doesNotMatch(html, /id="(?:entrySave|socksSave|fwdSave|routesSave|loginSave|tokenSave)"/);
  assert.doesNotMatch(html, />保存</);
  assert.doesNotMatch(html, /id="(?:chipGrid|loginState|loginCookie|loginToken|loginOrigin|statusLoginHint)"/);
  const overviewStart = html.indexOf('id="panel-overview"');
  const overviewEnd = html.indexOf('</section>', overviewStart);
  assert.ok(overviewStart >= 0 && overviewEnd > overviewStart);
  const overviewHtml = html.slice(overviewStart, overviewEnd);
  assert.doesNotMatch(overviewHtml, /id="tokenInput"|设备令牌/, 'device token is removed from gateway page');
  const loginStart = html.indexOf('id="panel-login"');
  const loginEnd = html.indexOf('</section>', loginStart);
  assert.ok(loginStart >= 0 && loginEnd > loginStart);
  const loginHtml = html.slice(loginStart, loginEnd);
  assert.match(loginHtml, /id="tokenInput"/, 'device token input lives on login page');
  assert.match(loginHtml, /设备令牌/);
  assert.match(html, /打开「FN Connect 登录」→「设备令牌」/);
  assert.match(html, /首次安全设置页/);
  assert.doesNotMatch(html, /仓库内置的公开示例令牌|可保留仓库/, 'the public demo token must not be advertised');
  assert.match(html, /fn-tunnel-gateway/);
  assert.match(html, /自动保存/);
  assert.match(html, /id="tunToggle"/);
  assert.match(html, /id="tunControls"/);
  assert.match(html, /id="tunDisabledNote"/);
  assert.match(html, /tun\.enabled=false/);
  assert.match(html, /id="notice"/);
  assert.match(html, /id="panel-status">/, 'status panel is the default view');
  assert.match(html, /id="panel-tutorial" hidden/, 'tutorial starts hidden');
  assert.match(html, /api\/tutorial\/seen/, 'tutorial seen is persisted after first view');

  assert.match(html, /function scheduleField\(/);
  assert.match(html, /addEventListener\('input'/);
  assert.match(html, /function loginView\(/);
  assert.doesNotMatch(html, /data-action="connect"/);
  assert.doesNotMatch(html, /data-action="disconnect"/);

  const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'));
  assert.doesNotThrow(() => new Function(script), 'control page inline script must parse');
});

test('first launch reports tutorial unseen and POST /api/tutorial/seen persists it', async (t) => {
  const { base, configPath } = await startServer(t);
  let body = await (await fetch(`${base}/api/status`)).json();
  assert.equal(body.ui.tutorialSeen, false);

  const res = await postJson(base, '/api/tutorial/seen');
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.ok, true);
  assert.equal(result.ui.tutorialSeen, true);
  assert.equal(result.saved, true);
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(saved.ui.tutorialSeen, true);
  assert.equal(saved.other, 'keep-me');

  body = await (await fetch(`${base}/api/status`)).json();
  assert.equal(body.ui.tutorialSeen, true);
});

test('GET /api/status localizes raw client, component, login and TUN errors', async (t) => {
  const tun = {
    status: {
      running: false,
      pid: null,
      name: 'FNTunnel',
      routes: [],
      lastError: 'hev exited before the TUN interface appeared',
    },
    async start() {},
    async stop() {},
  };
  const { base } = await startServer(t, {
    tun,
    getLastError: () => 'connect ECONNREFUSED 10.0.0.5:18081',
    failures: [{ component: 'socks5', error: 'listen EADDRINUSE 127.0.0.1:1080' }],
    loginOverrides: {
      status() {
        return {
          enabled: true,
          available: true,
          running: false,
          hasCookie: false,
          lastError: 'spawn ENOENT',
        };
      },
    },
  });
  const body = await (await fetch(`${base}/api/status`)).json();
  assert.match(body.lastError, /连接被拒绝/);
  assert.match(body.failures[0].component, /SOCKS5/);
  assert.match(body.failures[0].error, /占用|启动失败/);
  assert.match(body.login.lastError, /找不到登录辅助程序/);
  assert.match(body.tun.lastError, /虚拟网卡未能创建/);
});

test('GET /api/status exposes the configured SOCKS5 listen even when disabled', async (t) => {
  const { base } = await startServer(t);
  const res = await fetch(`${base}/api/status`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.socks5, null);
  assert.equal(body.socks5Listen, '127.0.0.1:1080');
});

test('explicit tun.enabled=false hides runtime status and rejects TUN actions', async (t) => {
  const steps = [];
  const tun = {
    status: { running: false, pid: null, name: 'FNTunnel', routes: [], lastError: null },
    async start() { steps.push('start'); this.status.running = true; },
    async stop() { steps.push('stop'); this.status.running = false; },
  };
  const { base } = await startServer(t, {
    tun,
    config: { tun: { enabled: false, autoStart: true, routes: ['10.0.0.0/8'] } },
  });
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.tunEnabled, false);
  assert.equal(status.tun, null, 'a disabled TUN must never be exposed as startable');
  assert.equal(status.state, 'DISCONNECTED');

  for (const apiPath of ['/api/tun/start', '/api/tun/stop', '/api/tun/uninstall']) {
    const res = await postJson(base, apiPath);
    assert.equal(res.status, 404, apiPath);
    const body = await res.json();
    assert.match(body.error, /虚拟网卡已禁用/);
  }
  assert.deepEqual(steps, []);

  const enabledOnly = await startServer(t, {
    config: { tun: { enabled: true, routes: ['10.0.0.0/8'] } },
  });
  const enabledStatus = await (await fetch(`${enabledOnly.base}/api/status`)).json();
  assert.equal(enabledStatus.tunEnabled, true);
  assert.equal(enabledStatus.tun, null,
    'enabled but not initialized (for example SOCKS5 unavailable) stays null');
  const notReady = await postJson(enabledOnly.base, '/api/tun/start');
  assert.equal(notReady.status, 404);
  assert.match((await notReady.json()).error, /尚未就绪/);
  assert.equal(enabledOnly.client.connects, 0);
});

function postJson(base, apiPath, body = {}) {
  return fetch(`${base}${apiPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('POST /api/connect returns 409 without connecting when already on the gateway LAN', async (t) => {
  let seen = null;
  const { base, client } = await startServer(t, {
    lanCheck: async (args) => {
      seen = args;
      return {
        inGatewayLan: true,
        detail: '网关入口 gw.example.test 与当前局域网 192.0.2.65/24 在同一网段',
      };
    },
  });
  const res = await postJson(base, '/api/connect');
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.match(body.error, /已经在内网，不能启动隧道服务/);
  assert.equal(body.lanBlocked, true);
  assert.equal(client.connects, 0);
  assert.deepEqual(client.calls, []);
  assert.equal(seen.entryUrl, 'ws://127.0.0.1:1');
  assert.deepEqual(seen.routes, []);
  assert.equal(typeof seen.interfaces, 'object');
});

test('POST /api/login/open returns 409 without opening the login window when already on the gateway LAN', async (t) => {
  let opened = false;
  const { base } = await startServer(t, {
    lanCheck: async () => ({
      inGatewayLan: true,
      detail: '网关入口 ws://127.0.0.1:1 与当前局域网 192.0.2.65/24 在同一网段',
    }),
    loginOverrides: {
      open() { opened = true; return { running: true, pid: 1 }; },
    },
  });
  const res = await postJson(base, '/api/login/open');
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.match(body.error, /已经在内网，不能启动隧道服务/);
  assert.equal(body.lanBlocked, true);
  assert.equal(opened, false);
});

test('POST /api/connect loads the saved cookie and connects when allowed', async (t) => {
  const { base, client, login } = await startServer(t);
  login.savedCookies = 'sid=saved';
  const res = await postJson(base, '/api/connect');
  assert.equal(res.status, 200);
  assert.equal(client.cookie, 'sid=saved');
  assert.deepEqual(client.cookies, ['sid=saved']);
  assert.equal(client.connects, 1);
  const body = await res.json();
  assert.equal(body.state, 'DISCONNECTED');
});

test('POST /api/tun/start returns 409 and starts nothing when already on the gateway LAN', async (t) => {
  const steps = [];
  const tun = {
    status: { running: false, pid: null, name: 'FNTunnel', routes: [], lastError: null },
    async start() { steps.push('tun.start'); this.status.running = true; },
    async stop() { steps.push('tun.stop'); this.status.running = false; },
  };
  const { base, client } = await startServer(t, {
    tun,
    config: {
      socks5: { enabled: true, host: '127.0.0.1', port: 1080 },
      tun: { routes: ['192.0.2.0/24'] },
    },
    lanCheck: async () => ({
      inGatewayLan: true,
      detail: '当前局域网 192.0.2.65/24 与分流路由 192.0.2.0/24 重叠',
    }),
  });
  const res = await postJson(base, '/api/tun/start');
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.match(body.error, /已经在内网，不能启动隧道服务/);
  assert.equal(body.title, '已经在内网，不能启动隧道服务');
  assert.equal(body.lanBlocked, true);
  assert.ok(body.hint.length > 0);
  assert.deepEqual(steps, []);
  assert.equal(client.connects, 0);
  assert.equal(tun.status.running, false);
});

test('POST /api/tun/start connects to the gateway until READY before starting the TUN', async (t) => {
  const steps = [];
  let client = null;
  const tun = {
    status: { running: false, pid: null, name: 'FNTunnel', routes: ['10.66.0.0/24'], lastError: null },
    async start() {
      steps.push(`tun.start:${client.state}`);
      this.status.running = true;
    },
    async stop() {
      steps.push('tun.stop');
      this.status.running = false;
    },
  };
  const started = await startServer(t, {
    tun,
    config: {
      socks5: { enabled: true, host: '127.0.0.1', port: 1080 },
      tun: { routes: ['10.66.0.0/24'] },
    },
  });
  ({ client } = started);
  const { base, login } = started;
  login.savedCookies = 'sid=fresh';
  client.onConnect = (c) => {
    steps.push('connect');
    c.state = 'READY';
  };
  const res = await postJson(base, '/api/tun/start');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.state, 'READY');
  assert.equal(tun.status.running, true);
  assert.deepEqual(steps, ['connect', 'tun.start:READY']);
  assert.equal(client.connects, 1);
  assert.deepEqual(client.cookies, ['sid=fresh']);
  assert.equal(client.disconnects, 0);
});

test('POST /api/tun/start returns 502 and does not start tun when the gateway needs auth', async (t) => {
  const steps = [];
  const tun = {
    status: { running: false, pid: null, name: 'FNTunnel', routes: [], lastError: null },
    async start() { steps.push('tun.start'); this.status.running = true; },
    async stop() { steps.push('tun.stop'); },
  };
  const { base, client } = await startServer(t, {
    tun,
    config: {
      socks5: { enabled: true, host: '127.0.0.1', port: 1080 },
      tun: { routes: ['10.66.0.0/24'] },
    },
  });
  client.onConnect = (c) => {
    steps.push('connect');
    c.state = 'AUTH_REQUIRED';
  };
  const res = await postJson(base, '/api/tun/start');
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.match(body.error, /授权|403/);
  assert.match(body.title, /隧道网关连接失败/);
  assert.ok(body.hint.length > 0);
  assert.deepEqual(steps, ['connect']);
  assert.equal(tun.status.running, false);
  assert.equal(client.connects, 1);
});

test('POST /api/tun/start disconnects and returns 502 when the gateway never becomes READY', async (t) => {
  const steps = [];
  const tun = {
    status: { running: false, pid: null, name: 'FNTunnel', routes: [], lastError: null },
    async start() { steps.push('tun.start'); this.status.running = true; },
    async stop() { steps.push('tun.stop'); },
  };
  const { base, client } = await startServer(t, {
    tun,
    gatewayReadyTimeoutMs: 20,
    config: {
      socks5: { enabled: true, host: '127.0.0.1', port: 1080 },
      tun: { routes: ['10.66.0.0/24'] },
    },
  });
  client.onConnect = (c) => { c.state = 'CONNECTING'; };
  const res = await postJson(base, '/api/tun/start');
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.match(body.error, /超时/);
  assert.match(body.title, /隧道网关连接失败/);
  assert.ok(body.hint.length > 0);
  assert.deepEqual(steps, []);
  assert.equal(tun.status.running, false);
  assert.equal(client.connects, 1);
  assert.equal(client.disconnects, 1);
});

test('POST /api/tun/start disconnects the gateway when tun.start fails with a classified 500', async (t) => {
  const tun = {
    status: { running: false, pid: null, name: 'FNTunnel', routes: [], lastError: null },
    async start() {
      throw new Error('tun.routes conflict with local networks: 192.168.1.0/24 overlaps LAN');
    },
    async stop() {},
  };
  const { base, client } = await startServer(t, {
    tun,
    config: {
      socks5: { enabled: true, host: '127.0.0.1', port: 1080 },
      tun: { routes: ['192.168.1.0/24'] },
    },
  });
  client.state = 'READY';
  const res = await postJson(base, '/api/tun/start');
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.match(body.title, /路由与本机网段冲突/);
  assert.match(body.error, /与本机局域网网段冲突/);
  assert.ok(body.hint.length > 0);
  assert.equal(typeof body.log, 'string');
  assert.equal(client.disconnects, 1);
  assert.equal(tun.status.running, false);
});

test('POST /api/tun/stop stops tun and disconnects even when stopping fails', async (t) => {
  const steps = [];
  let fail = false;
  const tun = {
    status: { running: true, pid: 7, name: 'FNTunnel', routes: ['10.66.0.0/24'], lastError: null },
    async start() {},
    async stop() {
      steps.push('tun.stop');
      if (fail) throw new Error('netsh failed: Access is denied.');
      this.status.running = false;
    },
  };
  const { base, client } = await startServer(t, { tun });

  const ok = await postJson(base, '/api/tun/stop');
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.state, 'DISCONNECTED');
  assert.equal(okBody.tun.running, false);
  assert.deepEqual(steps, ['tun.stop']);
  assert.equal(client.disconnects, 1);

  fail = true;
  steps.length = 0;
  const bad = await postJson(base, '/api/tun/stop');
  assert.equal(bad.status, 500);
  const badBody = await bad.json();
  assert.match(badBody.title, /添加路由失败/);
  assert.match(badBody.error, /系统返回失败/);
  assert.ok(badBody.hint.length > 0);
  assert.equal(typeof badBody.log, 'string');
  assert.deepEqual(steps, ['tun.stop']);
  assert.equal(client.disconnects, 2);
});

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

test('an oversized request body gets a 413 response instead of a dropped socket', async (t) => {
  const { base } = await startServer(t, {
    loginOverrides: { checkEntryNonce() {} },
  });
  const big = JSON.stringify({ padding: 'x'.repeat(9000) });
  for (const [url, init] of [
    [`${base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: big }],
    [`${base}/api/login/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: big }],
    [`${base}/api/login/entry`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fn-tunnel-nonce': 'n' }, body: big }],
  ]) {
    const res = await fetch(url, init);
    assert.equal(res.status, 413, url);
    assert.equal(await res.text(), '请求内容过大');
  }
});

test('readBody rejects aborted and oversized requests, cleans up listeners and does not destroy the socket', async () => {
  const makeReq = () => {
    const req = new EventEmitter();
    req.pause = () => { req.paused = true; };
    req.destroy = () => { req.destroyed = true; };
    return req;
  };

  const aborted = makeReq();
  const abortedBody = readBody(aborted);
  assert.equal(aborted.listenerCount('data'), 1);
  assert.equal(aborted.listenerCount('end'), 1);
  assert.equal(aborted.listenerCount('aborted'), 1);
  aborted.emit('aborted');
  await assert.rejects(abortedBody, /request aborted/);
  assert.equal(aborted.listenerCount('data'), 0);
  assert.equal(aborted.listenerCount('end'), 0);
  assert.equal(aborted.listenerCount('aborted'), 0);
  assert.equal(aborted.destroyed, undefined, 'readBody must not destroy the request/socket');
  assert.doesNotThrow(() => aborted.emit('error', new Error('late reset')));

  const oversized = makeReq();
  const oversizedBody = readBody(oversized);
  oversized.emit('data', Buffer.alloc(8193));
  await assert.rejects(oversizedBody, /body too large/);
  assert.equal(oversized.paused, true, 'reading stops without destroying the request');
  assert.equal(oversized.destroyed, undefined);
  assert.equal(oversized.listenerCount('data'), 0);
  assert.equal(oversized.listenerCount('end'), 0);
  assert.equal(oversized.listenerCount('aborted'), 0);
  assert.doesNotThrow(() => oversized.emit('error', new Error('late reset')));

  const ok = makeReq();
  const okBody = readBody(ok);
  ok.emit('data', Buffer.from('{"a":'));
  ok.emit('data', Buffer.from('1}'));
  ok.emit('end');
  assert.equal(await okBody, '{"a":1}');
  assert.equal(ok.listenerCount('data'), 0);
  assert.equal(ok.listenerCount('end'), 0);
  assert.equal(ok.listenerCount('aborted'), 0);
});

test('control server close resolves promptly while a request body is still in flight', async (t) => {
  const { control } = await startServer(t);
  const port = control.server.address().port;
  const sock = net.connect(port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
  });
  const sockClosed = new Promise((resolve) => sock.once('close', resolve));
  sock.on('error', () => {});
  sock.write(
    `POST /api/settings HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`
    + 'Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{"entryUrl":',
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  await withTimeout(control.close(), 500, 'control close with an in-flight request');
  assert.equal(control.server.listening, false);
  await withTimeout(sockClosed, 500, 'in-flight client socket closed');
  sock.destroy();
});

test('control page refresh polling does not overlap a slow status request', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'));

  const makeElement = () => ({
    textContent: '', className: '', value: '', checked: false, disabled: false,
    hidden: false, title: '', style: {}, dataset: {},
    classList: { contains: () => false, toggle() {}, add() {}, remove() {} },
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
    append() {}, appendChild() {}, replaceChildren() {}, remove() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    focus() {}, showModal() {}, close() {},
  });
  const elements = new Map();
  const document = {
    activeElement: null,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    },
    querySelectorAll() { return []; },
    createElement() { return makeElement(); },
  };
  const status = {
    state: 'DISCONNECTED',
    lastError: null,
    streams: 0,
    stats: { txBytes: 0, rxBytes: 0 },
    entryUrl: 'ws://127.0.0.1:1',
    path: '/wisp/',
    deviceToken: '',
    socks5: null,
    socks5Listen: '127.0.0.1:1080',
    portForwards: [],
    tunRoutes: [],
    tun: null,
    failures: [],
    login: {
      enabled: true, available: true, running: false,
      approvedOrigin: 'https://fn.example.com', url: 'https://fn.example.com/',
      hasToken: false, savedToken: false, hasCookie: false, savedCookie: false,
      lastError: null, lastResult: null, lastEntryUrl: null, completionSeq: 0,
    },
  };
  const requests = [];
  const fetchStub = (url) => new Promise((resolve) => {
    requests.push({
      url,
      respond: () => resolve({ ok: true, json: async () => status }),
    });
  });
  let intervalCb = null;
  const setIntervalStub = (cb) => { intervalCb = cb; return 1; };

  const api = new Function('document', 'window', 'fetch', 'setInterval', `${script}\nreturn { refresh };`)(
    document,
    { confirm: () => false },
    fetchStub,
    setIntervalStub,
  );

  assert.equal(requests.length, 1, 'initial refresh starts one status request');
  assert.equal(requests[0].url, '/api/status');
  assert.equal(typeof intervalCb, 'function');

  intervalCb();
  intervalCb();
  api.refresh();
  api.refresh();
  assert.equal(requests.length, 1, 'poll ticks and manual refreshes do not start an overlapping request');

  requests[0].respond();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 2, 'queued refreshes coalesce into one follow-up request');
  assert.equal(requests[1].url, '/api/status');

  requests[1].respond();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 2, 'no additional refresh runs once the queue is drained');
});

test('control page opens the tutorial on first launch and stays on status afterwards', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'));

  async function runPage(tutorialSeen) {
    const makeClassList = () => {
      const set = new Set();
      return {
        contains: (name) => set.has(name),
        toggle: (name, force) => {
          if (force === undefined) {
            if (set.has(name)) set.delete(name); else set.add(name);
          } else if (force) set.add(name); else set.delete(name);
        },
        add: (name) => set.add(name),
        remove: (name) => set.delete(name),
      };
    };
    const makeElement = () => ({
      textContent: '', className: '', value: '', checked: false, disabled: false,
      hidden: false, title: '', style: {}, dataset: {},
      classList: makeClassList(),
      addEventListener() {}, removeEventListener() {},
      setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
      append() {}, appendChild() {}, replaceChildren() {}, remove() {},
      querySelector() { return null; }, querySelectorAll() { return []; },
      focus() {}, showModal() {}, close() {},
    });
    const elements = new Map();
    const navs = ['status', 'login', 'overview', 'forward', 'tutorial'].map((panel) => {
      const el = makeElement();
      el.dataset.panel = panel;
      return el;
    });
    const panels = ['status', 'login', 'overview', 'forward', 'tutorial'].map((panel) => {
      const el = makeElement();
      el.id = 'panel-' + panel;
      el.hidden = panel !== 'status';
      return el;
    });
    const document = {
      activeElement: null,
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeElement());
        return elements.get(id);
      },
      querySelectorAll(sel) {
        if (sel === '.navItem') return navs;
        if (sel === '.panel') return panels;
        return [];
      },
      createElement() { return makeElement(); },
    };
    const status = {
      state: 'DISCONNECTED',
      lastError: null,
      streams: 0,
      stats: { txBytes: 0, rxBytes: 0 },
      entryUrl: 'ws://127.0.0.1:1',
      path: '/wisp/',
      deviceToken: '',
      ui: { tutorialSeen },
      socks5: null,
      socks5Listen: '127.0.0.1:1080',
      portForwards: [],
      tunRoutes: [],
      tun: null,
      failures: [],
      login: {
        enabled: true, available: true, running: false,
        approvedOrigin: 'https://fn.example.com', url: 'https://fn.example.com/',
        hasToken: false, savedToken: false, hasCookie: false, savedCookie: false,
        lastError: null, lastResult: null, lastEntryUrl: null, completionSeq: 0,
      },
    };
    const requests = [];
    const fetchStub = (url, init = {}) => {
      const entry = { url, method: init.method || 'GET', body: init.body || null };
      requests.push(entry);
      return new Promise((resolve, reject) => {
        entry.resolve = () => resolve({
          ok: true,
          status: 200,
          json: async () => status,
        });
        entry.reject = reject;
      });
    };
    new Function('document', 'window', 'fetch', 'setInterval', script)(
      document,
      { confirm: () => false },
      fetchStub,
      () => 1,
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/status');
    requests[0].resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    return {
      requests,
      panelHidden: Object.fromEntries(panels.map((p) => [p.id, p.hidden])),
    };
  }

  const first = await runPage(false);
  assert.equal(first.panelHidden['panel-tutorial'], false, 'first launch opens tutorial');
  assert.equal(first.panelHidden['panel-status'], true, 'status is hidden on first launch until tutorial is marked');
  assert.equal(first.requests.length, 2, 'first launch records tutorial as seen');
  assert.equal(first.requests[1].url, '/api/tutorial/seen');
  assert.equal(first.requests[1].method, 'POST');

  const returning = await runPage(true);
  assert.equal(returning.panelHidden['panel-status'], false, 'returning users stay on status');
  assert.equal(returning.panelHidden['panel-tutorial'], true);
  assert.equal(returning.requests.length, 1, 'returning users do not post tutorial seen again');
});

test('POST /api/login/entry closes the login and rejects an entry on the current LAN', async (t) => {
  let closed = 0;
  let blocked = '';
  const noted = [];
  const { base, config, client, configPath } = await startServer(t, {
    lanCheck: async ({ entryUrl }) => ({
      inGatewayLan: entryUrl === 'ws://192.0.2.83:18081',
      detail: entryUrl === 'ws://192.0.2.83:18081'
        ? '网关入口 192.0.2.83 与当前局域网 192.0.2.65/24 在同一网段'
        : '',
    }),
    loginOverrides: {
      approvedOrigin: 'http://192.0.2.83:18081',
      url: 'http://192.0.2.83:18081/',
      checkEntryNonce() {},
      noteEntryUrl(u) { noted.push(u); },
      blockLan(message) {
        blocked = message;
        closed += 1;
        return message;
      },
    },
  });
  const before = fs.readFileSync(configPath, 'utf8');
  const res = await postEntry(base, { gatewayUrl: 'http://192.0.2.83:18081/' }, 'a'.repeat(32));
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.lanBlocked, true);
  assert.match(body.error, /已经在内网，不能启动隧道服务/);
  assert.match(body.error, /不能登录飞牛账号/);
  assert.equal(closed, 1);
  assert.match(blocked, /不能登录飞牛账号/);
  assert.equal(config.entryUrl, 'ws://127.0.0.1:1');
  assert.deepEqual(client.calls, []);
  assert.deepEqual(noted, []);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
});

test('control page has realtime rate fields in both status cards and LAN block handling', async (t) => {
  const { base } = await startServer(t);
  const html = await (await fetch(base + '/')).text();
  for (const label of ['tx', 'rx']) {
    const matches = html.match(new RegExp('<span data-rate="' + label + '">', 'g')) || [];
    assert.equal(matches.length, 2, 'status and overview both render ' + label + ' rate');
  }
  assert.match(html, /fmtRate/);
  assert.match(html, /立即|lanBlocked/);
});

test('control page hides a disabled TUN and shows a gateway-pending state after autoStart', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'));

  async function run(statusPatch) {
    const makeElement = () => ({
      textContent: '', className: '', value: '', checked: false, disabled: false, hidden: false,
      title: '', style: {}, dataset: {}, attributes: new Map(),
      classList: { contains: () => false, toggle() {}, add() {}, remove() {} },
      addEventListener() {}, removeEventListener() {},
      setAttribute(key, value) { this.attributes.set(key, String(value)); },
      getAttribute(key) { return this.attributes.has(key) ? this.attributes.get(key) : null; },
      removeAttribute(key) { this.attributes.delete(key); },
      append() {}, appendChild() {}, replaceChildren() {}, remove() {},
      querySelector() { return null; }, querySelectorAll() { return []; },
      focus() {}, showModal() {}, close() {},
    });
    const elements = new Map();
    const document = {
      activeElement: null,
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeElement());
        return elements.get(id);
      },
      querySelectorAll() { return []; },
      createElement() { return makeElement(); },
    };
    const status = {
      state: 'DISCONNECTED',
      lastError: null,
      streams: 0,
      stats: { txBytes: 0, rxBytes: 0 },
      entryUrl: 'ws://127.0.0.1:1',
      path: '/wisp/',
      deviceToken: '',
      socks5: null,
      socks5Listen: '127.0.0.1:1080',
      portForwards: [],
      tunRoutes: [],
      tunEnabled: true,
      tun: null,
      failures: [],
      login: null,
      ...statusPatch,
    };
    const requests = [];
    const fetchStub = (url) => {
      requests.push(url);
      return Promise.resolve({ ok: true, json: async () => status });
    };
    new Function('document', 'window', 'fetch', 'setInterval', script)(
      document,
      { confirm: () => false },
      fetchStub,
      () => 1,
    );
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
    return { elements, requests };
  }

  const disabled = await run({ tunEnabled: false, tun: null });
  assert.equal(disabled.elements.get('tunControls').hidden, true, 'no startable TUN controls when disabled');
  assert.equal(disabled.elements.get('tunToggle').disabled, true);
  assert.equal(disabled.elements.get('tunUninstall').hidden, true);
  assert.match(disabled.elements.get('tunToggle').className, /disabled/);
  assert.equal(disabled.elements.get('tunToggleState').textContent, '已禁用');
  assert.match(disabled.elements.get('tunDisabledNote').textContent, /tun\.enabled=false/);
  assert.equal(disabled.elements.get('tunDisabledNote').hidden, false);
  assert.equal(disabled.elements.get('tunToggle').getAttribute('aria-pressed'), 'false');
  assert.deepEqual(disabled.requests, ['/api/status']);

  const notReady = await run({ tunEnabled: true, tun: null });
  assert.equal(notReady.elements.get('tunControls').hidden, false);
  assert.equal(notReady.elements.get('tunToggle').disabled, true);
  assert.equal(notReady.elements.get('tunToggleState').textContent, '未就绪');
  assert.match(notReady.elements.get('tunToggleHint').textContent, /SOCKS5/);

  const runningTun = { running: true, pid: 42, name: 'FNTunnel', routes: ['198.18.0.0/24'], lastError: null };
  const pending = await run({ state: 'DISCONNECTED', tunEnabled: true, tun: runningTun });
  assert.equal(pending.elements.get('tunToggleState').textContent, '待连接');
  assert.match(pending.elements.get('tunToggleHint').textContent, /网关未连接/);
  assert.match(pending.elements.get('tunToggle').className, /pending/);
  assert.equal(pending.elements.get('tunToggle').getAttribute('aria-pressed'), 'false');
  assert.equal(pending.elements.get('tunToggle').disabled, false);
  assert.match(pending.elements.get('tunState').textContent, /网关未连接/);

  const connected = await run({ state: 'READY', tunEnabled: true, tun: runningTun });
  assert.equal(connected.elements.get('tunToggleState').textContent, '开');
  assert.match(connected.elements.get('tunToggle').className, /on/);
  assert.equal(connected.elements.get('tunToggle').getAttribute('aria-pressed'), 'true');

  const gatewayOnly = await run({
    state: 'READY',
    tunEnabled: true,
    tun: { running: false, pid: null, name: 'FNTunnel', routes: [], lastError: null },
  });
  assert.equal(gatewayOnly.elements.get('tunToggleState').textContent, '关');
  assert.match(gatewayOnly.elements.get('tunToggleHint').textContent, /网关已连接/);
  assert.equal(gatewayOnly.elements.get('tunToggle').getAttribute('aria-pressed'), 'false');
});
