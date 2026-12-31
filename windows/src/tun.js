'use strict';

// Virtual network adapter (TUN) support for the Windows client.
//
// hev-socks5-tunnel (MIT) creates a Wintun adapter and forwards the IP packets
// it carries into our local SOCKS5 listener, so the gateway ACL keeps applying
// to every connection. Only explicitly whitelisted CIDRs are routed into the
// adapter: the tunnel client's own WSS connection and the rest of the internet
// keep using the physical interface.

const { spawn, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// Prefer the actual installed layout when the client runs from
// %LOCALAPPDATA%\FNTunnel; source checkouts keep using their own vendor/bin
// directories for development. The service is registered with these absolute
// paths, so an installed app must never bind it back into a source checkout.
function resolveTunRuntimePaths({
  appRoot = path.join(__dirname, '..'),
  localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  exists = fs.existsSync,
} = {}) {
  const root = path.resolve(appRoot);
  const installedRoot = path.resolve(localAppData, 'FNTunnel');
  const installed = root.toLowerCase() === installedRoot.toLowerCase()
    || (exists(path.join(root, 'node.exe')) && exists(path.join(root, 'src', 'main.js')));
  return {
    installed,
    appRoot: root,
    hostExe: path.join(root, 'bin', 'TunHost.exe'),
    hevDir: path.join(root, 'vendor', 'hev'),
  };
}

const TUN_RUNTIME_PATHS = resolveTunRuntimePaths();
const VENDOR_DIR = TUN_RUNTIME_PATHS.hevDir;
const HEV_EXE = path.join(VENDOR_DIR, 'hev-socks5-tunnel.exe');
const WINTUN_DLL = path.join(VENDOR_DIR, 'wintun.dll');

// The TUN process runs elevated, so its binaries are pinned: a swapped file
// fails closed instead of executing with Administrator rights.
const VENDOR_SHA256 = {
  'hev-socks5-tunnel.exe':
    'E4F3BDBDE1BB7449C31B0C84894BC2C494482B3284A99C021479DBFCF5806578',
  'wintun.dll': 'E5DA8447DC2C320EDC0FC52FA01885C103DE8C118481F683643CACC3220DAFCE',
};

function verifyVendorBinary(file) {
  const expected = VENDOR_SHA256[path.basename(file)];
  if (!expected) throw new Error(`no pinned hash for ${file}`);
  const actual = crypto
    .createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex')
    .toUpperCase();
  if (actual !== expected) {
    throw new Error(
      `refusing to run ${path.basename(file)}: SHA-256 ${actual} does not match pinned ${expected}`,
    );
  }
}

function execFileP(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function assertTunName(name) {
  // Wintun adapter names end up in netsh command lines; keep them to a
  // conservative character set even though we never invoke a shell.
  if (!/^[\w][\w .-]{0,63}$/.test(String(name))) {
    throw new Error(`invalid tun.name: ${JSON.stringify(name)}`);
  }
}

function parseCidr(cidr) {
  const s = String(cidr).trim();
  if (s.includes(' ') || s.split('/').length > 2) {
    throw new Error(`invalid CIDR: ${JSON.stringify(cidr)}`);
  }
  const [addr, lenText] = s.split('/');
  const family = net.isIP(addr);
  if (!family) throw new Error(`invalid CIDR address: ${JSON.stringify(cidr)}`);
  const prefix = Number(lenText);
  const max = family === 6 ? 128 : 32;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) {
    throw new Error(`invalid CIDR prefix: ${JSON.stringify(cidr)}`);
  }
  return { addr, prefix, family };
}

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, part) => (acc * 256 + Number(part)) >>> 0, 0);
}

function ipv4Mask(prefix) {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

// Refuse routes that would capture everything (the design forbids a default
// route) or that overlap one of this machine's own networks, which would make
// local devices unreachable or loop the tunnel's own traffic.
function assertRoutesSafe(routes, interfaces) {
  const checked = routes.map(parseCidr);
  for (const r of checked) {
    if (r.prefix === 0) {
      throw new Error(`tun.routes must not contain a default route: ${r.addr}/${r.prefix}`);
    }
  }
  const local = [];
  for (const [ifName, list] of Object.entries(interfaces || {})) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) {
        local.push({ ifName, address: a.address });
      }
    }
  }
  const conflicts = [];
  for (const r of checked) {
    if (r.family !== 4) continue;
    const mask = ipv4Mask(r.prefix);
    const net = (ipv4ToInt(r.addr) & mask) >>> 0;
    for (const a of local) {
      if (((ipv4ToInt(a.address) & mask) >>> 0) === net) {
        conflicts.push(`${r.addr}/${r.prefix} overlaps ${a.ifName} (${a.address})`);
      }
    }
  }
  if (conflicts.length) {
    throw new Error(`tun.routes conflict with local networks: ${conflicts.join('; ')}`);
  }
  return checked;
}

