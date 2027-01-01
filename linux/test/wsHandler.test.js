'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const WebSocket = require('ws');

const protocol = require('../src/protocol');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { createGatewayServer } = require('../src/server');
const { Session } = require('../src/wsHandler');

const TOKEN = 'test-device-token-123456';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
}

async function startGateway(limitOverrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-wshandler-test-'));
  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    listen: '127.0.0.1:0',
    path: '/wisp/',
    authorization: { required: true, devices: [{ device_id: 'test-win', token: TOKEN }] },
    policy: {
      allowed_targets: [{ ip: '127.0.0.1', tcp_ports: 'all' }],
      allow_unsafe_targets: true,
      dial_timeout_sec: 2,
      limits: { metrics_interval_sec: 0, ...limitOverrides },
    },
    logging: { level: 'error' },
  }));
  const { gatewayServer, wisp } = createGatewayServer({
    config: loadConfig(configPath),
    logger: createLogger({ level: 'error', version: 'test' }),
  });
  // Tunnel WebSocket traffic is served only by the external gateway listener,
  // never by the loopback-only management server.
  const port = await listen(gatewayServer);
  return {
    port,
    server: gatewayServer,
    gatewayServer,
    wisp,
    wss: wisp.wss,
    gateway: wisp.gateway,
    async close() {
      await new Promise((resolve) => gatewayServer.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function connectPeer(port, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/wisp/`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      ...options,
    });
    const messages = [];
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      messages.push(protocol.decodeMessage(Buffer.from(data)));
    });
    ws.once('open', () => resolve({
      ws,
      messages,
      send(frame) { ws.send(frame, { binary: true }); },
    }));
    ws.once('error', reject);
  });
}

function closePeer(peer) {
  return new Promise((resolve) => {
    if (peer.ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    peer.ws.once('close', resolve);
    peer.ws.close();
  });
}

function dataBytes(messages, streamId) {
  return messages
    .filter((m) => m.typeCode === protocol.TYPES.DATA && m.streamId === streamId)
    .reduce((total, m) => total + m.bytes.length, 0);
}

test('per-stream client credit throttles DATA while other streams and control frames keep flowing', async () => {
  const WINDOW = 32768;
  const big = Buffer.alloc(200000, 0x61);
  const bigSockets = new Set();
  const bigServer = net.createServer((s) => {
    bigSockets.add(s);
    s.on('close', () => bigSockets.delete(s));
    s.on('error', () => {});
    s.end(big);
  });
  const bigPort = await listen(bigServer);
  const smallSockets = new Set();
  const smallServer = net.createServer((s) => {
    smallSockets.add(s);
    s.on('close', () => smallSockets.delete(s));
    s.on('error', () => {});
    s.end(Buffer.from('small-ok'));
  });
  const smallPort = await listen(smallServer);
  const gw = await startGateway({ stream_queue_bytes: WINDOW, max_udp_payload_bytes: 1024 });
  const peer = await connectPeer(gw.port);

  try {
    await waitUntil(
      () => peer.messages.some((m) => m.typeCode === protocol.TYPES.STATE && m.stateCode === protocol.STATE.READY),
      2000,
      'gateway READY',
    );

    peer.send(protocol.encodeOpen({
      requestId: 1, transport: protocol.TRANSPORT.TCP, host: '127.0.0.1', port: bigPort,
    }));
    await waitUntil(
      () => peer.messages.some((m) => m.typeCode === protocol.TYPES.OPEN_RESULT && m.requestId === 1 && m.ok === 1),
      2000,
      'OPEN_RESULT for stream 1',
    );
    await waitUntil(() => dataBytes(peer.messages, 1) === WINDOW, 2000, 'full initial window');
    await sleep(60);
    assert.equal(dataBytes(peer.messages, 1), WINDOW, 'no DATA beyond the granted window');
    assert.equal(
      peer.messages.some((m) => m.typeCode === protocol.TYPES.FIN && m.streamId === 1),
      false,
      'FIN must stay behind DATA still waiting for credit',
    );

    peer.send(protocol.encodeOpen({
      requestId: 2, transport: protocol.TRANSPORT.TCP, host: '127.0.0.1', port: smallPort,
    }));
    await waitUntil(
      () => peer.messages.some((m) => m.typeCode === protocol.TYPES.DATA && m.streamId === 2)
        && peer.messages.find((m) => m.typeCode === protocol.TYPES.DATA && m.streamId === 2).bytes.toString() === 'small-ok',
      2000,
      'second stream data while first is stalled',
    );
    await waitUntil(
      () => peer.messages.some((m) => m.typeCode === protocol.TYPES.FIN && m.streamId === 2),
      2000,
      'FIN for second stream',
    );

    peer.send(protocol.encodeCredit({ streamId: 1, bytes: 4096 }));
    await waitUntil(() => dataBytes(peer.messages, 1) === WINDOW + 4096, 2000, 'DATA after CREDIT');
    await sleep(60);
    assert.equal(dataBytes(peer.messages, 1), WINDOW + 4096, 'credit is consumed exactly');
    assert.equal(
      peer.messages.some((m) => m.typeCode === protocol.TYPES.FIN && m.streamId === 1),
      false,
      '200000-byte target is still unfinished',
    );

    peer.send(protocol.encodeClose({ streamId: 1, reason: 'test_done' }));
    await sleep(40);
  } finally {
    await closePeer(peer);
    for (const s of bigSockets) s.destroy();
    for (const s of smallSockets) s.destroy();
    await gw.close();
    await new Promise((r) => bigServer.close(r));
    await new Promise((r) => smallServer.close(r));
  }
});

test('heartbeat tolerates one missed pong round before terminating', async () => {
  const gw = await startGateway({ heartbeat_interval_sec: 0.05, metrics_interval_sec: 0 });
  const peer = await connectPeer(gw.port, { autoPong: false });
  let pings = 0;
  peer.ws.on('ping', () => { pings += 1; });
  try {
    await waitUntil(() => pings >= 2, 1000, 'two server pings');
    assert.equal(peer.ws.readyState, WebSocket.OPEN, 'second ping is sent while the first is unanswered');
    await waitUntil(() => peer.ws.readyState === WebSocket.CLOSED, 1000, 'termination after missed pongs');
  } finally {
    await closePeer(peer);
    await gw.close();
  }
});

test('pong replies keep the connection alive across many heartbeat rounds', async () => {
  const gw = await startGateway({ heartbeat_interval_sec: 0.05, metrics_interval_sec: 0 });
  const peer = await connectPeer(gw.port, { autoPong: false });
  let pings = 0;
  peer.ws.on('ping', () => {
    pings += 1;
    peer.ws.pong();
  });
  try {
    await waitUntil(() => pings >= 4, 1000, 'four server pings');
    assert.equal(peer.ws.readyState, WebSocket.OPEN);
  } finally {
    await closePeer(peer);
    await gw.close();
  }
});

test('CLOSE cancels an OPEN that is still resolving and frees its pending slot', async () => {
  let resolveTarget;
  const ws = {
    readyState: 1,
    sent: [],
    send(buf, _opts, cb) {
      this.sent.push(buf);
      if (cb) cb();
    },
  };
  const gateway = {
    activeStreams: 0,
    connections: 0,
    pendingTotal: 0,
    pendingByDevice: new Map(),
    streamsByDevice: new Map(),
  };
  const limits = {
    max_streams_per_device: 4,
    max_streams_total: 8,
    stream_queue_bytes: 1024,
    device_queue_bytes: 4096,
    max_frame_bytes: 1024,
    metrics_interval_sec: 0,
    heartbeat_interval_sec: 0,
    dial_timeout_ms: 50,
    udp_idle_timeout_ms: 1000,
    max_udp_payload_bytes: 100,
  };
  const log = { info() {}, warn() {}, debug() {}, child() { return this; } };
  const session = new Session({
    ws,
    device: { deviceId: 'd' },
    connectionId: 'c',
    log,
    config: { policy: { limits } },
    acl: null,
    gateway,
  });
  session.resolveTarget = () => new Promise((resolve) => { resolveTarget = resolve; });

  session.onMessage(protocol.encodeOpen({
    requestId: 7, transport: protocol.TRANSPORT.TCP, host: 'slow.example', port: 80,
  }), true);
  assert.equal(session.pendingOpens.size, 1);
  assert.equal(gateway.pendingTotal, 1);

  session.onMessage(protocol.encodeClose({ streamId: 7, reason: 'open_timeout' }), true);
  assert.equal(session.pendingOpens.size, 0);
  assert.equal(gateway.pendingTotal, 0);

  resolveTarget('127.0.0.1');
  await new Promise((r) => setImmediate(r));
  assert.equal(gateway.activeStreams, 0);
  assert.equal(ws.sent.length, 0, 'a cancelled OPEN must not produce OPEN_RESULT or dial');
});

test('repeated sessions with active streams leave no map entries or counters behind', async () => {
  const targetSockets = new Set();
  const target = net.createServer((s) => {
    targetSockets.add(s);
    s.on('close', () => targetSockets.delete(s));
    s.on('error', () => {});
    s.write(Buffer.alloc(4096, 0x61));
  });
  const targetPort = await listen(target);
  const gw = await startGateway({ heartbeat_interval_sec: 0, metrics_interval_sec: 0 });
  try {
    for (let i = 0; i < 10; i += 1) {
      const peer = await connectPeer(gw.port);
      peer.send(protocol.encodeOpen({
        requestId: 1, transport: protocol.TRANSPORT.TCP, host: '127.0.0.1', port: targetPort,
      }));
      peer.send(protocol.encodeOpen({
        requestId: 2, transport: protocol.TRANSPORT.UDP, host: '127.0.0.1', port: 53,
      }));
      await waitUntil(
        () => peer.messages.some((m) => m.typeCode === protocol.TYPES.OPEN_RESULT && m.requestId === 1 && m.ok === 1)
          && peer.messages.some((m) => m.typeCode === protocol.TYPES.OPEN_RESULT && m.requestId === 2 && m.ok === 1),
        2000,
        `OPEN_RESULT batch ${i}`,
      );
      await waitUntil(
        () => peer.messages.some((m) => m.typeCode === protocol.TYPES.DATA && m.streamId === 1),
        2000,
        `first DATA batch ${i}`,
      );
      await closePeer(peer);
    }
    await waitUntil(
      () => gw.gateway.connections === 0
        && gw.gateway.activeStreams === 0
        && gw.gateway.pendingTotal === 0
        && gw.gateway.pendingByDevice.size === 0
        && gw.gateway.streamsByDevice.size === 0
        && gw.wss.clients.size === 0,
      3000,
      'gateway counters to reach zero',
    );
    assert.equal(gw.gateway.connections, 0);
    assert.equal(gw.gateway.activeStreams, 0);
    assert.equal(gw.gateway.pendingTotal, 0);
    assert.equal(gw.gateway.pendingByDevice.size, 0);
    assert.equal(gw.gateway.streamsByDevice.size, 0);
    assert.equal(gw.wss.clients.size, 0);
  } finally {
    for (const s of targetSockets) s.destroy();
    await gw.close();
    await new Promise((r) => target.close(r));
  }
});

function rawExchange(port, requestText) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = net.connect(port, '127.0.0.1', () => socket.write(requestText));
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('raw exchange timed out'));
    }, 1000);
    timer.unref();
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

test('rejected and malformed upgrades close sockets without touching connection counters', async () => {
  const gw = await startGateway({ heartbeat_interval_sec: 0, metrics_interval_sec: 0 });
  try {
    for (let i = 0; i < 5; i += 1) {
      const badPath = await rawExchange(gw.port, [
        'GET /not-wisp/ HTTP/1.1',
        'Host: 127.0.0.1',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        `Authorization: Bearer ${TOKEN}`,
        '',
        '',
      ].join('\r\n'));
      assert.match(badPath, /^HTTP\/1\.1 404 /);

      const malformed = await rawExchange(gw.port, [
        'GET /wisp/ HTTP/1.1',
        'Host: 127.0.0.1',
        'Connection: Upgrade',
        'Upgrade: websocket',
        `Authorization: Bearer ${TOKEN}`,
        '',
        '',
      ].join('\r\n'));
      assert.match(malformed, /^HTTP\/1\.1 400 /);
    }
    await sleep(20);
    assert.equal(gw.gateway.connections, 0);
    assert.equal(gw.wss.clients.size, 0);

    const peer = await connectPeer(gw.port);
    await waitUntil(
      () => peer.messages.some((m) => m.typeCode === protocol.TYPES.STATE && m.stateCode === protocol.STATE.READY),
      2000,
      'gateway still accepts valid sessions',
    );
    await closePeer(peer);
    await waitUntil(() => gw.gateway.connections === 0, 2000, 'connection counter zero');
  } finally {
    await gw.close();
  }
});
