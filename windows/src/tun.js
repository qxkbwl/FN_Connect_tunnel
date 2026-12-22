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

const VENDOR_DIR = path.join(__dirname, '..', 'vendor', 'hev');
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
  const nexthop = family === 6 ? '::' : '0.0.0.0';
  return [
    'interface', `ipv${v}`, action, 'route',
    `prefix=${addr}/${prefix}`,
    `interface=${ifName}`,
    `nexthop=${nexthop}`,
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
  ipv4 = '198.18.0.1',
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
        await this._exec('netsh', ['interface', 'ipv4', 'show', 'addresses', name]);
        return;
      } catch {
        await sleep(delayMs);
      }
    }
    throw new Error(`TUN interface "${name}" did not appear`);
  }

  async start() {
    return this._run(() => this._start());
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
      logLevel: this.config.logLevel || 'warn',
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
      if (this._child !== child) return; // stop() or a newer child owns cleanup
      this._child = null;
      const routes = this._addedRoutes.splice(0);
      void this._run(() => this._deleteRoutes(routes));
    });
    child.once('error', (err) => {
      if (this._child !== child) return;
      this._lastError = err.message;
      this.log?.warn('tun.spawn_error', { error: err.message });
    });

    try {
      await this._waitForInterface(this.config.name);
      for (const r of routes) {
        await this._exec('netsh', routeArgs('add', `${r.addr}/${r.prefix}`, this.config.name));
        this._addedRoutes.push(`${r.addr}/${r.prefix}`);
      }
    } catch (err) {
      this._lastError = err.message;
      await this._stop();
      throw err;
    }
    this.log?.info('tun.started', { name: this.config.name, routes: this._addedRoutes });
    return this.status;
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

module.exports = {
  HEV_EXE,
  WINTUN_DLL,
  assertEntryNotCaptured,
  assertRoutesSafe,
  buildHevConfig,
  parseCidr,
  routeArgs,
  TunService,
  verifyVendorBinary,
};