function assertEntryNotCaptured(routes, entryHost) {
  if (!entryHost || !net.isIPv4(entryHost)) return;
  const entry = ipv4ToInt(entryHost);
  for (const r of routes) {
    const parsed = typeof r === 'string' ? parseCidr(r) : r;
    if (parsed.family !== 4) continue;
    const mask = ipv4Mask(parsed.prefix);
    if (((entry & mask) >>> 0) === ((ipv4ToInt(parsed.addr) & mask) >>> 0)) {
      throw new Error(
        `tun.routes would capture the tunnel entry ${entryHost} (${parsed.addr}/${parsed.prefix})`,
      );
    }
  }
}

function routeArgs(action, cidr, ifName) {
  const { addr, prefix, family } = parseCidr(cidr);
  const v = family === 6 ? 6 : 4;
  // Routes on an interface are on-link: no nexthop is specified, otherwise
  // netsh does not match the stored route for delete.
  return [
    'interface', `ipv${v}`, action, 'route',
    `prefix=${addr}/${prefix}`,
    `interface=${ifName}`,
    'store=active',
  ];
}

function yamlString(value) {
  const s = String(value);
  if (/^[\w.:-]+$/.test(s) && !s.includes(': ')) return s;
  return `'${s.replace(/'/g, "''")}'`;
}

const LOG_LEVELS = new Set(['error', 'warn', 'info', 'debug', 'trace']);

