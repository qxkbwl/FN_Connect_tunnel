'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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
    listen: '127.0.0.1:0',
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

async function startServer(configPath) {
  const config = loadConfig(configPath);
  const { server, acl } = createGatewayServer({
    config,
    logger: createLogger({ level: 'error', version: 'test' }),
    configPath,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    acl,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
    },
  };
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
      if (/Unexpected server response|403/.test(err.message)) return;
      clearTimeout(timer);
      resolve({ outcome: 'error', message: err.message });
    });
  });
}

test('first-run setup page is served when no private token is configured', async () => {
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
    assert.match(html, /不要将 <code>0<\/code> 直接暴露到公网/);
    assert.match(html, /<script src="\/setup\.js"/);
    assert.equal(html.includes('__LISTEN_PORT__'), false, 'port placeholder must be rendered');
    assert.match(html, /网关入口端口为 <code>0<\/code>/);

    const status = await fetch(`http://127.0.0.1:${srv.port}/readyz`);
    assert.equal(status.status, 503);
    assert.deepEqual(await status.json(), { status: 'setup_required' });
    const health = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
    assert.deepEqual(await health.json(), { status: 'ok' });
    const js = await fetch(`http://127.0.0.1:${srv.port}/setup.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') || '', /javascript/);
    const notPost = await fetch(`http://127.0.0.1:${srv.port}/api/setup`);
    assert.equal(notPost.status, 405);
  } finally {
    await srv.close();
  }
});

test('setup API rejects public demo/short tokens and invalid/unbounded targets without modifying config', async () => {
  const { configPath, raw } = makeConfig();
  const before = fs.readFileSync(configPath, 'utf8');
  const srv = await startServer(configPath);
  try {
    const cases = [
      [{ token: DEMO_TOKEN }, /公开示例令牌/],
      [{ token: DEMO_TOKEN.toUpperCase() }, /公开示例令牌/],
      [{ token: 'short-token' }, /16/],
      [{ token: 'has space in token 1234' }, /空白|可见 ASCII/],
      [{ token: 'valid-private-token-1234', targets: '0.0.0.0/0', tcpPorts: '80' }, /默认路由/],
      [{ token: 'valid-private-token-1234', targets: '::/0', tcpPorts: 'all' }, /默认路由/],
      [{ token: 'valid-private-token-1234', targets: 'not-a-cidr', tcpPorts: '80' }, /无效/],
      [{ token: 'valid-private-token-1234', targets: '192.168.1.0/24' }, /至少需要填写/],
      [{ token: 'valid-private-token-1234', tcpPorts: '80' }, /目标网段/],
      [{ token: 'valid-private-token-1234', targets: '192.168.1.0/24', tcpPorts: '70000' }, /超出范围/],
      [{ token: 'valid-private-token-1234', targets: '192.168.1.0/24', tcpPorts: 'abc' }, /无效/],
    ];
    for (const [payload, expected] of cases) {
      const res = await postSetup(srv.port, payload);
      assert.equal(res.status, 400, `${JSON.stringify(payload)} -> ${JSON.stringify(res.body)}`);
      assert.match(res.body.message || '', expected);
      assert.equal(res.body.ok, false);
    }
    const okButWrongOrigin = await postSetup(
      srv.port,
      { token: PRIVATE_TOKEN },
      { Origin: 'http://evil.example' },
    );
    assert.equal(okButWrongOrigin.status, 403);
    const badType = await fetch(`http://127.0.0.1:${srv.port}/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ token: PRIVATE_TOKEN }),
    });
    assert.equal(badType.status, 415);
    assert.equal(fs.readFileSync(configPath, 'utf8'), before, 'rejected setup attempts must not modify config');
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).authorization.devices, []);
    const ready = await fetch(`http://127.0.0.1:${srv.port}/readyz`);
    assert.equal(ready.status, 503);
  } finally {
    await srv.close();
  }
});

test('setup stores a private token and explicit allow-list, locks the page and takes effect live', async () => {
  const { configPath } = makeConfig();
  const srv = await startServer(configPath);
  try {
    const res = await postSetup(srv.port, {
      token: PRIVATE_TOKEN,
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

    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved.authorization.devices, [{ device_id: 'dev-main', token: PRIVATE_TOKEN }]);
    assert.equal(saved.authorization.required, true);
    assert.equal(saved.authorization.deny_by_default, true);
    assert.deepEqual(saved.policy.allowed_targets, [
      { cidr: '192.168.1.0/24', tcp_ports: [443, 80], udp_ports: [53] },
    ]);
    assert.equal(saved.policy.allow_unsafe_targets, false);
    assert.equal(saved.setup.completed, true);
    assert.equal(typeof saved.setup.completed_at, 'string');
    assert.equal(saved.logging.level, 'error');

    // The page locks immediately, without restarting the gateway process.
    const page = await fetch(`http://127.0.0.1:${srv.port}/`);
    const html = await page.text();
    assert.match(html, /Initial security setup is complete and locked/);
    assert.doesNotMatch(html, /id="setup-form"/);
    assert.equal(html.includes(PRIVATE_TOKEN), false);
    const ready = await fetch(`http://127.0.0.1:${srv.port}/readyz`);
    assert.deepEqual(await ready.json(), { status: 'ready' });
    const again = await postSetup(srv.port, { token: 'another-private-token-9999' });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'already_setup');
    const savedAgain = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(savedAgain.authorization.devices[0].token, PRIVATE_TOKEN);

    // ACL view was swapped live inside the running gateway.
    assert.equal(srv.acl.check('192.168.1.20', 443, 'tcp').allowed, true);
    assert.equal(srv.acl.check('192.168.1.20', 22, 'tcp').allowed, false);
    assert.equal(srv.acl.check('192.168.1.20', 53, 'udp').allowed, true);
    assert.equal(srv.acl.check('10.0.0.5', 443, 'tcp').allowed, false);
    assert.equal(srv.acl.entries.length, 1);

    // WebSocket auth reads the new token from the live config.
    const valid = await wsAttempt(srv.port, PRIVATE_TOKEN);
    assert.equal(valid.outcome, 'ready');
    assert.equal(valid.message.type, 'STATE');
    assert.equal(valid.message.stateCode, protocol.STATE.READY);
    const demo = await wsAttempt(srv.port, DEMO_TOKEN);
    assert.deepEqual(demo, { outcome: 'http', status: 403 });
    const wrong = await wsAttempt(srv.port, 'wrong-private-token-0000');
    assert.deepEqual(wrong, { outcome: 'http', status: 403 });
  } finally {
    await srv.close();
  }
});

test('blank token setup generates a random key and defaults to denying all targets', async () => {
  const { configPath } = makeConfig();
  const srv = await startServer(configPath);
  try {
    const res = await postSetup(srv.port, { token: '', targets: '', tcpPorts: '', udpPorts: '' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.tokenGenerated, true);
    assert.match(res.body.token, /^[A-Za-z0-9_-]{40,}$/);
    assert.equal(res.body.allowedTargets, 0);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.authorization.devices[0].token, res.body.token);
    assert.deepEqual(saved.policy.allowed_targets, []);
    assert.equal(saved.policy.allow_unsafe_targets, false);
    assert.equal(srv.acl.check('192.168.1.2', 80, 'tcp').allowed, false);
    assert.equal(srv.acl.check('10.0.0.2', 443, 'tcp').allowed, false);
    const valid = await wsAttempt(srv.port, res.body.token);
    assert.equal(valid.outcome, 'ready');
  } finally {
    await srv.close();
  }
});
