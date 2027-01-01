'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { createGatewayServer } = require('../src/server');
const protocol = require('../src/protocol');

const DEMO_TOKEN = 'fn-tunnel-demo-token';
const PRIVATE_TOKEN = 'my-private-gateway-key-2026-001';

function makeConfig(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunnel-setup-'));
  const configPath = path.join(dir, 'config.json');
  const raw = {
    listen: '127.0.0.1:18081',
    gateway: { port: 0 },
    path: '/wisp/',
    authorization: { required: true, deny_by_default: true, devices: [] },
    policy: {
      allowed_targets: [],
      allow_unsafe_targets: false,
      allowed_origins: [],
      require_origin: false,
      dial_timeout_sec: 10,
      limits: { metrics_interval_sec: 0, heartbeat_interval_sec: 0 },
    },
    logging: { level: 'error' },
    ...overrides,
  };
  fs.writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`);
  return { dir, configPath, raw };
}

function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, host, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startServer(configPath, options = {}) {
  const config = loadConfig(configPath);
  const {
    server,
    gatewayServer,
    listenGateway,
    closeGateway,
    listenUiSocket,
    closeUiSocket,
    acl,
  } = createGatewayServer({
    config,
    logger: createLogger({ level: 'error', version: 'test' }),
    configPath,
    uiSocket: options.uiSocket || '',
    uiPrefix: options.uiPrefix,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    gatewayServer,
    listenGateway,
    listenUiSocket,
    closeUiSocket,
    acl,
    async close() {
      await closeUiSocket();
      await new Promise((resolve) => server.close(resolve));
      await closeGateway();
      fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
    },
  };
}

function uiRequest(socketPath, method, requestPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function postSetup(port, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function wsAttempt(port, token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/wisp/`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch {}
      resolve({ outcome: 'timeout' });
    }, 4000);
    ws.once('message', (data) => {
      clearTimeout(timer);
      const message = protocol.decodeMessage(Buffer.from(data));
      ws.close();
      resolve({ outcome: 'ready', message });
    });
    ws.once('unexpected-response', (req, res) => {
      clearTimeout(timer);
      res.resume();
      resolve({ outcome: 'http', status: res.statusCode });
    });
    ws.once('error', (err) => {
      if (/Unexpected server response|403|404/.test(err.message)) return;
      clearTimeout(timer);
      resolve({ outcome: 'error', message: err.message });
    });
  });
}