function buildHevConfig({
  name = 'FNTunnel',
  mtu = 1500,
  ipv4 = '198.51.100.1',
  ipv6 = 'fc00::1',
  socksHost = '127.0.0.1',
  socksPort = 1080,
  logLevel = 'warn',
} = {}) {
  assertTunName(name);
  if (!Number.isInteger(mtu) || mtu < 1280 || mtu > 9000) {
    throw new Error(`invalid tun.mtu: ${mtu}`);
  }
  if (!net.isIPv4(ipv4)) throw new Error(`invalid tun.ipv4: ${ipv4}`);
  if (ipv6 && !net.isIPv6(ipv6)) throw new Error(`invalid tun.ipv6: ${ipv6}`);
  if (!net.isIP(socksHost)) throw new Error(`invalid socks host: ${socksHost}`);
  if (!Number.isInteger(socksPort) || socksPort < 1 || socksPort > 65535) {
    throw new Error(`invalid socks port: ${socksPort}`);
  }
  if (!LOG_LEVELS.has(logLevel)) {
    throw new Error(`invalid misc.log-level: ${JSON.stringify(logLevel)}`);
  }
  const lines = [
    'tunnel:',
    `  name: ${yamlString(name)}`,
    `  mtu: ${mtu}`,
    '  multi-queue: false',
    `  ipv4: ${ipv4}`,
  ];
  if (ipv6) lines.push(`  ipv6: '${ipv6}'`);
  lines.push(
    "  icmp: 'off'",
    '',
    'socks5:',
    `  address: ${yamlString(socksHost)}`,
    `  port: ${socksPort}`,
    '  domain-address-type: unspec',
    "  udp: 'udp'",
    '',
    'misc:',
    `  log-level: ${yamlString(logLevel)}`,
  );
  return lines.join('\n') + '\n';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class TunService {
  constructor({ config, socks, log, entryHost = '', exec = execFileP, spawnFn = spawn }) {
    this.config = config;
    this.socks = socks;
    this.log = log;
    this.entryHost = entryHost;
    this._exec = exec;
    this._spawn = spawnFn;
    this._child = null;
    this._configPath = null;
    this._addedRoutes = [];
    this._lastError = null;
    // Serializes start/stop so two transitions can never both own the adapter.
    this._transition = Promise.resolve();
  }

  _run(fn) {
    const next = this._transition.then(fn, fn);
    this._transition = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  get status() {
    const running = Boolean(this._child && this._child.exitCode === null);
    return {
      running,
      pid: running ? this._child.pid : null,
      name: this.config.name,
      routes: [...this._addedRoutes],
      lastError: this._lastError,
    };
  }

  async _isAdmin() {
    try {
      await this._exec('net', ['session']);
      return true;
    } catch {
      return false;
    }
  }

  async _waitForInterface(name, { attempts = 20, delayMs = 500 } = {}) {
    for (let i = 0; i < attempts; i++) {
      try {
        // netsh exits 0 with empty output for an interface that does not exist
        // yet, so an actual IPv4 address is the readiness signal.
        const { stdout } = await this._exec('netsh', ['interface', 'ipv4', 'show', 'addresses', name]);
        if (/\b\d{1,3}(\.\d{1,3}){3}\b/.test(String(stdout || ''))) return;
      } catch {}
      await sleep(delayMs);
    }
    throw new Error(`TUN interface "${name}" did not appear`);
  }

  async start() {
    return this._run(() => this._start());
  }

  // At app launch the direct mode may only start when already elevated: it
  // cannot prompt for UAC on its own, and an unattended launch must not hang
  // on an elevation dialog. Non-admin launches stay idle until the user starts
  // the client explicitly as Administrator and uses the switch.
  async autoStart() {
    if (process.platform !== 'win32') return this.status;
    if (!(await this._isAdmin())) return this.status;
    return this.start();
  }

  async stop() {
    return this._run(() => this._stop());
  }

  async _start() {
    if (this._child) return this.status;
    if (process.platform !== 'win32') {
      throw new Error('TUN is only supported on Windows');
    }
    if (!(await this._isAdmin())) {
      throw new Error('TUN requires Administrator privileges');
    }
    const routes = assertRoutesSafe(this.config.routes || [], os.networkInterfaces());
    assertEntryNotCaptured(routes, this.entryHost);
    const hevConfig = buildHevConfig({
      name: this.config.name,
      mtu: this.config.mtu,
      ipv4: this.config.ipv4,
      ipv6: this.config.ipv6,
      socksHost: this.socks.host,
      socksPort: this.socks.port,
      logLevel: this.config.logLevel || 'info',
    });
    this._configPath = path.join(
      os.tmpdir(),
      `fn-tunnel-hev-${process.pid}-${Date.now()}.yml`,
    );
    fs.writeFileSync(this._configPath, hevConfig, { mode: 0o600 });

    // Re-check right before spawning: pinning detects tampering, but only a
    // VENDOR_DIR that is not writable by lower-privileged users closes the
    // race between this check and CreateProcess.
    try {
      for (const file of [HEV_EXE, WINTUN_DLL]) {
        if (!fs.existsSync(file)) {
          throw new Error(`missing ${path.basename(file)} in ${VENDOR_DIR}`);
        }
        verifyVendorBinary(file);
      }
    } catch (err) {
      try {
        fs.unlinkSync(this._configPath);
      } catch {}
      this._configPath = null;
      throw err;
    }

    const child = this._spawn(HEV_EXE, [this._configPath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this._child = child;
    this._lastError = null;
    child.stdout?.on('data', (d) => this.log?.debug('tun.stdout', { line: String(d).trim() }));
    child.stderr?.on('data', (d) => this.log?.warn('tun.stderr', { line: String(d).trim() }));
    child.once('exit', (code) => {
      this.log?.warn('tun.exit', { code });
      // stop() already owns cleanup once it nulls _child; otherwise release the
      // process reference, routes and temp config so nothing is left behind.
      this._releaseChild(child);
    });
    child.once('error', (err) => {
      if (this._child !== child) return;
      this._lastError = err.message;
      this.log?.warn('tun.spawn_error', { error: err.message });
      this._releaseChild(child);
    });

    try {
      await this._waitForInterface(this.config.name);
      if (this._child !== child) {
        throw new Error(this._lastError || 'TUN process exited before it was ready');
      }
      for (const r of routes) {
        await this._exec('netsh', routeArgs('add', `${r.addr}/${r.prefix}`, this.config.name));
        this._addedRoutes.push(`${r.addr}/${r.prefix}`);
        if (this._child !== child) {
          throw new Error(this._lastError || 'TUN process exited before it was ready');
        }
      }
    } catch (err) {
      if (!this._lastError) this._lastError = err.message;
      const failure = this._lastError === err.message ? err : new Error(this._lastError);
      await this._stop();
      throw failure;
    }
    this.log?.info('tun.started', { name: this.config.name, routes: this._addedRoutes });
    return this.status;
  }

  _releaseChild(child) {
    if (this._child !== child) return;
    this._child = null;
    const routes = this._addedRoutes.splice(0);
    const configPath = this._configPath;
    this._configPath = null;
    void this._run(() => this._cleanupArtifacts(routes, configPath));
  }

  async _cleanupArtifacts(routes, configPath) {
    await this._deleteRoutes(routes);
    if (configPath) {
      try {
        fs.unlinkSync(configPath);
      } catch {}
    }
  }

  async _removeRoutes() {
    await this._deleteRoutes(this._addedRoutes.splice(0));
  }

  async _deleteRoutes(routes) {
    const ifName = this.config.name;
    for (const cidr of routes.reverse()) {
      try {
        await this._exec('netsh', routeArgs('delete', cidr, ifName));
      } catch (err) {
        this.log?.warn('tun.route_cleanup_failed', { cidr, error: err.message });
      }
    }
  }

  async _stop() {
    const child = this._child;
    this._child = null;
    if (child) {
      try {
        child.kill();
      } catch {}
    }
    await this._removeRoutes();
    if (this._configPath) {
      try {
        fs.unlinkSync(this._configPath);
      } catch {}
      this._configPath = null;
    }
    return this.status;
  }
}

// Privileged host: TunHost.exe runs as the FNTunnelTun Windows service and is
// installed once with a single UAC prompt from the web UI. Afterwards the
// unprivileged client drives it over loopback TCP with a per-user token.

const TUN_HOST_PORT = 18091;
const TUN_HOST_SERVICE = 'FNTunnelTun';
// Must match TunHost.HostVersion in native/TunHost/Program.cs.
const TUN_HOST_VERSION = '4';
const TUN_HOST_EXE = TUN_RUNTIME_PATHS.hostExe;
const TUN_HOST_LOG = path.join(
  process.env.ProgramData || 'C:\\ProgramData',
  'FNTunnel',
  'tunhost.log',
);

// Windows service creation pins the absolute executable path. `sc qc` exposes
// that path without elevation, so an installed client can detect a service
// left behind by an old source checkout before deciding whether to start it.
function parseServiceExecutable(output) {
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = line.match(/"([^"]+\.exe)"\s+service(?:\s|$)/i);
    if (match) return match[1];
  }
  return '';
}

async function queryServiceExecutable(service, exec = execFileP) {
  try {
    const { stdout } = await exec('sc.exe', ['qc', service]);
    return parseServiceExecutable(stdout);
  } catch {
    return '';
  }
}

function sameExecutablePath(a, b) {
  const normalize = (value) => {
    let s = String(value || '').trim().replace(/^"+|"+$/g, '').replace(/\//g, '\\');
    while (s.length > 1 && s.endsWith('\\')) s = s.slice(0, -1);
    return s.toLowerCase();
  };
  const left = normalize(a);
  return Boolean(left) && left === normalize(b);
}

// Turn a raw failure into something the UI can explain: a short title, a
// hint about what to do about it, and a localized summary. The raw text stays
// available as rawDetail for diagnostics/logging and is never shown in the UI.
function classifyTunError(err) {
  const raw = (err && err.message) || String(err);
  const cases = [
    {
      match: /UAC|管理员权限|需要管理员权限/i,
      title: '没有获得管理员权限',
      detail: '管理员权限确认未通过。',
      hint: '在「启动虚拟网卡」时弹出的 UAC 对话框里点击「是」。'
        + '如果点了「否」或直接关掉，这里就会失败。',
    },
    {
      match: /TUN host is not set up yet|missing token file/i,
      title: 'TUN 服务还没有安装',
      detail: '本机尚未安装 TUN 服务，或缺少服务令牌文件。',
      hint: '点击「启动虚拟网卡」完成一次管理员授权安装，之后就不再需要提权。',
    },
    {
      match: /cannot reach the TUN host|closed the connection|ECONNREFUSED/i,
      title: '连不上本机的 TUN 服务',
      detail: '无法连接本机的 TUN 服务。',
      hint: '服务可能已经停止或被删除。'
        + '用管理员 PowerShell 执行：sc.exe query FNTunnelTun 查看状态。',
    },
    {
      match: /SHA-256 mismatch|no pinned hash|refusing to run/i,
      title: '组件完整性校验失败',
      detail: 'TUN 组件完整性校验未通过。',
      hint: 'hev-socks5-tunnel.exe 或 wintun.dll 与发布版本不一致，'
        + '出于安全考虑拒绝以管理员权限运行。请重新安装完整程序包。',
    },
    {
      match: /hev exited before the TUN interface appeared|did not appear/i,
      title: '虚拟网卡没有出现',
      detail: '虚拟网卡未能创建。',
      hint: 'hev-socks5-tunnel 启动了但没能创建 Wintun 网卡。'
        + '常见原因：系统缺少 Wintun 驱动、或被安全软件拦截。'
        + '详见 %ProgramData%\\FNTunnel\\tunhost.log。',
    },
    {
      match: /netsh failed/i,
      title: '添加路由失败',
      detail: '添加或清理路由时系统返回失败。',
      hint: 'Windows 拒绝了 netsh 的路由命令。'
        + '常见原因：路由已存在、缺少管理员权限，或路由与本机网段冲突。',
    },
    {
      match: /conflict with local networks/i,
      title: '路由与本机网段冲突',
      detail: '分流路由与本机局域网网段冲突。',
      hint: 'tun.routes 里的网段和本机正在使用的局域网重叠，'
        + '把流量引进虚拟网卡会导致本机自己失联。请在 config.json 里换一个不冲突的网段。',
    },
    {
      match: /capture the tunnel entry/i,
      title: '路由会把隧道入口也包进去',
      detail: '分流路由覆盖了隧道入口网段。',
      hint: 'tun.routes 覆盖了隧道入口所在网段，隧道会把自己绕进死循环。'
        + '请排除入口所在的网段。',
    },
    {
      match: /must not contain a default route/i,
      title: '不允许默认路由',
      detail: '分流路由包含默认路由 0.0.0.0/0。',
      hint: 'tun.routes 里不能写 0.0.0.0/0，'
        + '否则全机流量都会走隧道。只能填需要走隧道的具体网段。',
    },
    {
      match: /requires Administrator|requires administrator/i,
      title: '需要管理员权限',
      detail: '当前模式需要管理员权限。',
      hint: '直接模式下虚拟网卡必须在管理员权限下运行。'
        + '请改用 host 模式（config.json 里 tun.mode 设为 host），由常驻服务代为提权。',
    },
    {
      match: /socks5 must be listening|TUN requires/i,
      title: 'SOCKS5 没有在监听',
      detail: '本机 SOCKS5 代理未在监听。',
      hint: '虚拟网卡依赖本机 127.0.0.1:1080 的 SOCKS5 转发。'
        + '请确认 config.json 里 socks5.enabled 为 true 且端口未被占用。',
    },
    {
      match: /TUN host installation failed/i,
      title: '安装 TUN 服务失败',
      detail: '安装 TUN 服务失败。',
      hint: '提权后的安装脚本执行出错。'
        + '请用管理员 PowerShell 手动执行安装命令，或查看 %ProgramData%\\FNTunnel\\tunhost.log。',
    },
    {
      match: /TUN host is running an old version/i,
      title: 'TUN 服务是旧版本',
      detail: 'TUN 服务版本过旧。',
      hint: '正在运行的 FNTunnelTun 服务还是旧程序。'
        + '请重新安装本程序，然后在管理员 PowerShell 里执行：'
        + 'sc.exe stop FNTunnelTun; sc.exe start FNTunnelTun。'
        + '如果提示文件被占用，重启电脑后会自动生效。',
    },
    {
      match: /TUN host service did not come up/i,
      title: 'TUN 服务启动后没有响应',
      detail: 'TUN 服务安装后没有响应。',
      hint: '服务已安装但在 10 秒内没有在 127.0.0.1:18091 上应答。'
        + '请查看 %ProgramData%\\FNTunnel\\tunhost.log 和事件查看器中的 FNTunnelTun 日志。',
    },
  ];
  const hit = cases.find((c) => c.match.test(raw));
  return {
    title: hit ? hit.title : '虚拟网卡启动失败',
    hint: hit
      ? hit.hint
      : '请查看 %ProgramData%\\FNTunnel\\tunhost.log 获取详细信息。',
    detail: hit ? hit.detail : '虚拟网卡启动失败，详细信息已写入 TUN 服务日志。',
    rawDetail: raw,
  };
}

// Tail of the privileged host's log, so a failure can be diagnosed from the
// UI without opening a console. The service log can grow indefinitely, so read
// only a bounded tail instead of loading the whole file into memory.
const TUN_HOST_LOG_TAIL_BYTES = 64 * 1024;

function readTunHostLog(maxLines = 40, logPath = TUN_HOST_LOG) {
  let fd;
  try {
    fd = fs.openSync(logPath, 'r');
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - TUN_HOST_LOG_TAIL_BYTES);
    const length = size - start;
    const buf = Buffer.alloc(length);
    const read = length > 0 ? fs.readSync(fd, buf, 0, length, start) : 0;
    let text = buf.subarray(0, read).toString('utf8');
    if (start > 0) {
      // The tail may begin mid-line; drop that partial first line.
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const limit = Math.max(0, Number(maxLines) || 0);
    if (limit === 0) return '';
    return lines.slice(-limit).join('\n');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function installScript({ exe = TUN_HOST_EXE, tokenFile, hevDir = VENDOR_DIR, port = TUN_HOST_PORT, service = TUN_HOST_SERVICE } = {}) {
  return [
    "$ErrorActionPreference = 'Stop'",
    'if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {',
    "  $p = Start-Process -Verb RunAs -Wait -PassThru -FilePath powershell.exe -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File', $PSCommandPath)",
    '  exit $p.ExitCode',
    '}',
    `$name = ${psQuote(service)}`,
    `$bin = '"' + ${psQuote(exe)} + '" service --token-file "' + ${psQuote(tokenFile)} + '" --hev-dir "' + ${psQuote(hevDir)} + '" --port ${Number(port)}'`,
    '$svc = Get-Service -Name $name -ErrorAction SilentlyContinue',
    'if ($svc) {',
    '  # A running service keeps its old image (and maybe an old install path),',
    '  # so an update has to recreate it instead of just starting it.',
    "  if ($svc.Status -ne 'Stopped') { Stop-Service $name -Force }",
    '  & sc.exe delete $name | Out-Null',
    '  Start-Sleep -Milliseconds 500',
    '}',
    "New-Service -Name $name -BinaryPathName $bin -StartupType Automatic -DisplayName 'FN Tunnel TUN Host' | Out-Null",
    'Start-Service $name',
  ].join('\r\n') + '\r\n';
}

function uninstallScript({ service = TUN_HOST_SERVICE, iface = 'FNTunnel' } = {}) {
  return [
    "$ErrorActionPreference = 'Continue'",
    'if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {',
    "  $p = Start-Process -Verb RunAs -Wait -PassThru -FilePath powershell.exe -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File', $PSCommandPath)",
    '  exit $p.ExitCode',
    '}',
    `$name = ${psQuote(service)}`,
    `$iface = ${psQuote(iface)}`,
    '$svc = Get-Service -Name $name -ErrorAction SilentlyContinue',
    'if ($svc) {',
    '  $hostPid = (Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq $name } | Select-Object -First 1 -ExpandProperty ProcessId)',
    "  if ($svc.Status -ne 'Stopped') {",
    '    Stop-Service $name -Force -ErrorAction SilentlyContinue',
    '    for ($i = 0; $i -lt 16; $i++) {',
    '      Start-Sleep -Milliseconds 500',
    '      $s = Get-Service -Name $name -ErrorAction SilentlyContinue',
    "      if (-not $s -or $s.Status -eq 'Stopped') { break }",
    '    }',
    '  }',
    '  if ($hostPid -and $hostPid -gt 0) {',
    '    $alive = Get-Process -Id $hostPid -ErrorAction SilentlyContinue',
    '    if ($alive) { & taskkill.exe /PID $hostPid /T /F | Out-Null }',
    '  }',
    '  & sc.exe delete $name | Out-Null',
    '}',
    '# The Wintun adapter and its active-store routes are reclaimed with the',
    '# hev/TunHost process; this only sweeps routes that somehow lingered. It is',
    '# existence-guarded and silent, so an already-gone adapter is not an error.',
    'Get-NetRoute -InterfaceAlias $iface -AddressFamily IPv4 -ErrorAction SilentlyContinue |',
    '  Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue',
    'Get-NetRoute -InterfaceAlias $iface -AddressFamily IPv6 -ErrorAction SilentlyContinue |',
    '  Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue',
  ].join('\r\n') + '\r\n';
}

class TunHostClient {
  constructor({ port = TUN_HOST_PORT, tokenFile, timeoutMs = 15000 }) {
    this.port = port;
    this.tokenFile = tokenFile;
    this.timeoutMs = timeoutMs;
  }

  request(payload, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      let token;
      try {
        token = fs.readFileSync(this.tokenFile, 'utf8').trim();
      } catch {
        reject(new Error('TUN host is not set up yet (missing token file)'));
        return;
      }
      const sock = net.connect({ host: '127.0.0.1', port: this.port });
      const MAX_RESPONSE_BYTES = 1024 * 1024;
      let buf = '';
      let authed = false;
      let done = false;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sock.destroy();
        if (err) reject(err);
        else resolve(value);
      };
      const timer = setTimeout(() => finish(new Error('TUN host did not answer')), timeoutMs);
      sock.on('connect', () => sock.write(JSON.stringify({ token }) + '\n'));
      sock.on('data', (chunk) => {
        if (done) return;
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          if (idx > MAX_RESPONSE_BYTES) {
            finish(new Error('TUN host response too large'));
            return;
          }
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            finish(new Error('TUN host sent invalid JSON'));
            return;
          }
          if (!authed) {
            if (!msg.ok) {
              finish(new Error('TUN host rejected the token'));
              return;
            }
            authed = true;
            sock.write(JSON.stringify(payload) + '\n');
            continue;
          }
          if (msg.ok === false) {
            finish(new Error(msg.error || 'TUN host error'));
            return;
          }
          finish(null, msg);
          return;
        }
        if (buf.length > MAX_RESPONSE_BYTES) {
          finish(new Error('TUN host response too large'));
        }
      });
      sock.on('error', (err) => finish(new Error(`cannot reach the TUN host: ${err.message}`)));
      sock.on('close', () => finish(new Error('TUN host closed the connection')));
    });
  }

  async ping(timeoutMs = 3000) {
    try {
      const r = await this.request({ cmd: 'status' }, timeoutMs);
      return Boolean(r && r.ok);
    } catch {
      return false;
    }
  }

  status() { return this.request({ cmd: 'status' }); }
  start(params) { return this.request({ cmd: 'start', ...params }, 60000); }
  stop() { return this.request({ cmd: 'stop' }, 30000); }
}

