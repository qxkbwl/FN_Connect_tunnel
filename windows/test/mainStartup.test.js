'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { autoStartTunIfSafe } = require('../src/main');
const { TUN_HOST_EXE, TUN_HOST_VERSION } = require('../src/tun');

const ROOT = path.join(__dirname, '..');
const MAIN = path.join(ROOT, 'src', 'main.js');
const LOG = { info() {}, warn() {}, error() {}, debug() {} };

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(check, { timeoutMs = 5000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await delay(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

// In-memory TunHost wire server. It reports the same image path as the source
// checkout so the service-path gate is deterministic and never depends on a
// real FNTunnelTun installation on the test machine.
async function fakeTunHost(t, {
  token = 'test-host-token',
  version = TUN_HOST_VERSION,
  imagePath = TUN_HOST_EXE,
} = {}) {
  const events = [];
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    let buf = '';
    let authed = false;
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (!authed) {
          events.push({ kind: 'auth', token: msg.token });
          if (msg.token !== token) {
            sock.write('{"ok":false,"error":"unauthorized"}\n');
            sock.end();
            return;
          }
          authed = true;
          sock.write('{"ok":true}\n');
          continue;
        }
        events.push({ kind: 'command', cmd: msg.cmd, params: msg });
        if (msg.cmd === 'status') {
          sock.write(JSON.stringify({
            ok: true, version, imagePath, running: false, pid: null, routes: [], lastError: null,
          }) + '\n');
        } else if (msg.cmd === 'start') {
          sock.write(JSON.stringify({
            ok: true, version, imagePath, running: true, pid: 4242,
            routes: msg.routes || [], lastError: null,
          }) + '\n');
        } else if (msg.cmd === 'stop') {
          sock.write(JSON.stringify({
            ok: true, version, imagePath, running: false, pid: null, routes: [], lastError: null,
          }) + '\n');
        } else {
          sock.write('{"ok":false,"error":"unknown cmd"}\n');
        }
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let closed = false;
  const close = () => new Promise((resolve) => {
    if (closed) {
      resolve();
      return;
    }
    closed = true;
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
  t.after(close);
  return { port: server.address().port, events, close };
}

async function launchApp(t, {
  host,
  enabled,
  autoStart,
  installToken = false,
} = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-main-'));
  const localAppData = path.join(temp, 'LocalAppData');
  const tokenDir = path.join(localAppData, 'FNTunnel');
  fs.mkdirSync(tokenDir, { recursive: true });
  if (installToken) fs.writeFileSync(path.join(tokenDir, 'tun-host-token.bin'), 'test-host-token\n');

  const uiPort = await freePort();
  const socksPort = await freePort();
  const tun = {
    enabled,
    mode: 'host',
    hostPort: host.port,
    name: 'FNTunnel',
    mtu: 1500,
    ipv4: '198.51.100.1',
    ipv6: 'fc00::1',
    // 10.66.0.0/24 is not this test host's LAN; avoid 198.18.0.0/24 because
    // Windows can assign that benchmark range to a real interface.
    routes: ['10.66.0.0/24'],
    logLevel: 'warn',
  };
  if (autoStart !== undefined) tun.autoStart = autoStart;
  const config = {
    entryUrl: 'wss://203.0.113.5',
    deviceToken: 'test-private-device-key',
    socks5: { enabled: true, listen: `127.0.0.1:${socksPort}` },
    portForwards: [],
    tun,
    controlUi: { listen: `127.0.0.1:${uiPort}` },
    ui: { tutorialSeen: true },
    loginBridge: { enabled: false },
    logging: { level: 'error' },
  };
  const configPath = path.join(temp, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  const child = spawn(process.execPath, [MAIN, '--config', configPath], {
    cwd: ROOT,
    env: {
      ...process.env,
      LOCALAPPDATA: localAppData,
      FN_TUNNEL_TOKEN: '',
      FN_TUNNEL_CONFIG: '',
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([exitPromise, delay(3000)]);
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await Promise.race([exitPromise, delay(1000)]);
      }
    }
    await host.close();
    try {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  };
  t.after(cleanup);

  const base = `http://127.0.0.1:${uiPort}`;
  const logs = () => `app stdout:\n${stdout}\napp stderr:\n${stderr}`;
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`client exited early (${child.exitCode})\n${logs()}`);
    try {
      const res = await fetch(`${base}/api/status`);
      return res.ok;
    } catch {
      return false;
    }
  }, { label: 'control UI to listen' });

  return {
    base,
    logs,
    async status() {
      const res = await fetch(`${base}/api/status`);
      assert.equal(res.status, 200);
      return res.json();
    },
    async post(apiPath) {
      return fetch(`${base}${apiPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    },
  };
}

test('autoStartTunIfSafe enforces enabled, autoStart, LAN guard and fail-closed conditions', async () => {
  let starts = 0;
  let lanChecks = 0;
  const config = (tun = {}) => ({
    entryUrl: 'wss://203.0.113.5',
    tun: { enabled: true, autoStart: true, routes: ['10.66.0.0/24'], ...tun },
  });
  const tun = {
    status: { running: false },
    async autoStart() {
      starts += 1;
      return { running: true };
    },
  };
  const lanCheck = async () => {
    lanChecks += 1;
    return '';
  };

  assert.equal((await autoStartTunIfSafe({
    tun, config: config({ enabled: false }), log: LOG, lanCheck,
  })).reason, 'disabled');
  assert.equal((await autoStartTunIfSafe({
    tun, config: config({ autoStart: false }), log: LOG, lanCheck,
  })).reason, 'not_enabled');
  assert.equal((await autoStartTunIfSafe({
    tun: null, config: config(), log: LOG, lanCheck,
  })).reason, 'unavailable');
  assert.equal((await autoStartTunIfSafe({
    tun: { status: {} }, config: config(), log: LOG, lanCheck,
  })).reason, 'unavailable');
  assert.equal(starts, 0);
  assert.equal(lanChecks, 0, 'disabled/non-opted-in paths never run the LAN probe');

  const blocked = await autoStartTunIfSafe({
    tun,
    config: config(),
    log: LOG,
    lanCheck: async () => '已经在内网，不能启动隧道服务（网关入口与局域网同网段）',
  });
  assert.equal(blocked.reason, 'lan_guard');
  assert.match(blocked.message, /已经在内网/);
  assert.equal(starts, 0, 'LAN guard blocks startup before touching TUN');

  const checkFailed = await autoStartTunIfSafe({
    tun,
    config: config(),
    log: LOG,
    lanCheck: async () => { throw new Error('DNS lookup failed'); },
  });
  assert.equal(checkFailed.reason, 'lan_check_failed');
  assert.equal(starts, 0, 'a failed LAN probe fails closed');

  const ok = await autoStartTunIfSafe({ tun, config: config(), log: LOG, lanCheck });
  assert.equal(ok.attempted, true);
  assert.equal(ok.started, true);
  assert.equal(starts, 1);
  assert.equal(lanChecks, 1);

  const failed = await autoStartTunIfSafe({
    tun: { async autoStart() { throw new Error('hev failed to start'); } },
    config: config(),
    log: LOG,
    lanCheck: async () => '',
  });
  assert.equal(failed.attempted, true);
  assert.equal(failed.started, false);
  assert.match(failed.error, /hev failed/);
});

test('startup does not initialize TUN or contact the host when tun.enabled=false', async (t) => {
  const host = await fakeTunHost(t);
  const app = await launchApp(t, {
    host,
    enabled: false,
    autoStart: true,
    installToken: true,
  });
  const status = await app.status();
  assert.equal(status.tunEnabled, false);
  assert.equal(status.tun, null);
  assert.equal(status.state, 'DISCONNECTED');
  const res = await app.post('/api/tun/start');
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /虚拟网卡已禁用/);
  await delay(150);
  assert.deepEqual(host.events, [], 'a disabled TUN must not probe or auto-start the host');
});

test('startup uses the default autoStart=false and does not contact an installed host', async (t) => {
  const host = await fakeTunHost(t);
  const app = await launchApp(t, {
    host,
    enabled: true,
    installToken: true,
  });
  const status = await app.status();
  assert.equal(status.tunEnabled, true);
  assert.equal(status.tun.running, false);
  assert.equal(status.state, 'DISCONNECTED');
  await delay(200);
  assert.deepEqual(host.events, [], 'omitting tun.autoStart must not auto-start TUN');
});

test('startup calls autoStart for an installed host without connecting the gateway', async (t) => {
  const host = await fakeTunHost(t);
  const app = await launchApp(t, {
    host,
    enabled: true,
    autoStart: true,
    installToken: true,
  });
  await waitFor(
    () => host.events.some((event) => event.kind === 'command' && event.cmd === 'start'),
    { label: 'startup autoStart request' },
  );
  const status = await waitFor(async () => {
    const s = await app.status();
    return s.tun && s.tun.running ? s : null;
  }, { label: 'TUN running status' });
  assert.equal(status.tunEnabled, true);
  assert.equal(status.tun.pid, 4242);
  assert.equal(status.state, 'DISCONNECTED', 'autoStart must not connect the tunnel gateway');
  const commands = host.events.filter((event) => event.kind === 'command').map((event) => event.cmd);
  assert.deepEqual(commands, ['status', 'start']);
  const start = host.events.find((event) => event.cmd === 'start');
  assert.deepEqual(start.params.routes, ['10.66.0.0/24']);
});
