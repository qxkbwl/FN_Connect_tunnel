#!/usr/bin/env node
// Local loopback-only tunnel to the gateway's management page (127.0.0.1:18081)
// over an SSH exec channel. fnOS ships /etc/ssh/sshd_config.d/trim_sshd.conf
// with "AllowTcpForwarding no", which rejects ordinary `ssh -L` / `ssh -W`
// direct-tcpip requests. Running `nc 127.0.0.1 18081` as the remote command
// still works over the SSH session channel, so this helper pipes each local
// TCP connection through one authenticated SSH session. Nothing is exposed on
// the NAS network interface and no sshd configuration is changed.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const DEFAULT_SSH = 'fn';
const DEFAULT_LOCAL_HOST = '127.0.0.1';
const DEFAULT_LOCAL_PORT = 18081;
const DEFAULT_REMOTE_HOST = '127.0.0.1';
const DEFAULT_REMOTE_PORT = 18081;
const SSH_BASE_ARGS = ['-T', '-o', 'ConnectTimeout=15'];

export function parseArgs(argv) {
  const options = {
    ssh: DEFAULT_SSH,
    localHost: DEFAULT_LOCAL_HOST,
    localPort: DEFAULT_LOCAL_PORT,
    remoteHost: DEFAULT_REMOTE_HOST,
    remotePort: DEFAULT_REMOTE_PORT,
    open: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeValue = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return value;
    };
    switch (arg) {
      case '--ssh':
        options.ssh = takeValue();
        break;
      case '--local-port':
        options.localPort = Number(takeValue());
        break;
      case '--remote-host':
        options.remoteHost = takeValue();
        break;
      case '--remote-port':
        options.remotePort = Number(takeValue());
        break;
      case '--open':
        options.open = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (options.help) return options;
  if (!options.ssh || options.ssh.startsWith('-')) throw new Error('--ssh requires an SSH alias or user@host');
  for (const [name, value] of [
    ['--local-port', options.localPort],
    ['--remote-port', options.remotePort],
  ]) {
    if (!Number.isInteger(value) || value < 1024 || value > 65535) {
      throw new Error(`${name} must be an integer between 1024 and 65535`);
    }
  }
  // The sshd restriction only applies to the NAS side; keep the local listener
  // loopback-only so the management page is never exposed to the LAN either.
  options.localHost = DEFAULT_LOCAL_HOST;
  return options;
}

export function remoteNcCommand(remoteHost, remotePort) {
  const host = String(remoteHost);
  if (!/^[A-Za-z0-9.:_-]+$/.test(host)) throw new Error('Invalid remote host');
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    throw new Error('Invalid remote port');
  }
  return `nc ${host} ${remotePort}`;
}

export function startManagementTunnel({
  ssh = DEFAULT_SSH,
  localHost = DEFAULT_LOCAL_HOST,
  localPort = DEFAULT_LOCAL_PORT,
  remoteHost = DEFAULT_REMOTE_HOST,
  remotePort = DEFAULT_REMOTE_PORT,
  sshCommand = 'ssh',
  sshBaseArgs = SSH_BASE_ARGS,
  spawnImpl = spawn,
  log = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  const remoteCommand = remoteNcCommand(remoteHost, remotePort);
  let connections = 0;
  const children = new Set();
  const server = net.createServer((client) => {
    connections += 1;
    const child = spawnImpl(sshCommand, [...sshBaseArgs, ssh, remoteCommand], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: false,
    });
    children.add(child);
    let finished = false;
    const stop = () => {
      if (finished) return;
      finished = true;
      children.delete(child);
      try { child.stdin.end(); } catch {}
      if (child.exitCode === null) {
        try { child.kill(); } catch {}
      }
    };
    client.on('error', () => {
      stop();
      client.destroy();
    });
    child.on('error', (err) => {
      log(`tunnel: failed to start SSH (${err.code || err.message})`);
      stop();
      client.destroy();
    });
    child.on('exit', (code) => {
      children.delete(child);
      if (!client.destroyed) client.end();
      if (code !== 0 && code !== null) log(`tunnel: SSH session exited with code ${code}`);
    });
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    client.on('close', stop);
    client.pipe(child.stdin);
    child.stdout.pipe(client);
  });
  server.on('error', (err) => {
    if (server.listening) log(`tunnel: local server error (${err.code || err.message})`);
  });

  return {
    server,
    remoteCommand,
    get connections() { return connections; },
    address() {
      const a = server.address();
      return a && typeof a === 'object' ? { host: a.address, port: a.port } : null;
    },
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(localPort, localHost, () => {
          server.removeListener('error', onError);
          resolve(server.address());
        });
      });
    },
    close() {
      for (const child of children) {
        try { child.kill(); } catch {}
      }
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    },
  };
}

function usage() {
  return [
    'Usage: node tools/ssh-management-tunnel.mjs --ssh <SSH alias or user@host> [options]',
    '',
    'Opens a loopback-only local port and forwards it over SSH to the NAS',
    'management listener 127.0.0.1:18081. Canonical `ssh -L` forwarding is',
    'rejected by fnOS default sshd (AllowTcpForwarding no); this helper uses an',
    'SSH exec channel running `nc 127.0.0.1 18081` instead.',
    '',
    'Options:',
    '  --ssh <SSH alias or user@host>  SSH destination (default: fn)',
    '  --local-port <port>         Local loopback port (default: 18081)',
    '  --remote-host <host>        Management host on NAS (default: 127.0.0.1)',
    '  --remote-port <port>        Management port on NAS (default: 18081)',
    '  --open                      Open the local URL in the default browser',
    '  -h, --help                  Show this help',
    '',
    'SSH authentication is handled by your normal ssh client. Key-based auth is',
    'recommended because the browser may open more than one SSH session.',
  ].join('\n');
}

function openBrowser(url) {
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${usage()}\n`);
    process.exit(2);
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const tunnel = startManagementTunnel({
    ssh: options.ssh,
    localHost: options.localHost,
    localPort: options.localPort,
    remoteHost: options.remoteHost,
    remotePort: options.remotePort,
  });
  let address;
  try {
    address = await tunnel.listen();
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      process.stderr.write(`Local port ${options.localPort} is already in use; use --local-port <other port>.\n`);
    } else {
      process.stderr.write(`Cannot listen on ${options.localHost}:${options.localPort}: ${err.message}\n`);
    }
    process.exit(1);
  }
  const url = `http://${options.localHost}:${address.port}/`;
  process.stdout.write([
    `Management tunnel ready: ${url}`,
    `  SSH destination: ${options.ssh} -> ${tunnel.remoteCommand}`,
    '  Local listener is loopback-only. Keep this process running while using the page; press Ctrl+C to stop.',
    '',
  ].join('\n'));
  if (options.open) openBrowser(url);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await tunnel.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`${err.stack || err.message}\n`);
    process.exit(1);
  });
}
