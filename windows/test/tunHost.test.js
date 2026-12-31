'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {
  TunHostClient,
  TunHostService,
  TUN_HOST_EXE,
  TUN_HOST_VERSION,
  classifyTunError,
  installScript,
  parseServiceExecutable,
  queryServiceExecutable,
  readTunHostLog,
  resolveTunRuntimePaths,
  sameExecutablePath,
  uninstallScript,
} = require('../src/tun');

function tmpFile(t, name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunhost-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  if (content !== undefined) fs.writeFileSync(file, content);
  return file;
}

// Minimal stand-in for TunHost.exe: token on the first line, then one JSON
// command per line. Keeps the real wire format honest in tests.
function fakeHost(t, { token = 'secret-token', reply = (cmd) => ({ ok: true, running: cmd.cmd === 'start', pid: 42, routes: ['192.168.1.0/24'], lastError: null }) } = {}) {
  const server = net.createServer((sock) => {
    let buf = '';
    let authed = false;
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const msg = JSON.parse(line);
        if (!authed) {
          if (msg.token !== token) {
            sock.write('{"ok":false,"error":"unauthorized"}\n');
            sock.end();
            return;
          }
          authed = true;
          sock.write('{"ok":true}\n');
          continue;
        }
        sock.write(JSON.stringify(reply(msg)) + '\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => server.close());
      resolve({ port: server.address().port, token });
    });
  });
}

test('installScript quotes paths and configures an auto-start service', () => {
  const script = installScript({
    exe: "C:\\Program Files\\FN Tunnel\\TunHost.exe",
    tokenFile: "C:\\Users\\me\\AppData\\Local\\FNTunnel\\tun-host-token.bin",
    hevDir: "C:\\Program Files\\FN Tunnel\\vendor\\hev",
    port: 18091,
  });
  assert.match(script, /Start-Process -Verb RunAs/);
  assert.match(script, /\$name = 'FNTunnelTun'/);
  assert.match(script, /New-Service -Name \$name/);
  assert.match(script, /-StartupType Automatic/);
  assert.ok(script.includes('C:\\Program Files\\FN Tunnel\\TunHost.exe'));
  assert.ok(script.includes('C:\\Users\\me\\AppData\\Local\\FNTunnel\\tun-host-token.bin'));
  assert.match(script, /--port 18091/);
  assert.match(uninstallScript(), /sc\.exe delete \$name/);
});

test('installScript receives the resolved installed layout under LOCALAPPDATA', () => {
  const localAppData = 'C:\\Users\\me\\AppData\\Local';
  const root = path.join(localAppData, 'FNTunnel');
  const paths = resolveTunRuntimePaths({
    appRoot: root,
    localAppData,
    exists: () => true,
  });
  assert.equal(TUN_HOST_EXE, path.join(__dirname, '..', 'bin', 'TunHost.exe'),
    'normal test runs resolve the source checkout layout');
  const script = installScript({
    exe: paths.hostExe,
    tokenFile: path.join(localAppData, 'FNTunnel', 'tun-host-token.bin'),
    hevDir: paths.hevDir,
  });
  assert.ok(script.includes(path.join(root, 'bin', 'TunHost.exe')));
  assert.ok(script.includes(path.join(root, 'vendor', 'hev')));
  assert.doesNotMatch(script, /fnconnect-tunnel/i);
});

test('parseServiceExecutable and sameExecutablePath recognize a moved service image', async () => {
  const installed = 'C:\\Users\\me\\AppData\\Local\\FNTunnel\\bin\\TunHost.exe';
  const source = 'C:\\src\\fnconnect-tunnel\\windows\\bin\\TunHost.exe';
  const output = [
    'SERVICE_NAME: FNTunnelTun',
    '        TYPE               : 10  WIN32_OWN_PROCESS',
    `        BINARY_PATH_NAME   : "${installed}" service --token-file "C:\\Users\\me\\AppData\\Local\\FNTunnel\\tun-host-token.bin" --hev-dir "C:\\Users\\me\\AppData\\Local\\FNTunnel\\vendor\\hev" --port 18091`,
    '        DISPLAY_NAME       : FN Tunnel TUN Host',
  ].join('\r\n');
  assert.equal(parseServiceExecutable(output), installed);
  assert.equal(sameExecutablePath(installed, installed.toUpperCase()), true);
  assert.equal(sameExecutablePath(installed.replace(/\\/g, '/'), installed), true);
  assert.equal(sameExecutablePath(source, installed), false);
  assert.equal(parseServiceExecutable('no service here'), '');

  let seen = null;
  const queried = await queryServiceExecutable('FNTunnelTun', async (file, args) => {
    seen = [file, args];
    return { stdout: output, stderr: '' };
  });
  assert.deepEqual(seen, ['sc.exe', ['qc', 'FNTunnelTun']]);
  assert.equal(queried, installed);
  assert.equal(await queryServiceExecutable('FNTunnelTun', async () => {
    throw new Error('service missing');
  }), '', 'a missing service is reported as unknown instead of throwing');
});

