'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  assertEntryNotCaptured,
  assertRoutesSafe,
  buildHevConfig,
  HEV_EXE,
  parseCidr,
  resolveTunRuntimePaths,
  routeArgs,
  TunService,
  verifyVendorBinary,
  WINTUN_DLL,
} = require('../src/tun');
const { DEFAULTS, DEFAULT_DEVICE_TOKEN, loadConfig } = require('../src/config');

test('buildHevConfig renders tunnel, socks5 and misc sections', () => {
  const yml = buildHevConfig({
    name: 'FNTunnel',
    mtu: 1400,
    ipv4: '198.51.100.1',
    ipv6: 'fc00::1',
    socksHost: '127.0.0.1',
    socksPort: 1080,
    logLevel: 'info',
  });
  assert.match(yml, /^tunnel:$/m);
  assert.match(yml, /^  name: FNTunnel$/m);
  assert.match(yml, /^  mtu: 1400$/m);
  assert.match(yml, /^  ipv4: 198\.51\.100\.1$/m);
  assert.match(yml, /^  ipv6: 'fc00::1'$/m);
  assert.match(yml, /^  port: 1080$/m);
  assert.match(yml, /^  address: 127\.0\.0\.1$/m);
  assert.match(yml, /^  log-level: info$/m);
});

test('buildHevConfig omits ipv6 when empty and rejects bad input', () => {
  const yml = buildHevConfig({ ipv6: '' });
  assert.doesNotMatch(yml, /ipv6:/);
  assert.throws(() => buildHevConfig({ name: 'bad/name' }), /invalid tun\.name/);
  assert.throws(() => buildHevConfig({ mtu: 100 }), /invalid tun\.mtu/);
  assert.throws(() => buildHevConfig({ ipv4: '300.1.1.1' }), /invalid tun\.ipv4/);
  assert.throws(() => buildHevConfig({ socksPort: 0 }), /invalid socks port/);
});

test('buildHevConfig allowlists the log level', () => {
  assert.match(buildHevConfig({ logLevel: 'trace' }), /^  log-level: trace$/m);
  assert.throws(
    () => buildHevConfig({ logLevel: 'warn\nmisc:\n  injected: true' }),
    /invalid misc\.log-level/,
  );
});