class TunHostService {
  constructor({
    config,
    socks,
    log,
    entryHost = '',
    tokenFile,
    port = TUN_HOST_PORT,
    hostClient = null,
    exec = execFileP,
    exePath = TUN_HOST_EXE,
    hevDir = VENDOR_DIR,
    service = TUN_HOST_SERVICE,
    checkServicePath = null,
  }) {
    this.config = config;
    this.socks = socks;
    this.log = log;
    this.entryHost = entryHost;
    this.tokenFile = tokenFile;
    this.port = port;
    this.service = service;
    this.exePath = exePath;
    this.hevDir = hevDir;
    this._exec = exec;
    this._checkServicePath = checkServicePath || (async (host = null) => {
      // Newer hosts can report their own image path directly; the shipped
      // protocol-4 host does not, so fall back to the service manager.
      if (host && typeof host.imagePath === 'string' && host.imagePath) {
        return sameExecutablePath(host.imagePath, this.exePath);
      }
      const actual = await queryServiceExecutable(this.service, this._exec);
      // If the service manager cannot be queried, do not force a UAC reinstall
      // on every start; the explicit reset below still fixes a known mismatch.
      return actual ? sameExecutablePath(actual, this.exePath) : true;
    });
    this._host = hostClient || new TunHostClient({ port, tokenFile });
    this._refreshInFlight = null;
    this._status = {
      running: false,
      pid: null,
      name: config.name,
      routes: [],
      lastError: null,
    };
  }