test('TunHostClient speaks the line protocol and returns the status', async (t) => {
  const host = await fakeHost(t);
  const tokenFile = tmpFile(t, 'token.bin', host.token + '\n');
  const client = new TunHostClient({ port: host.port, tokenFile });
  assert.equal(await client.ping(), true);
  const started = await client.start({ name: 'FNTunnel', routes: [] });
  assert.equal(started.running, true);
  assert.equal(started.pid, 42);
  const stopped = await client.stop();
  assert.equal(stopped.running, false);
});

test('TunHostClient rejects a wrong token and a missing token file', async (t) => {
  const host = await fakeHost(t);
  const wrong = tmpFile(t, 'wrong.bin', 'not-the-token');
  await assert.rejects(
    new TunHostClient({ port: host.port, tokenFile: wrong }).status(),
    /rejected the token/,
  );
  const missing = path.join(path.dirname(wrong), 'missing.bin');
  await assert.rejects(
    new TunHostClient({ port: host.port, tokenFile: missing }).status(),
    /not set up yet/,
  );
});

test('TunHostClient surfaces host errors and unreachable ports', async (t) => {
  const host = await fakeHost(t, { reply: () => ({ ok: false, error: 'hev exited' }) });
  const tokenFile = tmpFile(t, 'token.bin', host.token);
  await assert.rejects(
    new TunHostClient({ port: host.port, tokenFile }).start({}),
    /hev exited/,
  );
  const closedPort = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  await assert.rejects(
    new TunHostClient({ port: closedPort, tokenFile, timeoutMs: 1000 }).status(),
    /cannot reach the TUN host|closed the connection/,
  );
});

function serviceConfig(overrides = {}) {
  return {
    name: 'FNTunnel',
    mtu: 1500,
    ipv4: '198.51.100.1',
    ipv6: 'fc00::1',
    routes: ['10.66.0.0/24'],
    logLevel: 'warn',
    ...overrides,
  };
}

test('TunHostService validates routes once and forwards the start request', async (t) => {
  const calls = [];
  const hostClient = {
    async status() { return { ok: true, version: TUN_HOST_VERSION, running: false }; },
    async start(params) { calls.push(['start', params]); return { ok: true, running: true, pid: 7, routes: params.routes, lastError: null }; },
    async stop() { calls.push(['stop']); return { ok: true, running: false, pid: null, routes: [], lastError: null }; },
  };
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile: 'unused',
    hostClient,
    checkServicePath: async () => true,
  });
  const status = await service.start();
  assert.equal(status.running, true);
  assert.equal(calls[0][1].socksPort, 1080);
  assert.deepEqual(calls[0][1].routes, ['10.66.0.0/24']);
  await service.stop();
  assert.deepEqual(calls[1], ['stop']);
});

test('TunHostService autoStart stays idle until the service exists', async (t) => {
  let probes = 0;
  const hostClient = {
    async status() { probes++; return null; },
    async start() { throw new Error('must not start'); },
    async stop() { return { ok: true }; },
  };
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile: 'unused',
    hostClient,
  });
  const status = await service.autoStart();
  assert.equal(status.running, false);
  assert.equal(probes, 1);
});

test('TunHostService does not auto-start a stale host', async (t) => {
  const hostClient = {
    async status() { return { ok: true, version: '1' }; },
    async start() { throw new Error('must not start'); },
    async stop() { return { ok: true }; },
  };
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile: 'unused',
    hostClient,
  });
  const status = await service.autoStart();
  assert.equal(status.running, false);
  assert.match(status.lastError, /旧版本/);
});

