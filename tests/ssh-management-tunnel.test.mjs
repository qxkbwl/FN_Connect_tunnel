import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseArgs,
  remoteNcCommand,
  startManagementTunnel,
} from '../tools/ssh-management-tunnel.mjs';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

function httpGet(port, path) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let response = '';
    socket.once('error', reject);
    socket.on('data', (chunk) => { response += chunk.toString('utf8'); });
    socket.on('end', () => resolve(response));
    socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  });
}

test('parseArgs defaults to loopback management port and rejects invalid ports', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.ssh, 'fn');
  assert.equal(defaults.localHost, '127.0.0.1');
  assert.equal(defaults.localPort, 18081);
  assert.equal(defaults.remoteHost, '127.0.0.1');
  assert.equal(defaults.remotePort, 18081);
  assert.equal(defaults.open, false);
  assert.equal(parseArgs(['--ssh', 'user@host', '--local-port', '28081', '--open']).localPort, 28081);
  assert.throws(() => parseArgs(['--local-port', '80']), /1024 and 65535/);
  assert.throws(() => parseArgs(['--local-port', 'abc']), /1024 and 65535/);
  assert.throws(() => parseArgs(['--ssh', '-oProxyCommand=x']), /requires an SSH alias/);
  assert.throws(() => parseArgs(['--unknown']), /Unknown argument/);
});

test('remote command is restricted to nc host port and rejects shell metacharacters', () => {
  assert.equal(remoteNcCommand('127.0.0.1', 18081), 'nc 127.0.0.1 18081');
  assert.equal(remoteNcCommand('::1', 18081), 'nc ::1 18081');
  assert.throws(() => remoteNcCommand('127.0.0.1; touch /tmp/x', 18081), /Invalid remote host/);
  assert.throws(() => remoteNcCommand('127.0.0.1', 0), /Invalid remote port/);
  assert.throws(() => remoteNcCommand('127.0.0.1', 70000), /Invalid remote port/);
});

test('loopback tunnel pipes traffic through an SSH exec-style command', async () => {
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`management-ok:${req.url}`);
  });
  const targetPort = await listen(target);
  const temp = mkdtempSync(join(tmpdir(), 'fn-ssh-tunnel-test-'));
  const fakeSsh = join(temp, 'fake-ssh.mjs');
  writeFileSync(
    fakeSsh,
    [
      "import net from 'node:net';",
      'const args = process.argv.slice(2);',
      "const parts = String(args[args.length - 1] || '').split(' ');",
      "if (parts[0] !== 'nc' || parts.length !== 3) { process.stderr.write('expected nc remote command\\n'); process.exit(2); }",
      'const socket = net.connect(Number(parts[2]), parts[1]);',
      'process.stdin.pipe(socket);',
      'socket.pipe(process.stdout);',
      "socket.on('error', () => process.exit(1));",
      "socket.on('close', () => process.exit(0));",
      '',
    ].join('\n'),
    'utf8',
  );
  const tunnel = startManagementTunnel({
    ssh: 'test-target',
    localPort: 0,
    remoteHost: '127.0.0.1',
    remotePort: targetPort,
    sshCommand: process.execPath,
    sshBaseArgs: [fakeSsh],
    log: () => {},
  });
  try {
    const address = await tunnel.listen();
    assert.equal(address.address, '127.0.0.1');
    assert.ok(address.port > 0);
    assert.equal(tunnel.remoteCommand, `nc 127.0.0.1 ${targetPort}`);
    const first = await httpGet(address.port, '/readyz');
    assert.match(first, /^HTTP\/1\.1 200/);
    assert.ok(first.includes('management-ok:/readyz'));
    assert.match(readFileSync(fakeSsh, 'utf8'), /expected nc remote command/);
    const second = await httpGet(address.port, '/');
    assert.ok(second.includes('management-ok:/'));
  } finally {
    await tunnel.close();
    await closeServer(target);
    rmSync(temp, { recursive: true, force: true });
  }
});
