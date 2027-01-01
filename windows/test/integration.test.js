'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');

const { TunnelClient } = require('../src/tunnelClient');
const { createSocks5Server } = require('../src/socks5');
const { Logger } = require('../src/logger');
const protocol = require('../src/protocol');

// Full chain: SOCKS5 -> Windows client -> WS -> Linux gateway -> TCP echo.
// Requires the sibling linux/ implementation to be present in the repo.
const linuxDir = path.join(__dirname, '..', '..', 'linux', 'src');
const haveLinux = fs.existsSync(path.join(linuxDir, 'server.js'));

const TOKEN = 'test-device-token-123456';

function waitFor(client, state, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${state}`)), timeoutMs);
    const onState = ({ state: s }) => {
      if (s === state) {
        clearTimeout(timer);
        client.off('state', onState);
        resolve();
      }
    };
    client.on('state', onState);
    if (client.state === state) {
      clearTimeout(timer);
      client.off('state', onState);
      resolve();
    }
  });
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Minimal SOCKS5 client that performs CONNECT and returns the socket.
function socks5Connect(proxyPort, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    let phase = 'greeting';
    let buf = Buffer.alloc(0);
    const parts = targetHost.split('.').map(Number);

    socket.on('error', reject);
    socket.on('connect', () => socket.write(Buffer.from([5, 1, 0])));
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (phase === 'greeting' && buf.length >= 2) {
        assert.equal(buf[0], 5);
        assert.equal(buf[1], 0);
        buf = buf.subarray(2);
        phase = 'reply';
        const req = Buffer.from([5, 1, 0, 1, ...parts, 0, 0]);
        req.writeUInt16BE(targetPort, 8);
        socket.write(req);
      } else if (phase === 'reply' && buf.length >= 10) {
        const rep = buf[1];
        if (rep !== 0) {
          reject(new Error(`socks5 connect failed rep=${rep}`));
          socket.destroy();
          return;
        }
        phase = 'done';
        resolve(socket);
      }
    });
  });
}

// Minimal SOCKS5 UDP ASSOCIATE client: keeps the TCP control connection open
// and returns the UDP relay endpoint plus send/receive helpers.
function socks5UdpAssociate(proxyPort) {
  return new Promise((resolve, reject) => {
    const control = net.connect(proxyPort, '127.0.0.1');
    let phase = 'greeting';
    let buf = Buffer.alloc(0);
    control.on('error', reject);
    control.on('connect', () => control.write(Buffer.from([5, 1, 0])));
    control.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (phase === 'greeting' && buf.length >= 2) {
        assert.equal(buf[1], 0);
        buf = buf.subarray(2);
        phase = 'reply';
        // UDP ASSOCIATE, client endpoint 0.0.0.0:0
        control.write(Buffer.from([5, 3, 0, 1, 0, 0, 0, 0, 0, 0]));
      } else if (phase === 'reply' && buf.length >= 10) {
        assert.equal(buf[1], 0, `udp associate failed rep=${buf[1]}`);
        const atyp = buf[3];
        let host;
        let port;
        if (atyp === 1) {
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          port = buf.readUInt16BE(8);
        } else {
          reject(new Error(`unexpected reply atyp ${atyp}`));
          return;
        }
        phase = 'done';
        const udp = dgram.createSocket('udp4');
        const waiting = [];
        udp.on('message', (msg, rinfo) => {
          const waiter = waiting.shift();
          if (!waiter) return;
          clearTimeout(waiter.timer);
          waiter.resolve({ msg, rinfo });
        });
        udp.bind(0, '127.0.0.1', () => {
          resolve({
            control,
            udp,
            relay: { host, port },
            sendTo(host, port, payload) {
              const header = protocol.encodeAddress({ host, port });
              return new Promise((res, rej) => {
                udp.send(Buffer.concat([Buffer.from([0, 0, 0]), header, payload]),
                  this.relay.port, this.relay.host, (err) => (err ? rej(err) : res()));
              });
            },
            recv(timeoutMs = 2000) {
              return new Promise((res, rej) => {
                const waiter = {
                  resolve: res,
                  timer: setTimeout(() => {
                    const i = waiting.indexOf(waiter);
                    if (i >= 0) waiting.splice(i, 1);
                    rej(new Error('udp reply timeout'));
                  }, timeoutMs),
                };
                waiting.push(waiter);
              });
            },
            close() {
              udp.close();
              control.destroy();
            },
          });
        });
      }
    });
  });
}

function udpEchoServer() {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg, rinfo) => socket.send(msg, rinfo.port, rinfo.address));
  return new Promise((resolve) => {
    socket.bind(0, '127.0.0.1', () => resolve({ socket, port: socket.address().port }));
  });
}

test('end-to-end: SOCKS5 UDP ASSOCIATE reaches a UDP echo server with intact datagrams', { skip: !haveLinux }, async () => {
  const { socket: echo, port: echoPort } = await udpEchoServer();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunnel-test-'));
  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    listen: '127.0.0.1:0',
    gateway: { port: 18082 },
    authorization: { required: true, devices: [{ device_id: 'test-win', token: TOKEN }] },
    policy: {
      allowed_targets: [{ ip: '127.0.0.1', tcp_ports: [1], udp_ports: [echoPort] }],
      allow_unsafe_targets: true,
      dial_timeout_sec: 5,
    },
    logging: { level: 'error' },
  }));

  const { loadConfig } = require(path.join(linuxDir, 'config.js'));
  const { createLogger } = require(path.join(linuxDir, 'logger.js'));
  const { createGatewayServer } = require(path.join(linuxDir, 'server.js'));
  const { gatewayServer: gwServer } = createGatewayServer({
    config: loadConfig(configPath),
    logger: createLogger({ level: 'error', version: 'test' }),
  });
  const gwPort = await listen(gwServer);

  const log = new Logger('error');
  const client = new TunnelClient({ entryUrl: `ws://127.0.0.1:${gwPort}`, path: '/wisp/', token: TOKEN, log });
  client.connect();
  await waitFor(client, 'READY');

  const socks = createSocks5Server({ listen: { host: '127.0.0.1', port: 0 }, client, log });
  await socks.listen();
  const assoc = await socks5UdpAssociate(socks.server.address().port);

  try {
    // Different sizes, including one near the maximum: boundaries must survive.
    for (const size of [1, 1400, 60000]) {
      const payload = crypto.randomBytes(size);
      await assoc.sendTo('127.0.0.1', echoPort, payload);
      const { msg } = await assoc.recv(5000);
      assert.deepEqual([...msg.subarray(0, 3)], [0, 0, 0]);
      const target = protocol.decodeAddress(msg, 3);
      assert.equal(target.host, '127.0.0.1');
      assert.equal(target.port, echoPort);
      assert.deepEqual(msg.subarray(3 + target.headerLength), payload, `size ${size}`);
    }
  } finally {
    assoc.close();
    await socks.close();
    client.disconnect();
    await new Promise((r) => gwServer.close(r));
    echo.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('end-to-end: UDP to a port outside the ACL is silently dropped', { skip: !haveLinux }, async () => {
  const { socket: echo, port: echoPort } = await udpEchoServer();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunnel-test-'));
  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    listen: '127.0.0.1:0',
    gateway: { port: 18082 },
    authorization: { required: true, devices: [{ device_id: 'test-win', token: TOKEN }] },
    policy: {
      allowed_targets: [{ ip: '127.0.0.1', tcp_ports: [1], udp_ports: [1] }],
      allow_unsafe_targets: true,
      dial_timeout_sec: 5,
    },
    logging: { level: 'error' },
  }));

  const { loadConfig } = require(path.join(linuxDir, 'config.js'));
  const { createLogger } = require(path.join(linuxDir, 'logger.js'));
  const { createGatewayServer } = require(path.join(linuxDir, 'server.js'));
  const { gatewayServer: gwServer } = createGatewayServer({
    config: loadConfig(configPath),
    logger: createLogger({ level: 'error', version: 'test' }),
  });
  const gwPort = await listen(gwServer);

  const log = new Logger('error');
  const client = new TunnelClient({ entryUrl: `ws://127.0.0.1:${gwPort}`, path: '/wisp/', token: TOKEN, log });
  client.connect();
  await waitFor(client, 'READY');

  const socks = createSocks5Server({ listen: { host: '127.0.0.1', port: 0 }, client, log });
  await socks.listen();
  const assoc = await socks5UdpAssociate(socks.server.address().port);

  try {
    await assoc.sendTo('127.0.0.1', echoPort, Buffer.from('should not arrive'));
    await assert.rejects(assoc.recv(700), /udp reply timeout/);
  } finally {
    assoc.close();
    await socks.close();
    client.disconnect();
    await new Promise((r) => gwServer.close(r));
    echo.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('end-to-end: SOCKS5 through client and gateway reaches a TCP echo server', { skip: !haveLinux }, async () => {
  const echoServer = net.createServer((s) => s.pipe(s));
  const echoPort = await listen(echoServer);

  // Write a gateway config allowing loopback to the echo port.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunnel-test-'));
  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    listen: '127.0.0.1:0',
    gateway: { port: 18082 },
    path: '/wisp/',
    authorization: { required: true, devices: [{ device_id: 'test-win', token: TOKEN }] },
    policy: {
      allowed_targets: [{ ip: '127.0.0.1', tcp_ports: [echoPort] }],
      allow_unsafe_targets: true,
      dial_timeout_sec: 5,
    },
    logging: { level: 'error' },
  }));

  const { loadConfig } = require(path.join(linuxDir, 'config.js'));
  const { createLogger } = require(path.join(linuxDir, 'logger.js'));
  const { createGatewayServer } = require(path.join(linuxDir, 'server.js'));

  const gwConfig = loadConfig(configPath);
  const gwLogger = createLogger({ level: 'error', version: 'test' });
  const { gatewayServer: gwServer } = createGatewayServer({ config: gwConfig, logger: gwLogger });
  const gwPort = await listen(gwServer);

  const log = new Logger('error');
  const client = new TunnelClient({
    entryUrl: `ws://127.0.0.1:${gwPort}`,
    path: '/wisp/',
    token: TOKEN,
    log,
  });
  client.connect();
  await waitFor(client, 'READY');

  const socks = createSocks5Server({ listen: { host: '127.0.0.1', port: 0 }, client, log });
  await socks.listen();
  const socksPort = socks.server.address().port;

  const socket = await socks5Connect(socksPort, '127.0.0.1', echoPort);
  const payload = Buffer.from('hello through the tunnel');
  const received = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('echo timeout')), 5000);
    let acc = Buffer.alloc(0);
    socket.on('data', (d) => {
      acc = Buffer.concat([acc, d]);
      if (acc.length >= payload.length) {
        clearTimeout(timer);
        resolve(acc);
      }
    });
    socket.write(payload);
  });

  assert.deepEqual(received.subarray(0, payload.length), payload);

  socket.destroy();
  await socks.close();
  client.disconnect();
  await new Promise((r) => gwServer.close(r));
  await new Promise((r) => echoServer.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('end-to-end: a multi-megabyte transfer survives credit backpressure', { skip: !haveLinux }, async () => {
  const echoServer = net.createServer((s) => s.pipe(s));
  const echoPort = await listen(echoServer);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunnel-test-'));
  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    listen: '127.0.0.1:0',
    gateway: { port: 18082 },
    path: '/wisp/',
    authorization: { required: true, devices: [{ device_id: 'test-win', token: TOKEN }] },
    policy: {
      allowed_targets: [{ ip: '127.0.0.1', tcp_ports: [echoPort] }],
      allow_unsafe_targets: true,
      dial_timeout_sec: 5,
    },
    logging: { level: 'error' },
  }));

  const { loadConfig } = require(path.join(linuxDir, 'config.js'));
  const { createLogger } = require(path.join(linuxDir, 'logger.js'));
  const { createGatewayServer } = require(path.join(linuxDir, 'server.js'));

  const { gatewayServer: gwServer } = createGatewayServer({
    config: loadConfig(configPath),
    logger: createLogger({ level: 'error', version: 'test' }),
  });
  const gwPort = await listen(gwServer);

  const log = new Logger('error');
  const client = new TunnelClient({
    entryUrl: `ws://127.0.0.1:${gwPort}`,
    path: '/wisp/',
    token: TOKEN,
    log,
  });
  client.connect();
  await waitFor(client, 'READY');

  const socks = createSocks5Server({ listen: { host: '127.0.0.1', port: 0 }, client, log });
  await socks.listen();
  const socket = await socks5Connect(socks.server.address().port, '127.0.0.1', echoPort);

  const payload = crypto.randomBytes(2 * 1024 * 1024);
  const expected = crypto.createHash('sha256').update(payload).digest('hex');
  const received = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('echo timeout')), 30000);
    const hash = crypto.createHash('sha256');
    let total = 0;
    socket.on('data', (d) => {
      hash.update(d);
      total += d.length;
      if (total >= payload.length) {
        clearTimeout(timer);
        resolve({ total, sha: hash.digest('hex') });
      }
    });
    socket.write(payload);
  });

  assert.equal(received.total, payload.length);
  assert.equal(received.sha, expected);

  socket.destroy();
  await socks.close();
  client.disconnect();
  await new Promise((r) => gwServer.close(r));
  await new Promise((r) => echoServer.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('end-to-end: gateway denies a target outside the ACL', { skip: !haveLinux }, async () => {
  const echoServer = net.createServer((s) => s.pipe(s));
  const echoPort = await listen(echoServer);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunnel-test-'));
  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    listen: '127.0.0.1:0',
    gateway: { port: 18082 },
    authorization: { required: true, devices: [{ device_id: 'test-win', token: TOKEN }] },
    policy: {
      allowed_targets: [{ ip: '127.0.0.1', tcp_ports: [1] }], // deliberately not echoPort
      allow_unsafe_targets: true,
      dial_timeout_sec: 5,
    },
    logging: { level: 'error' },
  }));

  const { loadConfig } = require(path.join(linuxDir, 'config.js'));
  const { createLogger } = require(path.join(linuxDir, 'logger.js'));
  const { createGatewayServer } = require(path.join(linuxDir, 'server.js'));

  const gwConfig = loadConfig(configPath);
  const { gatewayServer: gwServer } = createGatewayServer({ config: gwConfig, logger: createLogger({ level: 'error', version: 'test' }) });
  const gwPort = await listen(gwServer);

  const log = new Logger('error');
  const client = new TunnelClient({ entryUrl: `ws://127.0.0.1:${gwPort}`, path: '/wisp/', token: TOKEN, log });
  client.connect();
  await waitFor(client, 'READY');

  const socks = createSocks5Server({ listen: { host: '127.0.0.1', port: 0 }, client, log });
  await socks.listen();
  const socksPort = socks.server.address().port;

  await assert.rejects(socks5Connect(socksPort, '127.0.0.1', echoPort), /socks5 connect failed/);

  await socks.close();
  client.disconnect();
  await new Promise((r) => gwServer.close(r));
  await new Promise((r) => echoServer.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('the real WS handshake forwards the bearer token and the login cookie', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/wisp/' });
  await new Promise((r) => wss.once('listening', r));
  const headersSeen = new Promise((resolve) => wss.once('connection', (ws, req) => resolve(req.headers)));

  const cookie = ['fn_sid', 'demo-value'].join('=') + '; ' + ['lang', 'zh'].join('=');
  const client = new TunnelClient({
    entryUrl: `ws://127.0.0.1:${wss.address().port}`,
    path: '/wisp/',
    token: TOKEN,
    cookie,
    log: new Logger('error'),
  });
  client.connect();
  const headers = await headersSeen;
  assert.equal(headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(headers.cookie, cookie);
  await waitFor(client, 'READY');
  client.disconnect();
  await new Promise((r) => wss.close(r));
});