test('TunHostService.autoStart starts an installed current host without installing or elevating', async () => {
  let starts = 0;
  const execCalls = [];
  const hostClient = {
    async status() { return { ok: true, version: TUN_HOST_VERSION, running: false }; },
    async start(params) {
      starts += 1;
      return { ok: true, version: TUN_HOST_VERSION, running: true, pid: 77, routes: params.routes, lastError: null };
    },
    async stop() { return { ok: true, running: false }; },
  };
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile: 'unused',
    hostClient,
    checkServicePath: async () => true,
    exec: async (file, args) => {
      execCalls.push([file, args]);
      return { stdout: '', stderr: '' };
    },
  });
  const status = await service.autoStart();
  assert.equal(status.running, true);
  assert.equal(status.pid, 77);
  assert.equal(starts, 1);
  assert.deepEqual(execCalls, [], 'autoStart must not run the installation or UAC script');
});

test('TunHostService.autoStart refuses a service bound to an old install path without UAC', async () => {
  let starts = 0;
  const execCalls = [];
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile: 'unused',
    hostClient: {
      async status() { return { ok: true, version: TUN_HOST_VERSION, running: false }; },
      async start() { starts += 1; throw new Error('must not start'); },
      async stop() { return { ok: true }; },
    },
    checkServicePath: async () => false,
    exec: async (file, args) => {
      execCalls.push([file, args]);
      return { stdout: '', stderr: '' };
    },
  });
  const status = await service.autoStart();
  assert.equal(status.running, false);
  assert.equal(starts, 0);
  assert.match(status.lastError, /旧的安装路径/);
  assert.deepEqual(execCalls, []);
});

test('TunHostService.autoStart never falls back to installing when the host disappears', async () => {
  const execCalls = [];
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile: 'unused',
    hostClient: {
      async status() { return { ok: true, version: TUN_HOST_VERSION, running: false }; },
      async start() { throw new Error('cannot reach the TUN host: ECONNREFUSED'); },
      async stop() { return { ok: true }; },
    },
    checkServicePath: async () => true,
    exec: async (file, args) => {
      execCalls.push([file, args]);
      return { stdout: '', stderr: '' };
    },
  });
  await assert.rejects(service.autoStart(), /cannot reach the TUN host/);
  assert.deepEqual(execCalls, [], 'only the explicit switch may run the elevated install script');
});

test('TunHostService.start rebinds a service running from an old path at the installed path', async (t) => {
  let generatedScript = '';
  let starts = 0;
  const tokenFile = tmpFile(t, 'token.bin', 'tok\n');
  const exePath = path.join('C:\\Users\\me\\AppData\\Local', 'FNTunnel', 'bin', 'TunHost.exe');
  const hevDir = path.join('C:\\Users\\me\\AppData\\Local', 'FNTunnel', 'vendor', 'hev');
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile,
    exePath,
    hevDir,
    hostClient: {
      async status() { return { ok: true, version: TUN_HOST_VERSION, running: false }; },
      async start(params) {
        starts += 1;
        return { ok: true, running: true, pid: 9, routes: params.routes, lastError: null };
      },
      async stop() { return { ok: true }; },
    },
    // Simulates sc qc reporting the previous source-checkout image.
    checkServicePath: async () => false,
    exec: async (file, args) => {
      assert.equal(file, 'powershell.exe');
      const index = args.indexOf('-File');
      assert.ok(index >= 0);
      generatedScript = fs.readFileSync(args[index + 1], 'utf8');
      return { stdout: '', stderr: '' };
    },
  });
  const status = await service.start();
  assert.equal(status.running, true);
  assert.equal(starts, 1);
  assert.ok(generatedScript.includes(exePath), 'service image is rebound to the installed TunHost.exe');
  assert.ok(generatedScript.includes(hevDir), 'service vendor directory is rebound to the installed layout');
  assert.match(generatedScript, /sc\.exe delete \$name/);
});

test('TunHostService turns a canceled UAC prompt into a clear error', async (t) => {
  const hostClient = {
    async status() { return null; },
    async start() { throw new Error('must not start'); },
    async stop() { return { ok: true }; },
  };
  const tokenFile = tmpFile(t, 'token.bin');
  const err = Object.assign(new Error('powershell failed'), { stderr: '操作已被用户取消。' });
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile,
    hostClient,
    exec: async (file, args) => {
      assert.equal(file, 'powershell.exe');
      assert.ok(args.includes('-File'));
      throw err;
    },
  });
  await assert.rejects(service.start(), /UAC/);
  assert.ok(fs.existsSync(tokenFile), 'token file is created before installing');
});