  get status() {
    return { ...this._status, name: this.config.name };
  }

  _apply(reply) {
    this._status = {
      ...this._status,
      running: Boolean(reply.running),
      pid: reply.pid || null,
      routes: Array.isArray(reply.routes) ? reply.routes : [],
      lastError: reply.lastError || null,
    };
    return this.status;
  }

  async start({ allowInstall = true } = {}) {
    const routes = assertRoutesSafe(this.config.routes || [], os.networkInterfaces());
    assertEntryNotCaptured(routes, this.entryHost);
    if (allowInstall) await this._ensureHost();
    const routeList = routes.map((r) => `${r.addr}/${r.prefix}`);
    this.log?.info('tun.request', {
      name: this.config.name,
      ipv4: this.config.ipv4,
      socks: `${this.socks.host}:${this.socks.port}`,
      routes: routeList,
      logLevel: this.config.logLevel || 'info',
    });
    const reply = await this._host.start({
      name: this.config.name,
      mtu: this.config.mtu,
      ipv4: this.config.ipv4,
      ipv6: this.config.ipv6,
      socksHost: this.socks.host,
      socksPort: this.socks.port,
      routes: routeList,
      logLevel: this.config.logLevel || 'info',
    });
    this.log?.info('tun.started', { name: this.config.name, routes: routeList });
    return this._apply(reply);
  }