test('first-run setup page is served on the local management listener when unconfigured', async () => {
  const { configPath } = makeConfig();
  const srv = await startServer(configPath);
  try {
    const page = await fetch(`http://127.0.0.1:${srv.port}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    assert.match(page.headers.get('content-security-policy') || '', /script-src 'self'/);
    const html = await page.text();
    assert.match(html, /首次安全设置/);
    assert.match(html, /至少 16 位/);
    assert.match(html, /随机生成/);
    assert.match(html, /默认不允许访问任何内网目标/);
    assert.equal(html.includes('127.0.0.1:18081'), false, 'top access hint was removed');
    assert.match(html, /对外网关端口/);
    assert.match(html, /id="gateway-port"/);
    assert.match(html, /id="tcp-mode"/);
    assert.match(html, /id="udp-mode"/);
    assert.match(html, /<option value="all" selected>全部端口（all）<\/option>/);
    assert.match(html, /<option value="custom">自定义端口…<\/option>/);
    assert.match(html, /id="tcp-custom" hidden/);
    assert.match(html, /id="udp-custom" hidden/);
    assert.match(html, /只有选择「自定义端口」时才显示输入框/);
    assert.match(html, /不能是 <code>18081<\/code>|不能是 __LISTEN_PORT__|不能是 18081/);
    assert.match(html, /卸载并重新安装应用/);
    assert.match(html, /<script src="setup\.js"/);
    assert.equal(html.includes('__LISTEN_PORT__'), false, 'management port placeholder must be rendered');
    assert.equal(html.includes('__MANAGEMENT_ADDR__'), false, 'management address placeholder must be rendered');

    const status = await fetch(`http://127.0.0.1:${srv.port}/readyz`);
    assert.equal(status.status, 503);
    assert.deepEqual(await status.json(), { status: 'setup_required' });
    const health = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
    assert.deepEqual(await health.json(), { status: 'ok' });
    const js = await fetch(`http://127.0.0.1:${srv.port}/setup.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') || '', /javascript/);
    const jsText = await js.text();
    assert.match(jsText, /fetch\('api\/setup'/);
    assert.match(jsText, /modeSelect\.value === 'all'\) return 'all'/);
    assert.match(jsText, /syncPortMode\(tcpMode, tcpCustom\)/);
    const notPost = await fetch(`http://127.0.0.1:${srv.port}/api/setup`);
    assert.equal(notPost.status, 405);
    assert.equal(srv.gatewayServer.listening, false, 'no external gateway listener may exist before setup');
    // Even a valid token cannot open the tunnel through the loopback management port.
    const onManagement = await wsAttempt(srv.port, PRIVATE_TOKEN);
    assert.equal(onManagement.outcome, 'http');
    assert.equal(onManagement.status, 404);
  } finally {
    await srv.close();
  }
});

test('unified gateway socket serves the setup UI under /app/fn-tunnel-gateway and completes setup', async () => {
  const { configPath, dir } = makeConfig();
  const gatewayPort = await getFreePort();
  const uiSocket = process.platform === 'win32'
    ? `\\\\.\\pipe\\fn-ui-test-${process.pid}-${Date.now()}`
    : path.join(dir, 'app.sock');
  const srv = await startServer(configPath, { uiSocket, uiPrefix: '/app/fn-tunnel-gateway' });
  try {
    await srv.listenUiSocket();
    // The entry URL has a trailing slash; a request without it redirects there
    // so relative asset/API URLs resolve under /app/fn-tunnel-gateway/.
    const redirect = await uiRequest(uiSocket, 'GET', '/app/fn-tunnel-gateway');
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.location, '/app/fn-tunnel-gateway/');

    const page = await uiRequest(uiSocket, 'GET', '/app/fn-tunnel-gateway/');
    assert.equal(page.status, 200);
    assert.match(page.body, /首次安全设置/);
    assert.match(page.body, /<script src="setup\.js"/);
    assert.equal(page.body.includes('SSH'), false, 'SSH hint must not appear on the setup page');
    assert.equal(page.body.includes('仅 NAS 本机'), false, 'top access hint was removed');
    const asset = await uiRequest(uiSocket, 'GET', '/app/fn-tunnel-gateway/setup.js');
    assert.equal(asset.status, 200);
    assert.match(asset.body, /fetch\('api\/setup'/);
    // A gateway/proxy that strips the prefix before forwarding is tolerated.
    const stripped = await uiRequest(uiSocket, 'GET', '/setup.js');
    assert.equal(stripped.status, 200);
    assert.match(stripped.body, /fetch\('api\/setup'/);
    const missing = await uiRequest(uiSocket, 'GET', '/app/fn-tunnel-gateway/does-not-exist');
    assert.equal(missing.status, 404);

    const body = {
      token: PRIVATE_TOKEN,
      gatewayPort,
      targets: '192.168.50.0/24',
      tcpPorts: '443',
      udpPorts: '',
    };
    const badOrigin = await uiRequest(uiSocket, 'POST', '/app/fn-tunnel-gateway/api/setup', {
      headers: { 'Content-Type': 'application/json', Host: 'nas.local', Origin: 'http://evil.test' },
      body: JSON.stringify(body),
    });
    assert.equal(badOrigin.status, 403);
    // fnOS may forward Host without the web-UI port, or an internal Host plus
    // X-Forwarded-Host / gateway identity headers. Those must not be rejected;
    // the empty payload fails later with invalid_setup (400), not bad_origin.
    const portlessHost = await uiRequest(uiSocket, 'POST', '/app/fn-tunnel-gateway/api/setup', {
      headers: { 'Content-Type': 'application/json', Host: 'nas.local', Origin: 'http://nas.local:50864' },
      body: '{}',
    });
    assert.equal(portlessHost.status, 400);
    assert.equal(JSON.parse(portlessHost.body).error, 'invalid_setup');
    const forwardedHost = await uiRequest(uiSocket, 'POST', '/app/fn-tunnel-gateway/api/setup', {
      headers: {
        'Content-Type': 'application/json',
        Host: 'internal-app',
        'X-Forwarded-Host': 'nas.example:50864',
        Origin: 'https://nas.example',
      },
      body: '{}',
    });
    assert.equal(forwardedHost.status, 400);
    assert.equal(JSON.parse(forwardedHost.body).error, 'invalid_setup');
    const gatewayIdentity = await uiRequest(uiSocket, 'POST', '/app/fn-tunnel-gateway/api/setup', {
      headers: {
        'Content-Type': 'application/json',
        Host: 'internal-app',
        Origin: 'https://fn.example',
        'X-Trim-Userid': '1000',
        'X-Trim-Isadmin': 'true',
      },
      body: '{}',
    });
    assert.equal(gatewayIdentity.status, 400);
    assert.equal(JSON.parse(gatewayIdentity.body).error, 'invalid_setup');
    const posted = await uiRequest(uiSocket, 'POST', '/app/fn-tunnel-gateway/api/setup', {
      headers: { 'Content-Type': 'application/json', Host: 'nas.local', Origin: 'http://nas.local' },
      body: JSON.stringify(body),
    });
    assert.equal(posted.status, 200, posted.body);
    assert.equal(JSON.parse(posted.body).ok, true);
    const locked = await uiRequest(uiSocket, 'GET', '/app/fn-tunnel-gateway/');
    assert.equal(locked.status, 200);
    assert.match(locked.body, /首次安全设置已完成并锁定/);
    assert.match(locked.body, new RegExp(`对外隧道端口：<code>${gatewayPort}</code>`));
    assert.match(locked.body, /<script src="index\.js"/);
    assert.equal(locked.body.includes('bridge-token'), false);
    const lockedJs = await uiRequest(uiSocket, 'GET', '/app/fn-tunnel-gateway/index.js');
    assert.equal(lockedJs.status, 200);
    assert.match(lockedJs.body, /fetch\('healthz'/);
    assert.equal(srv.gatewayServer.listening, true);
  } finally {
    await srv.close();
  }
});

test('setup API rejects public demo/short tokens and invalid/unbounded targets without modifying config', async () => {
  const { configPath } = makeConfig();
  const before = fs.readFileSync(configPath, 'utf8');
  const srv = await startServer(configPath);
  try {
    const freePort = await getFreePort();
    const cases = [
      [{ token: DEMO_TOKEN, gatewayPort: freePort }, /公开示例令牌/],
      [{ token: DEMO_TOKEN.toUpperCase(), gatewayPort: freePort }, /公开示例令牌/],
      [{ token: 'short-token', gatewayPort: freePort }, /16/],
      [{ token: 'has space in token 1234', gatewayPort: freePort }, /空白|可见 ASCII/],
      [{ token: 'valid-private-token-1234', targets: '0.0.0.0/0', tcpPorts: '80', gatewayPort: freePort }, /默认路由/],
      [{ token: 'valid-private-token-1234', targets: '::/0', tcpPorts: 'all', gatewayPort: freePort }, /默认路由/],
      [{ token: 'valid-private-token-1234', targets: 'not-a-cidr', tcpPorts: '80', gatewayPort: freePort }, /无效/],
      [{ token: 'valid-private-token-1234', targets: '192.168.1.0/24', gatewayPort: freePort }, /至少需要填写/],
      [{ token: 'valid-private-token-1234', tcpPorts: '80', gatewayPort: freePort }, /目标网段/],
      [{ token: 'valid-private-token-1234', targets: '192.168.1.0/24', tcpPorts: '70000', gatewayPort: freePort }, /超出范围/],
      [{ token: 'valid-private-token-1234', targets: '192.168.1.0/24', tcpPorts: 'abc', gatewayPort: freePort }, /无效/],
      [{ token: 'valid-private-token-1234' }, /对外网关端口/],
      [{ token: 'valid-private-token-1234', gatewayPort: '18081' }, /本地管理端口/],
      [{ token: 'valid-private-token-1234', gatewayPort: '80' }, /1024/],
      [{ token: 'valid-private-token-1234', gatewayPort: 'abc' }, /整数/],
    ];
    for (const [payload, expected] of cases) {
      const res = await postSetup(srv.port, payload);
      assert.equal(res.status, 400, `${JSON.stringify(payload)} -> ${JSON.stringify(res.body)}`);
      assert.match(res.body.message || '', expected);
      assert.equal(res.body.ok, false);
    }
    const okButWrongOrigin = await postSetup(
      srv.port,
      { token: PRIVATE_TOKEN, gatewayPort: freePort },
      { Origin: 'http://evil.example' },
    );
    assert.equal(okButWrongOrigin.status, 403);
    const badType = await fetch(`http://127.0.0.1:${srv.port}/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ token: PRIVATE_TOKEN, gatewayPort: freePort }),
    });
    assert.equal(badType.status, 415);
    assert.equal(fs.readFileSync(configPath, 'utf8'), before, 'rejected setup attempts must not modify config');
    assert.equal(srv.gatewayServer.listening, false, 'rejected setup must not leave an external listener');
    const ready = await fetch(`http://127.0.0.1:${srv.port}/readyz`);
    assert.equal(ready.status, 503);
  } finally {
    await srv.close();
  }
});

test('setup rejects an occupied external port, keeps config untouched, and allows retrying another port', async () => {
  const { configPath } = makeConfig();
  const before = fs.readFileSync(configPath, 'utf8');
  const srv = await startServer(configPath);
  const blocker = net.createServer();
  try {
    const occupiedPort = await new Promise((resolve) => {
      blocker.listen(0, '0.0.0.0', () => resolve(blocker.address().port));
    });
    const rejected = await postSetup(srv.port, { token: PRIVATE_TOKEN, gatewayPort: occupiedPort });
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.message || '', /已被占用/);
    assert.equal(fs.readFileSync(configPath, 'utf8'), before);
    assert.equal(srv.gatewayServer.listening, false);

    const retryPort = await getFreePort();
    const ok = await postSetup(srv.port, { token: PRIVATE_TOKEN, gatewayPort: retryPort });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.gateway.port, retryPort);
    assert.equal(srv.gatewayServer.listening, true);
    const live = await wsAttempt(retryPort, PRIVATE_TOKEN);
    assert.equal(live.outcome, 'ready');
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    await srv.close();
  }
});

test('setup stores token + external gateway port + allow-list, locks management page, and listeners are separated', async () => {
  const { configPath } = makeConfig();
  const gatewayPort = await getFreePort();
  const srv = await startServer(configPath);
  try {
    const res = await postSetup(srv.port, {
      token: PRIVATE_TOKEN,
      gatewayPort,
      targets: '192.168.1.0/24',
      tcpPorts: '443, 80, 443',
      udpPorts: '53',
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.token, PRIVATE_TOKEN);
    assert.equal(res.body.tokenGenerated, false);
    assert.equal(res.body.deviceId, 'dev-main');
    assert.equal(res.body.allowedTargets, 1);
    assert.deepEqual(res.body.gateway, { host: '0.0.0.0', port: gatewayPort });

    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved.gateway, { port: gatewayPort });
    assert.equal(saved.listen, '127.0.0.1:18081');
    assert.deepEqual(saved.authorization.devices, [{ device_id: 'dev-main', token: PRIVATE_TOKEN }]);
    assert.equal(saved.authorization.required, true);
    assert.equal(saved.authorization.deny_by_default, true);
    assert.deepEqual(saved.policy.allowed_targets, [
      { cidr: '192.168.1.0/24', tcp_ports: [443, 80], udp_ports: [53] },
    ]);
    assert.equal(saved.policy.allow_unsafe_targets, false);
    assert.equal(saved.setup.completed, true);
    assert.equal(saved.logging.level, 'error');

    // Management page locks immediately, without restarting the process.
    const page = await fetch(`http://127.0.0.1:${srv.port}/`);
    const html = await page.text();
    assert.match(html, /首次安全设置已完成并锁定/);
    assert.match(html, new RegExp(`对外隧道端口：<code>${gatewayPort}</code>`));
    assert.doesNotMatch(html, /id="setup-form"/);
    assert.equal(html.includes(PRIVATE_TOKEN), false);
    const ready = await fetch(`http://127.0.0.1:${srv.port}/readyz`);
    assert.deepEqual(await ready.json(), { status: 'ready' });
    const again = await postSetup(srv.port, { token: 'another-private-token-9999', gatewayPort: await getFreePort() });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'already_setup');
    const savedAgain = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(savedAgain.authorization.devices[0].token, PRIVATE_TOKEN);
    assert.equal(savedAgain.gateway.port, gatewayPort);

    // ACL view was swapped live inside the running gateway.
    assert.equal(srv.gatewayServer.listening, true);
    assert.equal(srv.acl.check('192.168.1.20', 443, 'tcp').allowed, true);
    assert.equal(srv.acl.check('192.168.1.20', 22, 'tcp').allowed, false);
    assert.equal(srv.acl.check('192.168.1.20', 53, 'udp').allowed, true);
    assert.equal(srv.acl.check('10.0.0.5', 443, 'tcp').allowed, false);
    assert.equal(srv.acl.entries.length, 1);

    // Tunnel WebSocket auth works only on the chosen external gateway port.
    const valid = await wsAttempt(gatewayPort, PRIVATE_TOKEN);
    assert.equal(valid.outcome, 'ready');
    assert.equal(valid.message.type, 'STATE');
    assert.equal(valid.message.stateCode, protocol.STATE.READY);
    const demo = await wsAttempt(gatewayPort, DEMO_TOKEN);
    assert.deepEqual(demo, { outcome: 'http', status: 403 });
    const wrong = await wsAttempt(gatewayPort, 'wrong-private-token-0000');
    assert.deepEqual(wrong, { outcome: 'http', status: 403 });
    // Management port never serves tunnel upgrades, even with the valid token.
    const onManagement = await wsAttempt(srv.port, PRIVATE_TOKEN);
    assert.deepEqual(onManagement, { outcome: 'http', status: 404 });
    // External listener does not expose management endpoints.
    const extHealth = await fetch(`http://127.0.0.1:${gatewayPort}/healthz`);
    assert.equal(extHealth.status, 404);
    const extRoot = await fetch(`http://127.0.0.1:${gatewayPort}/`);
    assert.equal(extRoot.status, 404);
  } finally {
    await srv.close();
  }
});

test('blank token setup generates a random key, requires an external port, and defaults to denying all targets', async () => {
  const { configPath } = makeConfig();
  const gatewayPort = await getFreePort();
  const srv = await startServer(configPath);
  try {
    const res = await postSetup(srv.port, { token: '', gatewayPort, targets: '', tcpPorts: '', udpPorts: '' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.tokenGenerated, true);
    assert.match(res.body.token, /^[A-Za-z0-9_-]{40,}$/);
    assert.equal(res.body.allowedTargets, 0);
    assert.equal(res.body.gateway.port, gatewayPort);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.authorization.devices[0].token, res.body.token);
    assert.equal(saved.gateway.port, gatewayPort);
    assert.deepEqual(saved.policy.allowed_targets, []);
    assert.equal(saved.policy.allow_unsafe_targets, false);
    assert.equal(srv.acl.check('192.168.1.2', 80, 'tcp').allowed, false);
    assert.equal(srv.acl.check('10.0.0.2', 443, 'tcp').allowed, false);
    const valid = await wsAttempt(gatewayPort, res.body.token);
    assert.equal(valid.outcome, 'ready');
  } finally {
    await srv.close();
  }
});