test('TunHostService rejects routes that would capture the entry', async (t) => {
  const service = new TunHostService({
    config: serviceConfig({ routes: ['10.66.0.0/24'] }),
    socks: { host: '127.0.0.1', port: 1080 },
    entryHost: '10.66.0.5',
    tokenFile: 'unused',
    hostClient: { async status() { return { ok: true, version: TUN_HOST_VERSION }; }, async start() { throw new Error('must not start'); }, async stop() {} },
  });
  await assert.rejects(service.start(), /capture the tunnel entry/);
});

test('classifyTunError explains the common startup failures', () => {
  const cases = [
    ['需要管理员权限：请在 UAC 弹窗中点击"是"以安装 TUN 服务', /管理员权限/],
    ['TUN host is not set up yet (missing token file)', /TUN 服务还没有安装/],
    ['hev exited before the TUN interface appeared', /虚拟网卡没有出现/],
    ['netsh failed: Access is denied.', /添加路由失败/],
    ['tun.routes conflict with local networks: 192.168.1.0/24 overlaps 以太网', /路由与本机网段冲突/],
    ['tun.routes would capture the tunnel entry 10.0.0.1', /隧道入口/],
    ['refusing to run wintun.dll: SHA-256 ABC does not match pinned DEF', /完整性校验失败/],
    ['TUN host service did not come up after installation', /没有响应/],
    ['something nobody has seen before', /虚拟网卡启动失败/],
  ];
  for (const [raw, expected] of cases) {
    const r = classifyTunError(new Error(raw));
    assert.match(r.title, expected, raw);
    assert.ok(r.hint.length > 0, raw);
    assert.match(r.detail, /[\u4e00-\u9fff]/, raw);
    assert.equal(r.rawDetail, raw);
  }
});

test('readTunHostLog returns an empty string when the log is missing', () => {
  assert.equal(typeof readTunHostLog(), 'string');
});

test('readTunHostLog reads only a bounded tail and honours maxLines', (t) => {
  const filler = 'x'.repeat(80);
  const lines = ['oldest-line-must-not-be-read'];
  for (let i = 0; i < 1500; i++) lines.push(`line-${i}-${filler}`);
  lines.push('final-line');
  const file = tmpFile(t, 'tunhost.log', lines.join('\n') + '\n');
  assert.ok(fs.statSync(file).size > 64 * 1024);

  const tail = readTunHostLog(3, file);
  assert.equal(tail, lines.slice(-3).join('\n'));
  assert.ok(tail.length <= 64 * 1024);
  assert.doesNotMatch(tail, /oldest-line-must-not-be-read/);
  assert.equal(readTunHostLog(0, file), '');
  assert.equal(readTunHostLog(5, path.join(path.dirname(file), 'missing.log')), '');
});

test('TunHostClient rejects an oversized host response', async (t) => {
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
        const msg = JSON.parse(line);
        if (!authed) {
          authed = true;
          sock.write('{"ok":true}\n');
        } else {
          // One endless line, larger than the client's response cap.
          sock.write(Buffer.alloc(1024 * 1024 + 16, 0x61));
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const tokenFile = tmpFile(t, 'token.bin', 'secret-token\n');
  const client = new TunHostClient({ port: server.address().port, tokenFile, timeoutMs: 2000 });
  await assert.rejects(client.status(), /too large/);
});

test('TunHostService.refresh coalesces concurrent status polls', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const hostClient = {
    async status() {
      calls += 1;
      await gate;
      return { ok: true, running: true, pid: 9, routes: ['10.66.0.0/24'], lastError: null };
    },
  };
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile: 'unused',
    hostClient,
  });
  const first = service.refresh();
  const second = service.refresh();
  const third = service.refresh();
  assert.equal(calls, 1, 'concurrent polls share one host request');
  assert.strictEqual(second, first);
  assert.strictEqual(third, first);
  release();
  const results = await Promise.all([first, second, third]);
  assert.equal(calls, 1);
  assert.equal(results[0].running, true);
  assert.equal(service._refreshInFlight, null, 'in-flight marker cleared after completion');

  await service.refresh();
  assert.equal(calls, 2, 'a later poll starts a new request');
});