  // Live status from the privileged host, so a hev process that died after
  // startup surfaces as running=false instead of a cached "started". Concurrent
  // polls share one request so a slow host cannot accumulate sockets.
  refresh() {
    if (this._refreshInFlight) return this._refreshInFlight;
    const pending = this._host.status()
      .then((reply) => this._apply(reply))
      .finally(() => {
        if (this._refreshInFlight === pending) this._refreshInFlight = null;
      });
    this._refreshInFlight = pending;
    return pending;
  }

  // At app launch: only start when the service is already installed, so a
  // fresh install still waits for the explicit button (one UAC prompt).
  async autoStart() {
    const host = await this._host.status().catch(() => null);
    // A stale host must not pop UAC on every launch; the explicit start does
    // the repair instead.
    if (!host) return this.status;
    if (host.version !== TUN_HOST_VERSION) {
      this._status = {
        ...this._status,
        lastError: 'TUN 服务是旧版本，点击「启动虚拟网卡」会自动更新后再启动。',
      };
      return this.status;
    }
    let pathMatches = false;
    try {
      pathMatches = await this._checkServicePath(host);
    } catch (err) {
      this.log?.warn('tun.host_path_check_failed', { error: err.message });
    }
    if (!pathMatches) {
      this._status = {
        ...this._status,
        lastError: 'TUN 服务仍指向旧的安装路径，点击「启动虚拟网卡」会重新绑定到当前安装目录（需要管理员权限）。',
      };
      return this.status;
    }
    // Never take the install/elevation path from autoStart: if the service
    // disappears between the probe and the request, simply stay idle.
    return this.start({ allowInstall: false });
  }

