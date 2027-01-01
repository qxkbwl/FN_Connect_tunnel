// Verification suite for the fnOS (.fpk) app packaging of the Linux gateway.
// Run with:  npm test            (inside fnos/)
// Packaging checks also run when fnpack is available via FNPACK_BIN or PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APP_ROOT,
  LINUX_DIR,
  syncGateway,
  readManifest,
} from '../scripts/sync-gateway.mjs';

const manifest = readManifest();
const containerName = (() => {
  const compose = readFileSync(join(LINUX_DIR, 'compose.yaml'), 'utf8');
  const match = /^\s*container_name:\s*([^\s#]+)\s*$/m.exec(compose);
  assert.ok(match, 'linux/compose.yaml must declare container_name');
  return match[1];
})();
const composePath = join(APP_ROOT, 'app', 'docker', 'docker-compose.yaml');
const composeText = readFileSync(composePath, 'utf8');
const CMD_SCRIPTS = [
  'main',
  'install_init',
  'install_callback',
  'upgrade_init',
  'upgrade_callback',
  'uninstall_init',
  'uninstall_callback',
  'config_init',
  'config_callback',
];

function bashAvailable() {
  const probe = spawnSync('bash', ['-c', 'exit 0']);
  return probe.status === 0;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  return result;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// WSL filters arbitrary Windows environment variables unless they are listed
// in WSLENV, so pass test settings as inline assignments to bash instead.
function runBash(scriptPath, { vars = {}, prependPath = null, timeout } = {}) {
  const parts = [];
  if (prependPath) parts.push(`PATH=${shellQuote(prependPath)}:"$PATH"`);
  for (const [key, value] of Object.entries(vars)) {
    parts.push(`${key}=${shellQuote(value)}`);
  }
  parts.push(`bash ${shellQuote(scriptPath)}`);
  const options = {};
  if (timeout) options.timeout = timeout;
  return run('bash', ['-c', parts.join(' ')], options);
}

let bashKindCache;
function bashKind() {
  if (bashKindCache !== undefined) return bashKindCache;
  if (!bashAvailable()) {
    bashKindCache = 'none';
    return bashKindCache;
  }
  // WSL only exposes drive letters under /mnt/<drive>; Git Bash under /<drive>.
  const probe = run('bash', [
    '-c',
    'if [ -d /mnt/c ] && command -v wslpath >/dev/null 2>&1; then echo wsl; elif [ -d /c/Windows ]; then echo msys; else echo posix; fi',
  ]);
  bashKindCache = (probe.stdout || '').trim() || 'posix';
  return bashKindCache;
}

/** Convert a Windows absolute path to a path the available bash can open. */
function bashPath(path) {
  const normalized = path.replace(/\\/g, '/');
  const match = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (!match) return normalized;
  const drive = match[1].toLowerCase();
  const kind = bashKind();
  if (kind === 'wsl') return `/mnt/${drive}/${match[2]}`;
  if (kind === 'msys') return `/${drive}/${match[2]}`;
  return normalized;
}

function pngSize(path) {
  const bytes = readFileSync(path);
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${path} must be a PNG`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes: bytes.length };
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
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

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    once(child, 'exit').then(() => true),
    new Promise((resolveWait) => setTimeout(() => resolveWait(false), 3000)),
  ]);
  if (!exited) {
    if (process.platform === 'win32') {
      run('taskkill', ['/pid', String(child.pid), '/t', '/f']);
    } else {
      child.kill('SIGKILL');
    }
    await Promise.race([
      once(child, 'exit'),
      new Promise((resolveWait) => setTimeout(resolveWait, 2000)),
    ]);
  }
}

test('manifest describes an installable fnOS app for the existing gateway', () => {
  for (const field of [
    'appname',
    'version',
    'display_name',
    'desc',
    'source',
    'platform',
    'maintainer',
    'maintainer_url',
    'checkport',
    'ctl_stop',
  ]) {
    assert.ok(manifest[field], `manifest field "${field}" must be set`);
  }
  assert.equal(manifest.appname, containerName, 'appname must match the gateway container name');
  assert.match(manifest.appname, /^[a-z0-9][a-z0-9-]{0,31}$/);
  assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.equal(manifest.source, 'thirdparty');
  assert.equal(manifest.platform, 'all');
  // No fixed host service port: service_port=0 selects the fnOS unified
  // gateway entry instead of a TCP port; the external tunnel port is chosen
  // at first-run setup and 18081 stays loopback-only.
  assert.equal(manifest.service_port, '0');
  assert.equal(manifest.checkport, 'false');
  assert.equal(manifest.ctl_stop, 'true');
  assert.equal(manifest.desktop_uidir, 'ui');
  assert.equal(manifest.desktop_applaunchname, 'fn-tunnel-gateway.main');
  assert.match(manifest.maintainer_url, /^https:\/\//);
  // The fnOS app must never depend on a private image registry or wizard.
  assert.equal(manifest.install_dep_apps, undefined);
  // App Center description must state the free tunnel, FN Connect speed and
  // both client release download pages.
  assert.match(manifest.desc, /免费隧道/);
  assert.match(manifest.desc, /速率取决于 FN Connect 的速率/);
  assert.match(manifest.desc, /Windows 客户端 Release 下载页/);
  assert.match(manifest.desc, /Android App Release 下载页/);
  assert.equal((manifest.desc.match(/https:\/\/github\.com\/qxkbwl\/FN_Connect_tunnel\/releases\/tag\/v1\.1\.0/g) || []).length, 2);
  assert.match(manifest.desc, /首次设置/);
  assert.match(manifest.desc, /默认拒绝全部内网目标/);
  assert.match(manifest.desc, /18081 仅绑定 NAS 本机/);
  assert.match(manifest.desc, /对外网关端口/);
  assert.match(manifest.desc, /卸载重装/);
  assert.match(manifest.desc, /不要将 18081 直接暴露到公网/);
  assert.match(manifest.desc, /点击「打开」进入首次设置页/);
  assert.match(manifest.desc, /飞牛统一网关/);
  assert.equal(manifest.desc.includes('fn-nogipq'), false, 'description must not contain the retired public demo token');
});

test('app entry opens the setup page through the fnOS unified gateway, not a LAN TCP port', () => {
  const uiDir = join(APP_ROOT, 'app', 'ui');
  const uiConfigPath = join(uiDir, 'config');
  assert.ok(existsSync(uiConfigPath), 'app/ui/config must define the fnOS app entry');
  const uiConfig = JSON.parse(readFileSync(uiConfigPath, 'utf8'));
  const entry = uiConfig['.url'][manifest.desktop_applaunchname];
  assert.ok(entry, 'desktop_applaunchname must match an entry in app/ui/config');
  assert.equal(entry.type, 'iframe');
  assert.equal(entry.protocol, '');
  assert.equal(entry.gatewayPrefix, '/app/fn-tunnel-gateway');
  assert.equal(entry.gatewaySocket, 'app.sock');
  assert.equal(entry.url, '/app/fn-tunnel-gateway/');
  assert.equal(entry.allUsers, false, 'entry must be restricted to administrators');
  assert.equal(entry.accessPerm, undefined);
  assert.equal(entry.control.accessPerm, 'readonly');
  assert.equal(entry.port, undefined, 'entry must not expose a LAN TCP port');
  for (const size of [64, 256]) {
    assert.ok(existsSync(join(uiDir, 'images', `icon_${size}.png`)), `app/ui icon_${size}.png must exist`);
  }
  assert.equal(manifest.desktop_uidir, 'ui');
  assert.equal(manifest.service_port, '0');
  assert.equal(manifest.checkport, 'false');
});

test('privilege and resource declarations are valid and minimal', () => {
  const privilege = JSON.parse(readFileSync(join(APP_ROOT, 'config', 'privilege'), 'utf8'));
  assert.equal(privilege.defaults['run-as'], 'package');
  assert.match(privilege.username, /^[a-z_][a-z0-9_-]{0,31}$/);
  assert.match(privilege.groupname, /^[a-z_][a-z0-9_-]{0,31}$/);
  assert.equal(privilege['join-groups'], undefined);
  assert.ok(!/\broot\b/.test(JSON.stringify(privilege.defaults)));

  const resource = JSON.parse(readFileSync(join(APP_ROOT, 'config', 'resource'), 'utf8'));
  assert.equal(resource['docker-project'].projects.length, 1);
  assert.equal(resource['docker-project'].projects[0].name, manifest.appname);
  assert.equal(resource['docker-project'].projects[0].path, 'docker');
  assert.ok(existsSync(join(APP_ROOT, 'app', 'docker', 'docker-compose.yaml')));
  assert.deepEqual(
    resource['data-share'].shares.map((share) => share.name),
    [`${manifest.appname}/config`],
  );
  assert.equal(resource['docker-project'].projects.length, 1, 'no unrelated resources');
});

test('compose keeps the original container identity, host-network listeners and hardening', () => {
  assert.match(composeText, new RegExp(`^\\s*container_name:\\s*${containerName}\\s*$`, 'm'));
  // Uses only the official multi-arch Node image; no unpublished registry image.
  assert.match(composeText, /^\s*image:\s*node:20-alpine\s*$/m);
  assert.match(composeText, /^\s*restart:\s*unless-stopped\s*$/m);
  assert.match(composeText, /^\s*read_only:\s*true\s*$/m);
  assert.match(composeText, /^\s*-\s*ALL\s*$/m);
  assert.match(composeText, /no-new-privileges:true/);
  assert.match(composeText, /^\s*-\s*\/tmp\s*$/m);
  assert.match(composeText, /^\s*user:\s*"\$\{TRIM_UID:-1000\}:\$\{TRIM_GID:-1000\}"\s*$/m);
  assert.match(composeText, /"\$\{TRIM_APPDEST\}\/gateway:\/app:ro"/);
  assert.match(composeText, /"\$\{TRIM_APPDEST\}:\/target:rw"/, 'target root is writable for the unified-gateway socket');
  for (const ro of ['gateway', 'docker', 'ui', 'config']) {
    assert.match(
      composeText,
      new RegExp(`"\\$\\{TRIM_APPDEST\\}\\/${ro}:\\/target\\/${ro}:ro"`),
      `packaged ${ro}/ must stay read-only inside the container`,
    );
  }
  assert.match(composeText, /FN_GATEWAY_SOCKET:\s*\/target\/app\.sock/);
  assert.match(composeText, /FN_GATEWAY_PREFIX:\s*\/app\/fn-tunnel-gateway/);
  assert.match(
    composeText,
    new RegExp(`\\$\\{TRIM_DATA_SHARE_PATHS:-/var/apps/${containerName}/shares/config\\}:/app/config:rw`),
  );
  assert.match(composeText, /command:\s*\["sh",\s*"\/app\/fnos-entrypoint\.sh"\]/);
  assert.match(composeText, /healthcheck:/);
  assert.match(composeText, /http:\/\/127\.0\.0\.1:18081\/healthz/);
  // Two-listener design needs host networking: loopback-only management port
  // 18081 plus a user-selected external tunnel port bound directly on the NAS.
  // No Docker bridge, published-port mapping or custom subnet is declared.
  assert.match(composeText, /^\s*network_mode:\s*host\s*$/m);
  assert.doesNotMatch(composeText, /^\s*ports:\s*$/m, 'host networking must not declare port mappings');
  assert.doesNotMatch(composeText, /^networks:/m, 'host networking must not declare any custom network');
  assert.doesNotMatch(composeText, /trim-default/, 'host networking does not attach to trim-default');
  assert.doesNotMatch(composeText, /^\s*driver:\s*/m, 'must not declare a custom network driver');
  assert.doesNotMatch(composeText, /^\s*ipam:\s*$/m, 'must not declare custom IPAM/subnets');
  assert.doesNotMatch(composeText, /^\s*subnet:\s*/m, 'must not declare custom subnets');
  assert.equal((composeText.match(/^networks:/gm) || []).length, 0, 'no top-level network definitions');
  // Hardening and least privilege: no host sockets or extra capabilities.
  assert.doesNotMatch(composeText, /docker\.sock/);
  assert.doesNotMatch(composeText, /privileged:\s*true/);
  assert.doesNotMatch(composeText, /cap_add:/);
});

test('fnOS package icons have the required sizes and stay under 1 MB', () => {
  const expected = [
    [join(APP_ROOT, 'ICON.PNG'), 64, 64],
    [join(APP_ROOT, 'ICON_256.PNG'), 256, 256],
    [join(APP_ROOT, 'app', 'ui', 'images', 'icon_64.png'), 64, 64],
    [join(APP_ROOT, 'app', 'ui', 'images', 'icon_256.png'), 256, 256],
  ];
  for (const [path, width, height] of expected) {
    assert.ok(existsSync(path), `${path} must exist`);
    const png = pngSize(path);
    assert.equal(png.width, width);
    assert.equal(png.height, height);
    assert.ok(png.bytes <= 1024 * 1024, `${path} must be <= 1024 KB`);
  }
});

test('all fnOS lifecycle scripts exist with LF line endings and a valid shebang', () => {
  for (const name of CMD_SCRIPTS) {
    const path = join(APP_ROOT, 'cmd', name);
    assert.ok(existsSync(path), `cmd/${name} must exist`);
    const bytes = readFileSync(path);
    assert.ok(!bytes.includes(0x0d), `cmd/${name} must use LF line endings`);
    assert.ok(!bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), `cmd/${name} must not have a BOM`);
    assert.ok(bytes.toString('utf8').startsWith('#!/bin/bash\n'), `cmd/${name} must start with #!/bin/bash`);
  }
  for (const [relative, shebang] of [
    ['runtime/fnos-entrypoint.sh', '#!/bin/sh\n'],
  ]) {
    const bytes = readFileSync(join(APP_ROOT, relative));
    assert.ok(!bytes.includes(0x0d), `${relative} must use LF line endings`);
    assert.ok(bytes.toString('utf8').startsWith(shebang), `${relative} must start with ${shebang.trim()}`);
  }
  const mainScript = readFileSync(join(APP_ROOT, 'cmd', 'main'), 'utf8');
  assert.match(mainScript, new RegExp(`CONTAINER_NAME="${containerName}"`));
  assert.match(mainScript, /docker inspect -f '\{\{\.State\.Running\}\}' "\$CONTAINER_NAME"/);
  assert.match(mainScript, /exit 3/);
});

test('lifecycle scripts and entrypoint pass shell syntax checks', (t) => {
  if (!bashAvailable()) {
    t.skip('bash is not available on this machine');
    return;
  }
  for (const name of CMD_SCRIPTS) {
    const result = run('bash', ['-n', bashPath(join(APP_ROOT, 'cmd', name))]);
    assert.equal(result.status, 0, `cmd/${name}: ${result.stderr}`);
  }
  const entry = run('bash', ['-n', bashPath(join(APP_ROOT, 'runtime', 'fnos-entrypoint.sh'))]);
  assert.equal(entry.status, 0, entry.stderr);
});

test('staging copies the untouched gateway runtime and only the public config template', () => {
  const result = syncGateway({ quiet: true });
  assert.ok(result.gatewayDir.endsWith(join('fnos', 'app', 'gateway')));

  const gatewayDir = join(APP_ROOT, 'app', 'gateway');
  for (const relative of [
    'src/server.js',
    'src/wsHandler.js',
    'src/protocol.js',
    'src/acl.js',
    'src/config.js',
    'src/logger.js',
    'src/udpAssociation.js',
    'web/index.html',
    'web/index.js',
    'web/setup.html',
    'web/setup.js',
    'package.json',
    'package-lock.json',
  ]) {
    assert.ok(existsSync(join(gatewayDir, relative)), `staged ${relative} must exist`);
    assert.deepEqual(
      readFileSync(join(gatewayDir, relative)),
      readFileSync(join(LINUX_DIR, relative)),
      `staged ${relative} must be byte-identical to linux/${relative}`,
    );
  }
  assert.deepEqual(
    readdirSync(join(gatewayDir, 'src')).sort(),
    readdirSync(join(LINUX_DIR, 'src')).sort(),
  );
  assert.ok(existsSync(join(gatewayDir, 'node_modules', 'ws', 'package.json')));
  assert.ok(existsSync(join(gatewayDir, 'defaults', 'config.example.json')));

  const stagedExample = JSON.parse(readFileSync(join(gatewayDir, 'defaults', 'config.example.json'), 'utf8'));
  const linuxExample = JSON.parse(readFileSync(join(LINUX_DIR, 'config', 'config.example.json'), 'utf8'));
  assert.deepEqual(stagedExample, linuxExample);
  assert.equal(stagedExample.listen, '127.0.0.1:18081');
  assert.deepEqual(stagedExample.gateway, { port: 0 });
  assert.equal(stagedExample.path, '/wisp/');
  assert.equal(stagedExample.authorization.required, true);
  assert.equal(stagedExample.authorization.deny_by_default, true);
  assert.deepEqual(stagedExample.authorization.devices, [], 'no default device token may ship');
  assert.deepEqual(stagedExample.policy.allowed_targets, [], 'no default broad ACL may ship');
  assert.equal(stagedExample.policy.allow_unsafe_targets, false);
  const stagedExampleText = readFileSync(join(gatewayDir, 'defaults', 'config.example.json'), 'utf8');
  assert.equal(stagedExampleText.includes('fn-nogipq'), false, 'retired public demo token must not ship');
  const stagedConfigSource = readFileSync(join(gatewayDir, 'src', 'config.js'), 'utf8');
  assert.equal(stagedConfigSource.includes('fn-nogipq'), false, 'gateway source must not embed the public demo token literal');

  // Private runtime config must never be staged, packaged or baked in. The
  // empty config/ directory is required as the Docker mount point for
  // /app/config under the read-only /app bind mount and read_only rootfs.
  assert.ok(!existsSync(join(gatewayDir, 'config.json')));
  const mountpoint = join(gatewayDir, 'config');
  assert.ok(existsSync(mountpoint), 'staged gateway/config mount point must exist');
  assert.deepEqual(readdirSync(mountpoint), [], 'staged gateway/config must stay empty');
  assert.deepEqual(
    readFileSync(join(gatewayDir, 'fnos-entrypoint.sh')),
    readFileSync(join(APP_ROOT, 'runtime', 'fnos-entrypoint.sh')),
  );
});

test('install_callback seeds config.json once and never overwrites user edits', (t) => {
  if (!bashAvailable()) {
    t.skip('bash is not available on this machine');
    return;
  }
  const temp = mkdtempSync(join(tmpdir(), 'fnos-install-'));
  try {
    const shareDir = join(temp, 'config-share');
    mkdirSync(shareDir, { recursive: true });
    const script = bashPath(join(APP_ROOT, 'cmd', 'install_callback'));
    // TRIM_UID/TRIM_GID are intentionally absent: non-chown branch.
    const vars = {
      TRIM_APPNAME: manifest.appname,
      TRIM_APPDEST: bashPath(join(APP_ROOT, 'app')),
      TRIM_DATA_SHARE_PATHS: bashPath(shareDir),
    };

    const first = runBash(script, { vars });
    assert.equal(first.status, 0, first.stderr);
    const configPath = join(shareDir, 'config.json');
    assert.ok(existsSync(configPath), 'install_callback must seed config.json');
    assert.deepEqual(
      JSON.parse(readFileSync(configPath, 'utf8')),
      JSON.parse(readFileSync(join(LINUX_DIR, 'config', 'config.example.json'), 'utf8')),
    );
    assert.ok(!readdirSync(shareDir).some((name) => name.startsWith('config.json.tmp')));

    writeFileSync(configPath, '{"custom":true}\n', 'utf8');
    const second = runBash(script, { vars });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(readFileSync(configPath, 'utf8'), '{"custom":true}\n');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('staged gateway runtime serves health, ready and landing endpoints', async () => {
  syncGateway({ quiet: true });
  const temp = mkdtempSync(join(tmpdir(), 'fnos-runtime-'));
  let child;
  try {
    const port = await getFreePort();
    const config = JSON.parse(
      readFileSync(join(APP_ROOT, 'app', 'gateway', 'defaults', 'config.example.json'), 'utf8'),
    );
    config.listen = `127.0.0.1:${port}`;
    config.logging = { level: 'error' };
    const configPath = join(temp, 'config.json');
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    const uiSocket = process.platform === 'win32'
      ? `\\\\.\\pipe\\fnos-ui-test-${process.pid}-${Date.now()}`
      : join(temp, 'app.sock');
    child = spawn(
      process.execPath,
      [join(APP_ROOT, 'app', 'gateway', 'src', 'server.js'), '--config', configPath],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, FN_GATEWAY_SOCKET: uiSocket, FN_GATEWAY_PREFIX: '/app/fn-tunnel-gateway' },
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    const deadline = Date.now() + 15000;
    let healthy = false;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (response.ok) {
          assert.deepEqual(await response.json(), { status: 'ok' });
          healthy = true;
          break;
        }
      } catch {
        // server not up yet
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    }
    assert.ok(healthy, `gateway did not become healthy on port ${port}; stderr: ${stderr}`);
    // Fresh installs ship with no device token and no allowed targets: the
    // gateway must expose the first-run setup page and not report ready yet.
    const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
    assert.equal(ready.status, 503);
    assert.deepEqual(await ready.json(), { status: 'setup_required' });
    const landing = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(landing.status, 200);
    const setupHtml = await landing.text();
    assert.match(setupHtml, /首次安全设置/);
    assert.match(setupHtml, /默认不允许访问任何内网目标/);
    assert.match(setupHtml, /对外网关端口/);
    assert.match(setupHtml, /id="gateway-port"/);
    // The fnOS "open app" entry uses the unified gateway socket and the
    // /app/fn-tunnel-gateway prefix; assets and API calls must stay under that prefix.
    let uiSetup = null;
    const uiDeadline = Date.now() + 8000;
    while (Date.now() < uiDeadline) {
      try {
        uiSetup = await uiRequest(uiSocket, 'GET', '/app/fn-tunnel-gateway/');
        if (uiSetup.status === 200) break;
        uiSetup = null;
      } catch {
        // socket not ready yet
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    }
    assert.ok(uiSetup, 'unified gateway UI socket must serve the app entry');
    assert.equal(uiSetup.status, 200);
    assert.match(uiSetup.body, /首次安全设置/);
    assert.match(uiSetup.body, /<script src="setup\.js"/);
    assert.match(uiSetup.body, /id="tcp-mode"/);
    assert.match(uiSetup.body, /id="udp-mode"/);
    assert.match(uiSetup.body, /<option value="all" selected>全部端口（all）<\/option>/);
    assert.match(uiSetup.body, /id="tcp-custom" hidden/);
    assert.match(uiSetup.body, /id="udp-custom" hidden/);
    const uiAsset = await uiRequest(uiSocket, 'GET', '/app/fn-tunnel-gateway/setup.js');
    assert.equal(uiAsset.status, 200);
    assert.match(uiAsset.body, /fetch\('api\/setup'/);
    const gatewayPort = await getFreePort();
    const setupResponse = await uiRequest(uiSocket, 'POST', '/app/fn-tunnel-gateway/api/setup', {
      headers: { 'Content-Type': 'application/json', Host: 'nas.local', Origin: 'http://nas.local' },
      body: JSON.stringify({
        token: 'fnos-test-private-token-2026-0001',
        gatewayPort,
        targets: '192.168.50.0/24',
        tcpPorts: '443',
        udpPorts: '',
      }),
    });
    assert.equal(setupResponse.status, 200);
    const setupBody = JSON.parse(setupResponse.body);
    assert.equal(setupBody.ok, true);
    assert.equal(setupBody.token, 'fnos-test-private-token-2026-0001');
    assert.deepEqual(setupBody.gateway, { host: '0.0.0.0', port: gatewayPort });
    const readyAfter = await fetch(`http://127.0.0.1:${port}/readyz`);
    assert.deepEqual(await readyAfter.json(), { status: 'ready' });
    const locked = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(locked, /Initial security setup is complete and locked/);
    assert.match(locked, new RegExp(`External tunnel port: <code>${gatewayPort}</code>`));
    const lockedUi = await uiRequest(uiSocket, 'GET', '/app/fn-tunnel-gateway/');
    assert.equal(lockedUi.status, 200);
    assert.match(lockedUi.body, /Initial security setup is complete and locked/);
    assert.match(lockedUi.body, new RegExp(`External tunnel port: <code>${gatewayPort}</code>`));
    assert.match(lockedUi.body, /<script src="index\.js"/);
    // The external listener is live and only serves tunnel upgrades; it must
    // not expose management endpoints.
    const external = await fetch(`http://127.0.0.1:${gatewayPort}/healthz`);
    assert.equal(external.status, 404);
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(saved.listen, `127.0.0.1:${port}`);
    assert.deepEqual(saved.gateway, { port: gatewayPort });
    assert.equal(saved.authorization.devices[0].token, 'fnos-test-private-token-2026-0001');
    assert.deepEqual(saved.policy.allowed_targets, [
      { cidr: '192.168.50.0/24', tcp_ports: [443], udp_ports: [] },
    ]);
    assert.equal(saved.setup.completed, true);
  } finally {
    if (child) await stopChild(child);
    rmSync(temp, { recursive: true, force: true });
  }
});

function installNodeStub(dir, { rejectJson = false } = {}) {
  const binDir = join(dir, 'stub-bin');
  mkdirSync(binDir, { recursive: true });
  const stub = join(binDir, 'node');
  const lines = ['#!/bin/sh', 'echo "$*" >> "$FN_STUB_LOG"'];
  if (rejectJson) lines.push('if [ "$1" = "-e" ]; then exit 1; fi');
  lines.push('exit 0', '');
  writeFileSync(stub, lines.join('\n'), 'utf8');
  run('bash', ['-c', `chmod +x "${bashPath(stub)}"`]);
  return binDir;
}

test('entrypoint seeds config.json and execs node with the container paths', (t) => {
  if (!bashAvailable()) {
    t.skip('bash is not available on this machine');
    return;
  }
  syncGateway({ quiet: true });
  const temp = mkdtempSync(join(tmpdir(), 'fnos-entrypoint-'));
  try {
    const appDir = join(temp, 'app');
    cpSync(join(APP_ROOT, 'app', 'gateway'), appDir, { recursive: true });
    const configDir = join(temp, 'config');
    mkdirSync(configDir, { recursive: true });
    const stubBin = installNodeStub(temp);
    const logPath = join(temp, 'node.log');
    const result = runBash(bashPath(join(APP_ROOT, 'runtime', 'fnos-entrypoint.sh')), {
      prependPath: bashPath(stubBin),
      vars: {
        FN_STUB_LOG: bashPath(logPath),
        FN_APP_DIR: bashPath(appDir),
        FN_CONFIG_DIR: bashPath(configDir),
      },
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /creating .*config\.json/);
    const seeded = join(configDir, 'config.json');
    assert.ok(existsSync(seeded), 'entrypoint must seed config.json when missing');
    assert.deepEqual(
      JSON.parse(readFileSync(seeded, 'utf8')),
      JSON.parse(readFileSync(join(appDir, 'defaults', 'config.example.json'), 'utf8')),
    );
    const calls = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    const expected = `${bashPath(appDir)}/src/server.js --config ${bashPath(seeded)}`;
    assert.equal(calls.at(-1), expected);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('entrypoint reuses an existing user config.json instead of regenerating it (upgrade path)', (t) => {
  if (!bashAvailable()) {
    t.skip('bash is not available on this machine');
    return;
  }
  syncGateway({ quiet: true });
  const temp = mkdtempSync(join(tmpdir(), 'fnos-upgrade-entrypoint-'));
  try {
    const appDir = join(temp, 'new-version-app');
    cpSync(join(APP_ROOT, 'app', 'gateway'), appDir, { recursive: true });
    const configDir = join(temp, 'config-share');
    mkdirSync(configDir, { recursive: true });
    // Simulate an existing user configuration from the previous app version.
    const example = JSON.parse(readFileSync(join(APP_ROOT, 'app', 'gateway', 'defaults', 'config.example.json'), 'utf8'));
    const userConfig = {
      ...example,
      listen: '127.0.0.1:19091',
      logging: { level: 'debug' },
      authorization: { ...example.authorization, devices: [{ device_id: 'dev-upgrade-user', token: 'user-custom-token' }] },
    };
    const configPath = join(configDir, 'config.json');
    const originalBytes = Buffer.from(`${JSON.stringify(userConfig, null, 2)}\n`, 'utf8');
    writeFileSync(configPath, originalBytes);

    const stubBin = installNodeStub(temp);
    const logPath = join(temp, 'node.log');
    const result = runBash(bashPath(join(APP_ROOT, 'runtime', 'fnos-entrypoint.sh')), {
      prependPath: bashPath(stubBin),
      vars: {
        FN_STUB_LOG: bashPath(logPath),
        FN_APP_DIR: bashPath(appDir),
        FN_CONFIG_DIR: bashPath(configDir),
      },
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /creating .*config\.json/, 'must not regenerate an existing config');
    assert.deepEqual(readFileSync(configPath), originalBytes, 'existing config.json must remain byte-identical');
    const calls = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(`${bashPath(appDir)}/src/server.js --config ${bashPath(configPath)}`, calls.at(-1));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('upgrade lifecycle hooks leave existing user config.json untouched', (t) => {
  if (!bashAvailable()) {
    t.skip('bash is not available on this machine');
    return;
  }
  const temp = mkdtempSync(join(tmpdir(), 'fnos-upgrade-hooks-'));
  try {
    const configDir = join(temp, 'config-share');
    mkdirSync(configDir, { recursive: true });
    const userConfig = '{"custom":"keep-me","listen":"0.0.0.0:18081"}\n';
    const configPath = join(configDir, 'config.json');
    writeFileSync(configPath, userConfig, 'utf8');
    const vars = {
      TRIM_APPNAME: manifest.appname,
      TRIM_APPDEST: bashPath(join(APP_ROOT, 'app')),
      TRIM_PKGVAR: bashPath(join(temp, 'var')),
      TRIM_DATA_SHARE_PATHS: bashPath(configDir),
    };
    for (const script of ['upgrade_init', 'upgrade_callback', 'install_callback']) {
      const result = runBash(bashPath(join(APP_ROOT, 'cmd', script)), { vars, timeout: 15000 });
      assert.equal(result.status, 0, `${script}: ${result.stderr}`);
      assert.equal(readFileSync(configPath, 'utf8'), userConfig, `${script} must not rewrite existing config.json`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('uninstall hooks remove persisted config so a reinstall starts at first-run setup', (t) => {
  if (!bashAvailable()) {
    t.skip('bash is not available on this machine');
    return;
  }
  const temp = mkdtempSync(join(tmpdir(), 'fnos-uninstall-'));
  try {
    const shareDir = join(temp, 'config-share');
    mkdirSync(shareDir, { recursive: true });
    const configPath = join(shareDir, 'config.json');
    writeFileSync(configPath, '{"setup":{"completed":true}}\n', 'utf8');
    writeFileSync(join(shareDir, 'unrelated.txt'), 'keep me\n', 'utf8');
    const vars = {
      TRIM_APPNAME: manifest.appname,
      TRIM_DATA_SHARE_PATHS: bashPath(shareDir),
    };
    for (const script of ['uninstall_init', 'uninstall_callback']) {
      const result = runBash(bashPath(join(APP_ROOT, 'cmd', script)), { vars, timeout: 15000 });
      assert.equal(result.status, 0, `${script}: ${result.stderr}`);
      assert.equal(existsSync(configPath), false, `${script} must remove persisted config.json`);
      assert.equal(readFileSync(join(shareDir, 'unrelated.txt'), 'utf8'), 'keep me\n');
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('entrypoint refuses invalid JSON with a readable error', (t) => {
  if (!bashAvailable()) {
    t.skip('bash is not available on this machine');
    return;
  }
  syncGateway({ quiet: true });
  const temp = mkdtempSync(join(tmpdir(), 'fnos-bad-config-'));
  try {
    const configDir = join(temp, 'config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.json'), '{ not json', 'utf8');
    const stubBin = installNodeStub(temp, { rejectJson: true });
    const logPath = join(temp, 'node.log');
    const result = runBash(bashPath(join(APP_ROOT, 'runtime', 'fnos-entrypoint.sh')), {
      prependPath: bashPath(stubBin),
      vars: {
        FN_STUB_LOG: bashPath(logPath),
        FN_APP_DIR: bashPath(join(APP_ROOT, 'app', 'gateway')),
        FN_CONFIG_DIR: bashPath(configDir),
      },
      timeout: 15000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not valid JSON/);
    const calls = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(calls.length, 1, 'gateway must not start when config JSON is invalid');
    assert.match(calls[0], /^-e /);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('entrypoint JSON check expression accepts valid config and rejects broken JSON with real Node', () => {
  syncGateway({ quiet: true });
  const code = "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'))";
  const valid = join(APP_ROOT, 'app', 'gateway', 'defaults', 'config.example.json');
  const validResult = run(process.execPath, ['-e', code, valid]);
  assert.equal(validResult.status, 0, validResult.stderr);

  const temp = mkdtempSync(join(tmpdir(), 'fnos-json-'));
  try {
    const broken = join(temp, 'broken.json');
    writeFileSync(broken, '{ not json', 'utf8');
    const brokenResult = run(process.execPath, ['-e', code, broken]);
    assert.notEqual(brokenResult.status, 0, 'broken JSON must be rejected');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

function findFnpack() {
  if (process.env.FNPACK_BIN && existsSync(process.env.FNPACK_BIN)) return process.env.FNPACK_BIN;
  const names = process.platform === 'win32' ? ['fnpack.exe', 'fnpack.cmd', 'fnpack'] : ['fnpack'];
  const dirs = (process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

test('fnpack builds an .fpk that contains the gateway, UI and lifecycle scripts', (t) => {
  const fnpack = findFnpack();
  if (!fnpack) {
    t.skip('fnpack not found; set FNPACK_BIN to run packaging verification');
    return;
  }
  if (run('tar', ['--version']).status !== 0) {
    t.skip('tar is not available to inspect the fpk');
    return;
  }
  const built = run(process.execPath, [join(APP_ROOT, 'scripts', 'build-fpk.mjs')], {
    cwd: APP_ROOT,
    env: { ...process.env, FNPACK_BIN: fnpack },
  });
  assert.equal(built.status, 0, `build-fpk failed:\n${built.stdout}\n${built.stderr}`);

  const artifact = join(APP_ROOT, 'dist', `${manifest.appname}-${manifest.version}.fpk`);
  assert.ok(existsSync(artifact), 'build-fpk must leave a versioned artifact in fnos/dist');
  assert.ok(!existsSync(join(APP_ROOT, `${manifest.appname}.fpk`)), 'no stray .fpk in fnos root');

  const rootList = run('tar', ['-tf', artifact]);
  assert.equal(rootList.status, 0, rootList.stderr);
  const rootEntries = rootList.stdout.split(/\r?\n/).filter(Boolean);
  for (const required of ['manifest', 'app.tgz', 'ICON.PNG', 'ICON_256.PNG', 'cmd/main', 'cmd/install_init', 'cmd/install_callback', 'config/privilege', 'config/resource']) {
    assert.ok(rootEntries.includes(required), `fpk must contain ${required}`);
  }
  assert.ok(!rootEntries.some((name) => name.includes('gateway/src')), 'gateway source belongs inside app.tgz');

  const packedManifest = run('tar', ['-xOf', artifact, 'manifest']).stdout;
  assert.match(packedManifest, new RegExp(`^appname\\s*=\\s*${manifest.appname}$`, 'm'));
  assert.match(packedManifest, new RegExp(`^version\\s*=\\s*${manifest.version.replace(/\./g, '\\.')}$`, 'm'));
  assert.match(packedManifest, /^service_port\s*=\s*0$/m, 'service_port=0 selects the unified gateway entry, not a fixed TCP port');
  assert.match(packedManifest, /^checkport\s*=\s*false$/m);
  assert.match(packedManifest, /^platform\s*=\s*all$/m);
  assert.match(packedManifest, /^desktop_uidir\s*=\s*ui$/m);
  const packedLaunchLine = packedManifest.split(/\r?\n/).find((line) => line.startsWith('desktop_applaunchname')) || '';
  assert.equal(packedLaunchLine.slice(packedLaunchLine.indexOf('=') + 1).trim(), manifest.desktop_applaunchname);

  const temp = mkdtempSync(join(tmpdir(), 'fnos-fpk-'));
  try {
    assert.equal(run('tar', ['-xf', artifact, '-C', temp]).status, 0);
    const appExtract = join(temp, 'app');
    mkdirSync(appExtract, { recursive: true });
    assert.equal(run('tar', ['-xzf', join(temp, 'app.tgz'), '-C', appExtract]).status, 0);
    for (const required of [
      'docker/docker-compose.yaml',
      'ui/config',
      'ui/images/icon_64.png',
      'ui/images/icon_256.png',
      'gateway/src/server.js',
      'gateway/web/index.html',
      'gateway/web/index.js',
      'gateway/web/setup.html',
      'gateway/web/setup.js',
      'gateway/package.json',
      'gateway/package-lock.json',
      'gateway/node_modules/ws/package.json',
      'gateway/defaults/config.example.json',
      'gateway/fnos-entrypoint.sh',
      'config/privilege',
      'config/resource',
    ]) {
      assert.ok(existsSync(join(appExtract, required)), `app.tgz must contain ${required}`);
    }
    const packedUi = JSON.parse(readFileSync(join(appExtract, 'ui', 'config'), 'utf8'));
    const packedUiEntry = packedUi['.url']['fn-tunnel-gateway.main'];
    assert.equal(packedUiEntry.gatewayPrefix, '/app/fn-tunnel-gateway');
    assert.equal(packedUiEntry.gatewaySocket, 'app.sock');
    assert.equal(packedUiEntry.url, '/app/fn-tunnel-gateway/');
    assert.equal(packedUiEntry.type, 'iframe');
    assert.equal(packedUiEntry.port, undefined);
    assert.ok(!existsSync(join(appExtract, 'gateway', 'config.json')), 'no private config in package');
    assert.ok(existsSync(join(appExtract, 'gateway', 'config')), 'gateway/config mount point dir must be packaged');
    assert.deepEqual(
      readdirSync(join(appExtract, 'gateway', 'config')),
      [],
      'packaged gateway/config must be an empty mount point (no private config)',
    );
    assert.ok(!existsSync(join(appExtract, '.DS_Store')), 'no macOS metadata in package');
    assert.ok(!existsSync(join(temp, 'cmd', '.DS_Store')), 'no macOS metadata in cmd');
    const packedCompose = readFileSync(join(appExtract, 'docker', 'docker-compose.yaml'), 'utf8');
    assert.match(packedCompose, new RegExp(`container_name:\\s*${containerName}`));
    assert.match(packedCompose, /^\s*network_mode:\s*host\s*$/m);
    assert.doesNotMatch(packedCompose, /^\s*ports:\s*$/m);
    assert.match(packedCompose, /FN_GATEWAY_SOCKET:\s*\/target\/app\.sock/);
    assert.match(packedCompose, /"\$\{TRIM_APPDEST\}:\/target:rw"/);
    assert.match(packedCompose, /"\$\{TRIM_APPDEST\}\/gateway:\/target\/gateway:ro"/);
    assert.match(packedCompose, /"\$\{TRIM_APPDEST\}\/docker:\/target\/docker:ro"/);
    const packedEntry = readFileSync(join(appExtract, 'gateway', 'fnos-entrypoint.sh'), 'utf8');
    assert.match(packedEntry, /FN_APP_DIR:-\/app/);
    assert.match(packedEntry, /exec node "\$APP_DIR\/src\/server\.js" --config "\$CONFIG_FILE"/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