test('TunHostService.refresh clears the in-flight marker after a failed poll', async () => {
  let calls = 0;
  const hostClient = {
    async status() {
      calls += 1;
      throw new Error('cannot reach the TUN host');
    },
  };
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile: 'unused',
    hostClient,
  });
  await assert.rejects(service.refresh(), /cannot reach/);
  assert.equal(service._refreshInFlight, null);
  await assert.rejects(service.refresh(), /cannot reach/);
  assert.equal(calls, 2);
});

test('the control server explains a failed tun start', async () => {
  const { createControlServer } = require('../src/ui/server');
  let disconnects = 0;
  const client = {
    state: 'READY',
    streams: new Map(),
    stats: { txBytes: 0, rxBytes: 0 },
    connect() {},
    disconnect() { disconnects += 1; },
  };
  const tun = {
    status: { running: false, pid: null, name: 'FNTunnel', routes: [], lastError: null },
    async start() { throw new Error('tun.routes conflict with local networks: 192.168.1.0/24 overlaps LAN'); },
    async stop() {},
  };
  const control = createControlServer({
    listen: { host: '127.0.0.1', port: 0 },
    config: { entryUrl: 'wss://gw.example.com', path: '/wisp/' },
    client,
    log: { info() {}, debug() {}, warn() {} },
    tun,
    lanCheck: async () => ({ inGatewayLan: false }),
  });
  await control.listen();
  try {
    const base = `http://127.0.0.1:${control.server.address().port}`;
    const res = await fetch(`${base}/api/tun/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.match(body.title, /路由与本机网段冲突/);
    assert.ok(body.hint.length > 0);
    assert.match(body.error, /与本机局域网网段冲突/);
    assert.equal(typeof body.log, 'string');
    assert.equal(disconnects, 1, 'a failed tun start disconnects the gateway');
  } finally {
    await control.close();
  }
});

test('TunHostService.uninstall stops the instance, removes routes, deletes the service, and removes the token file', async (t) => {
  const calls = [];
  const tokenFile = tmpFile(t, 'token.bin', 'tok\n');
  let generatedScript = '';
  const service = new TunHostService({
    config: serviceConfig(),
    socks: { host: '127.0.0.1', port: 1080 },
    tokenFile,
    hostClient: {
      async status() { return { ok: true, version: TUN_HOST_VERSION, running: false, pid: null, routes: [], lastError: null }; },
      async start() { return { ok: true, running: true, pid: 1, routes: [], lastError: null }; },
      async stop() { calls.push(['stop']); return { ok: true, running: false, pid: null, routes: [], lastError: null }; },
    },
    exec: async (file, args) => {
      assert.equal(file, 'powershell.exe');
      assert.ok(args.includes('-File'));
      const scriptPath = args[args.indexOf('-File') + 1];
      generatedScript = fs.readFileSync(scriptPath, 'utf8');
      return { stdout: '', stderr: '' };
    },
  });
  const status = await service.uninstall();
  assert.ok(calls.some((c) => c[0] === 'stop'), 'host stop was called');
  assert.equal(status.running, false);
  assert.deepEqual(status.routes, []);
  assert.equal(service.status.lastError, null);
  assert.ok(!fs.existsSync(tokenFile), 'token file removed');

  // The elevated script must self-elevate, stop and delete the service, kill a
  // stuck host process tree, and idempotently sweep routes via existence-guarded
  // cmdlets. It must NOT run a raw netsh route-delete after the adapter is torn
  // down (that printed a misleading "element not found" in the UAC window), and
  // must not contain the old doubled prefix or unsupported interface-delete.
  assert.doesNotMatch(generatedScript, /netsh\.exe/i, 'uninstall uses silent cmdlet cleanup, not raw netsh');
  assert.doesNotMatch(generatedScript, /interface ipv4 interface ipv4/);
  assert.doesNotMatch(generatedScript, /delete interface/);
  assert.match(generatedScript, /Start-Process -Verb RunAs/);
  assert.match(generatedScript, /Stop-Service \$name -Force/);
  assert.match(generatedScript, /sc\.exe delete \$name/);
  assert.match(generatedScript, /taskkill\.exe \/PID \$hostPid \/T \/F/);
  assert.match(generatedScript, /Get-NetRoute -InterfaceAlias \$iface/);
  assert.match(generatedScript, /Remove-NetRoute -Confirm:\$false/);
  assert.match(generatedScript, /\$iface = 'FNTunnel'/);
});