  async stop() {
    try {
      return this._apply(await this._host.stop());
    } catch (err) {
      this._status = { ...this._status, running: false, pid: null, lastError: err.message };
      return this.status;
    }
  }

  // Remove the whole TUN install. The unprivileged host stop kills hev, which
  // reclaims the ephemeral Wintun adapter and its active routes; one elevated
  // script then stops/deletes the FNTunnelTun service, kills a stuck host
  // process tree, and idempotently sweeps leftover routes. Finally the local
  // token file is removed. A route/adapter that is already gone is silent, so
  // the UAC window never shows a misleading "element not found".
  async uninstall() {
    try { await this.stop(); } catch {}

    const script = uninstallScript({ service: this.service, iface: this.config.name });
    await this._runAdminScript(script);

    if (this.tokenFile) {
      try { fs.unlinkSync(this.tokenFile); } catch {}
    }
    this._status = { ...this._status, running: false, pid: null, routes: [], lastError: null };
    return this.status;
  }

  async _runAdminScript(content) {
    const scriptPath = path.join(os.tmpdir(), `fn-tunnel-tunhost-admin-${process.pid}.ps1`);
    fs.writeFileSync(scriptPath, content);
    try {
      await this._exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath]);
    } finally {
      try { fs.unlinkSync(scriptPath); } catch {}
    }
  }

  async _ensureHost() {
    const current = await this._host.status().catch(() => null);
    if (current && current.version === TUN_HOST_VERSION) {
      let pathMatches = true;
      try {
        pathMatches = await this._checkServicePath(current);
      } catch (err) {
        pathMatches = false;
        this.log?.warn('tun.host_path_check_failed', { error: err.message });
      }
      if (pathMatches) return;
      this.log?.info('tun.host_rebind', { service: this.service, exe: this.exePath });
    }
    if (!fs.existsSync(this.tokenFile)) {
      fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
      fs.writeFileSync(this.tokenFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    }
    const scriptPath = path.join(os.tmpdir(), `fn-tunnel-tunhost-install-${process.pid}.ps1`);
    fs.writeFileSync(
      scriptPath,
      installScript({ exe: this.exePath, tokenFile: this.tokenFile, hevDir: this.hevDir, port: this.port, service: this.service }),
    );
    try {
      await this._exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath]);
    } catch (err) {
      const detail = `${err.stderr || ''} ${err.message || ''}`;
      if (/canceled|cancelled|取消|1223/i.test(detail)) {
        throw new Error('需要管理员权限：请在 UAC 弹窗中点击“是”以安装 TUN 服务');
      }
      throw new Error(`TUN host installation failed: ${detail.trim()}`);
    } finally {
      try {
        fs.unlinkSync(scriptPath);
      } catch {}
    }
    let latest = null;
    for (let i = 0; i < 20; i++) {
      latest = await this._host.status().catch(() => null);
      if (latest && latest.version === TUN_HOST_VERSION) return;
      await sleep(500);
    }
    if (latest) {
      throw new Error(
        `TUN host is running an old version (${latest.version || 'unknown'}); expected ${TUN_HOST_VERSION}. `
        + 'Reinstall the app, then restart the TUN service.',
      );
    }
    throw new Error('TUN host service did not come up after installation');
  }
}

module.exports = {
  HEV_EXE,
  WINTUN_DLL,
  TUN_HOST_EXE,
  TUN_HOST_PORT,
  TUN_HOST_SERVICE,
  TUN_HOST_VERSION,
  TUN_RUNTIME_PATHS,
  assertEntryNotCaptured,
  assertRoutesSafe,
  buildHevConfig,
  classifyTunError,
  installScript,
  parseServiceExecutable,
  parseCidr,
  queryServiceExecutable,
  readTunHostLog,
  resolveTunRuntimePaths,
  routeArgs,
  sameExecutablePath,
  TunHostClient,
  TunHostService,
  TunService,
  uninstallScript,
  verifyVendorBinary,
};