test('verifyVendorBinary pins the shipped hev binaries', () => {
  assert.doesNotThrow(() => verifyVendorBinary(HEV_EXE));
  assert.doesNotThrow(() => verifyVendorBinary(WINTUN_DLL));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tun-hash-'));
  const tampered = path.join(tmpDir, 'wintun.dll');
  fs.writeFileSync(tampered, 'not the real binary');
  try {
    assert.throws(() => verifyVendorBinary(tampered), /does not match pinned/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseCidr validates IPv4 and IPv6 ranges', () => {
  assert.deepEqual(parseCidr('192.168.1.0/24'), {
    addr: '192.168.1.0', prefix: 24, family: 4,
  });
  assert.deepEqual(parseCidr('fd00::/8'), {
    addr: 'fd00::', prefix: 8, family: 6,
  });
  assert.throws(() => parseCidr('192.168.1.0'), /invalid CIDR/);
  assert.throws(() => parseCidr('192.168.1.0/33'), /invalid CIDR prefix/);
  assert.throws(() => parseCidr('not-an-ip/24'), /invalid CIDR address/);
  assert.throws(() => parseCidr('10.0.0.0/8/1'), /invalid CIDR/);
});

test('routeArgs builds netsh commands for add and delete', () => {
  assert.deepEqual(routeArgs('add', '192.168.1.0/24', 'FNTunnel'), [
    'interface', 'ipv4', 'add', 'route',
    'prefix=192.168.1.0/24',
    'interface=FNTunnel',
    'store=active',
  ]);
  assert.deepEqual(routeArgs('delete', 'fd00::/8', 'FNTunnel'), [
    'interface', 'ipv6', 'delete', 'route',
    'prefix=fd00::/8',
    'interface=FNTunnel',
    'store=active',
  ]);
});

test('assertRoutesSafe rejects default routes and local-network overlap', () => {
  const interfaces = {
    'Wi-Fi': [
      { address: '192.168.1.50', family: 'IPv4', internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false },
    ],
    Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  };
  assert.doesNotThrow(() => assertRoutesSafe(['10.1.2.0/24'], interfaces));
  assert.doesNotThrow(() => assertRoutesSafe(['fd00::/8'], interfaces));
  assert.throws(() => assertRoutesSafe(['0.0.0.0/0'], interfaces), /default route/);
  assert.throws(() => assertRoutesSafe(['::/0'], interfaces), /default route/);
  assert.throws(
    () => assertRoutesSafe(['192.168.1.0/24'], interfaces),
    /conflict with local networks/,
  );
});

test('assertEntryNotCaptured refuses routes covering the tunnel entry', () => {
  assert.doesNotThrow(() => assertEntryNotCaptured(['10.1.2.0/24'], '203.0.113.5'));
  assert.doesNotThrow(() => assertEntryNotCaptured(['10.1.2.0/24'], 'gw.example.com'));
  assert.throws(
    () => assertEntryNotCaptured(['192.168.1.0/24'], '192.168.1.10'),
    /would capture the tunnel entry/,
  );
});

test('TunService reports idle status and stop is a safe no-op', async () => {
  const service = new TunService({
    config: { ...DEFAULTS.tun, name: 'FNTunnel', routes: [] },
    socks: { host: '127.0.0.1', port: 1080 },
    log: null,
    exec: async () => ({ stdout: '', stderr: '' }),
  });
  assert.deepEqual(service.status, {
    running: false,
    pid: null,
    name: 'FNTunnel',
    routes: [],
    lastError: null,
  });
  await service.stop();
  assert.equal(service.status.running, false);
});

test('TunService.autoStart stays idle without admin rights and starts when already elevated', async () => {
  let checks = 0;
  let starts = 0;
  const service = new TunService({
    config: { ...DEFAULTS.tun, name: 'FNTunnel', routes: [] },
    socks: { host: '127.0.0.1', port: 1080 },
    log: null,
    exec: async (file, args) => {
      assert.equal(file, 'net');
      assert.deepEqual(args, ['session']);
      checks += 1;
      throw new Error('Access is denied');
    },
  });
  service.start = async () => {
    starts += 1;
    return { ...service.status, running: true };
  };
  const idle = await service.autoStart();
  assert.equal(idle.running, false);
  assert.equal(idle.lastError, null, 'no error is shown when direct mode cannot elevate unattended');
  assert.equal(checks, 1);
  assert.equal(starts, 0);

  service._exec = async () => {
    checks += 1;
    return { stdout: '', stderr: '' };
  };
  const started = await service.autoStart();
  assert.equal(started.running, true);
  assert.equal(checks, 2, 'autoStart re-checks elevation without invoking UAC');
  assert.equal(starts, 1);
});

test('resolveTunRuntimePaths keeps installed files under LOCALAPPDATA and source files in the checkout', (t) => {
  const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tun-paths-'));
  t.after(() => fs.rmSync(localAppData, { recursive: true, force: true }));
  const installedRoot = path.join(localAppData, 'FNTunnel');
  fs.mkdirSync(path.join(installedRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(installedRoot, 'node.exe'), '');
  fs.writeFileSync(path.join(installedRoot, 'src', 'main.js'), '');

  const installed = resolveTunRuntimePaths({
    appRoot: installedRoot,
    localAppData,
  });
  assert.equal(installed.installed, true);
  assert.equal(installed.appRoot, installedRoot);
  assert.equal(installed.hostExe, path.join(installedRoot, 'bin', 'TunHost.exe'));
  assert.equal(installed.hevDir, path.join(installedRoot, 'vendor', 'hev'));

  // The canonical installer root is recognized even before the marker files
  // are present, so a first-run service registration cannot fall back to src.
  const canonical = resolveTunRuntimePaths({
    appRoot: installedRoot,
    localAppData,
    exists: () => false,
  });
  assert.equal(canonical.installed, true);
  assert.equal(canonical.hostExe, path.join(localAppData, 'FNTunnel', 'bin', 'TunHost.exe'));

  const sourceRoot = path.resolve(__dirname, '..');
  const source = resolveTunRuntimePaths({
    appRoot: sourceRoot,
    localAppData,
  });
  assert.equal(source.installed, false);
  assert.equal(source.hostExe, path.join(sourceRoot, 'bin', 'TunHost.exe'));
  assert.equal(source.hevDir, path.join(sourceRoot, 'vendor', 'hev'));
});

test('TunService waits for a real IPv4 address before treating the interface as ready', async () => {
  const outputs = ['', '   (no interface)\r\n', 'IP Address: 198.19.0.1\r\n'];
  let calls = 0;
  const service = new TunService({
    config: { ...DEFAULTS.tun, name: 'FNTunnel', routes: [] },
    socks: { host: '127.0.0.1', port: 1080 },
    log: null,
    exec: async () => ({ stdout: outputs[Math.min(calls++, outputs.length - 1)], stderr: '' }),
  });
  await service._waitForInterface('FNTunnel', { attempts: 5, delayMs: 0 });
  assert.equal(calls, 3);

  const never = new TunService({
    config: { ...DEFAULTS.tun, name: 'FNTunnel', routes: [] },
    socks: { host: '127.0.0.1', port: 1080 },
    log: null,
    exec: async () => ({ stdout: '', stderr: '' }),
  });
  await assert.rejects(
    never._waitForInterface('FNTunnel', { attempts: 2, delayMs: 0 }),
    /did not appear/,
  );
});

function fakeHevChild(pid = 4321) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => { child.killed = true; };
  return child;
}

test('TunService cleans up after a spawn error and removes its temp config', async () => {
  let child = null;
  let spawnArgs = null;
  const execCalls = [];
  const service = new TunService({
    config: { ...DEFAULTS.tun, name: 'FNTunnel', routes: [] },
    socks: { host: '127.0.0.1', port: 1080 },
    log: null,
    exec: async (file, args) => {
      execCalls.push([file, args]);
      if (file === 'netsh' && args.includes('show')) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { stdout: 'IP Address: 198.19.0.1', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
    spawnFn: (exe, args) => {
      spawnArgs = args;
      child = fakeHevChild(1111);
      setImmediate(() => child.emit('error', new Error('spawn EACCES')));
      return child;
    },
  });
  await assert.rejects(service.start(), /spawn EACCES/);
  await service._transition;
  assert.ok(spawnArgs && spawnArgs[0], 'hev received a temp config path');
  assert.equal(fs.existsSync(spawnArgs[0]), false, 'temp config removed after spawn error');
  assert.equal(service._child, null);
  assert.equal(service._configPath, null);
  assert.equal(service.status.running, false);
  assert.match(service.status.lastError, /spawn EACCES/);
  assert.ok(execCalls.some(([file, args]) => file === 'net' && args.includes('session')));
});

test('TunService removes added routes and temp config when hev exits unexpectedly', async () => {
  let child = null;
  let configPath = null;
  const execCalls = [];
  const service = new TunService({
    config: { ...DEFAULTS.tun, name: 'FNTunnel', routes: ['fd00:1234::/64'] },
    socks: { host: '127.0.0.1', port: 1080 },
    log: null,
    exec: async (file, args) => {
      execCalls.push([file, args]);
      if (file === 'netsh' && args.includes('show')) {
        return { stdout: 'IP Address: 198.19.0.1', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
    spawnFn: (exe, args) => {
      configPath = args[0];
      child = fakeHevChild(2222);
      return child;
    },
  });
  const started = await service.start();
  assert.equal(started.running, true);
  assert.deepEqual(started.routes, ['fd00:1234::/64']);
  assert.ok(fs.existsSync(configPath), 'config exists while hev runs');
  assert.ok(execCalls.some(([file, args]) => file === 'netsh' && args.includes('add') && args.includes('prefix=fd00:1234::/64')));

  child.exitCode = 1;
  child.emit('exit', 1);
  await service._transition;
  assert.equal(service.status.running, false);
  assert.deepEqual(service.status.routes, []);
  assert.equal(service._child, null);
  assert.equal(fs.existsSync(configPath), false, 'temp config removed on unexpected exit');
  const deletes = execCalls.filter(([file, args]) => file === 'netsh' && args.includes('delete') && args.includes('prefix=fd00:1234::/64'));
  assert.equal(deletes.length, 1, 'added route is removed once');

  await service.stop();
  const deletesAfterStop = execCalls.filter(([file, args]) => file === 'netsh' && args.includes('delete') && args.includes('prefix=fd00:1234::/64'));
  assert.equal(deletesAfterStop.length, 1, 'a later stop does not repeat the cleanup');
});

test('control server exposes tun status and 404s tun actions without tun', async () => {
  const { createControlServer } = require('../src/ui/server');
  const client = {
    state: 'DISCONNECTED',
    streams: new Map(),
    stats: { txBytes: 0, rxBytes: 0 },
    connect() {},
    disconnect() {},
  };
  const cfg = {
    entryUrl: 'wss://gw.example.com',
    path: '/wisp/',
    socks5: { enabled: true, host: '127.0.0.1', port: 1080 },
    portForwards: [],
  };
  const log = { info() {}, debug() {}, warn() {} };
  const tun = new TunService({
    config: { ...DEFAULTS.tun },
    socks: cfg.socks5,
    log: null,
    exec: async () => ({}),
  });
  const withTun = createControlServer({
    listen: { host: '127.0.0.1', port: 0 }, config: cfg, client, log, tun,
  });
  const withoutTun = createControlServer({
    listen: { host: '127.0.0.1', port: 0 }, config: cfg, client, log,
  });
  await withTun.listen();
  await withoutTun.listen();
  try {
    const base = `http://127.0.0.1:${withTun.server.address().port}`;
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.tun.name, 'FNTunnel');
    assert.equal(status.tun.running, false);

    const stop = await fetch(`${base}/api/tun/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(stop.status, 200);

    const other = `http://127.0.0.1:${withoutTun.server.address().port}`;
    const missing = await fetch(`${other}/api/tun/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(missing.status, 404);
  } finally {
    await withTun.close();
    await withoutTun.close();
  }
});

test('loadConfig normalizes the tun section', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const file = path.join(os.tmpdir(), `fn-tun-config-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({
    entryUrl: 'wss://gw.example.com',
    tun: { enabled: true, routes: ['10.0.0.0/8'], mtu: 1280 },
  }));
  try {
    const cfg = loadConfig(file);
    assert.equal(cfg.tun.enabled, true);
    assert.equal(cfg.tun.mtu, 1280);
    assert.deepEqual(cfg.tun.routes, ['10.0.0.0/8']);
    assert.equal(cfg.tun.name, 'FNTunnel');
    assert.equal(cfg.tun.autoStart, false, 'autoStart defaults to off');

    fs.writeFileSync(file, JSON.stringify({
      entryUrl: 'wss://gw.example.com',
      tun: { enabled: true, autoStart: true },
    }));
    assert.equal(loadConfig(file).tun.autoStart, true);
    fs.writeFileSync(file, JSON.stringify({
      entryUrl: 'wss://gw.example.com',
      tun: { enabled: true, autoStart: 'yes' },
    }));
    assert.equal(loadConfig(file).tun.autoStart, false, 'only an explicit boolean enables autoStart');
  } finally {
    fs.unlinkSync(file);
  }
});

test('config.example ships no device token and keeps TUN and autoStart disabled', () => {
  const example = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.example.json'), 'utf8'));
  assert.equal(example.deviceToken, '', 'the sample config must not contain a shared token');
  assert.equal(example.tun.enabled, false);
  assert.equal(example.tun.autoStart, false);
});

test('loadConfig defaults tun.routes to 192.168.1.0/24 and requires an explicit device token', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const prevToken = process.env.FN_TUNNEL_TOKEN;
  delete process.env.FN_TUNNEL_TOKEN;
  const file = path.join(os.tmpdir(), `fn-tun-config-${process.pid}.json`);
  try {
    fs.writeFileSync(file, JSON.stringify({ entryUrl: 'wss://gw.example.com' }));
    const cfg = loadConfig(file);
    assert.deepEqual(cfg.tun.routes, ['192.168.1.0/24']);
    assert.equal(cfg.tun.ipv4, '198.51.100.1');
    assert.equal(cfg.tun.enabled, false);
    assert.equal(cfg.tun.autoStart, false);
    assert.equal(DEFAULT_DEVICE_TOKEN, '');
    assert.equal(cfg.deviceToken, '', 'no public demo token is built in');

    fs.writeFileSync(file, JSON.stringify({ entryUrl: 'wss://gw.example.com', deviceToken: 'test-device-token' }));
    assert.equal(loadConfig(file).deviceToken, 'test-device-token');

    process.env.FN_TUNNEL_TOKEN = 'test-env-token';
    assert.equal(loadConfig(file).deviceToken, 'test-env-token');
  } finally {
    if (prevToken === undefined) delete process.env.FN_TUNNEL_TOKEN;
    else process.env.FN_TUNNEL_TOKEN = prevToken;
    fs.unlinkSync(file);
  }
});
