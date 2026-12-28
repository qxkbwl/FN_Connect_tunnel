'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const protocol = require('../src/protocol');
const { UdpAssociation } = require('../src/udpAssociation');
const { Session } = require('../src/wsHandler');

const log = { info() {}, warn() {}, debug() {}, child() { return this; } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function makeLimits(overrides = {}) {
  return {
    max_streams_per_device: 16,
    max_streams_total: 32,
    max_connections: 16,
    stream_queue_bytes: 2048,
    device_queue_bytes: 8192,
    max_frame_bytes: 4096,
    metrics_interval_sec: 0,
    heartbeat_interval_sec: 0,
    dial_timeout_ms: 1000,
    udp_idle_timeout_ms: 5000,
    max_udp_payload_bytes: 1024,
    ...overrides,
  };
}

function makeGateway() {
  return {
    activeStreams: 0,
    connections: 0,
    pendingTotal: 0,
    pendingByDevice: new Map(),
    streamsByDevice: new Map(),
  };
}

function makeWs() {
  const ws = {
    readyState: 1,
    sentFrames: [],
    pendingCallbacks: [],
    send(frame, _opts, cb) {
      this.sentFrames.push(frame);
      if (typeof cb === 'function') this.pendingCallbacks.push({ frame, cb });
    },
  };
  ws.flushStreamData = (streamId) => {
    const idx = ws.pendingCallbacks.findIndex(({ frame }) => {
      try {
        const msg = protocol.decodeMessage(frame);
        return msg.typeCode === protocol.TYPES.DATA && msg.streamId === streamId;
      } catch {
        return false;
      }
    });
    if (idx === -1) return false;
    const [item] = ws.pendingCallbacks.splice(idx, 1);
    item.cb();
    return true;
  };
  return ws;
}

function makeSession(ws, limits, gateway) {
  const session = new Session({
    ws,
    device: { deviceId: 'd' },
    connectionId: 'c',
    log,
    config: { policy: { limits } },
    acl: null,
    gateway,
  });
  session.resolveTarget = async () => '127.0.0.1';
  return session;
}

async function openUdp(session, requestId) {
  await session.handleOpen({
    requestId,
    transport: protocol.TRANSPORT.UDP,
    host: '127.0.0.1',
    port: 53,
  });
  const stream = session.streams.get(requestId);
  assert.ok(stream instanceof UdpAssociation);
  return stream;
}

function messagesOfType(ws, typeCode, streamId = null) {
  return ws.sentFrames
    .map((frame) => protocol.decodeMessage(frame))
    .filter((msg) => msg.typeCode === typeCode && (streamId === null || msg.streamId === streamId));
}

function isClosed(socket) {
  try {
    socket.address();
    return false;
  } catch {
    return true;
  }
}

async function waitListening(socket) {
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      socket.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      socket.removeListener('error', onError);
      resolve();
    };
    socket.once('listening', onListening);
    socket.once('error', onError);
  });
}

test('UDP abort closes sockets, removes listeners, clears timers and frees its slot', async () => {
  const limits = makeLimits({ stream_queue_bytes: 1024, device_queue_bytes: 4096 });
  const ws = makeWs();
  const gateway = makeGateway();
  const session = makeSession(ws, limits, gateway);
  const stream = await openUdp(session, 7);

  assert.ok(stream.idleTimer, 'idle timer is armed on start');
  assert.equal(session.streams.size, 1);
  assert.equal(gateway.activeStreams, 1);
  assert.equal(gateway.streamsByDevice.get('d'), 1);

  const socket = stream._socketFor(4);
  await waitListening(socket);
  assert.equal(stream.sockets.size, 1);
  assert.equal(socket.listenerCount('message'), 1);
  assert.equal(socket.listenerCount('error'), 1);

  stream._creditInbound(10);
  assert.ok(stream.inboundCreditTimer, 'inbound credit batching is scheduled');

  stream.abort('TEST_ABORT');
  assert.equal(stream.aborted, true);
  assert.equal(stream.released, true);
  assert.equal(stream.idleTimer, null);
  assert.equal(stream.inboundCreditTimer, null);
  assert.equal(stream.inboundCreditScheduled, false);
  assert.equal(stream.inboundCreditPending, 0);
  assert.equal(stream.sockets.size, 0);
  assert.equal(stream.queue.length, 0);
  assert.equal(stream.targets.size, 0);
  assert.equal(stream.dnsCache.size, 0);
  assert.equal(stream.logSuppressed.size, 0);
  assert.equal(socket.listenerCount('message'), 0);
  assert.equal(socket.listenerCount('error'), 0);
  assert.equal(session.streams.size, 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
  assert.equal(session.queuedTotal, 0);
  await waitUntil(() => isClosed(socket), 500, 'UDP socket close');

  const closeFrames = messagesOfType(ws, protocol.TYPES.CLOSE, 7);
  assert.equal(closeFrames.length, 1);
  assert.equal(closeFrames[0].reason, 'TEST_ABORT');
});

test('UDP idle timeout releases the association and closes its socket', async () => {
  const limits = makeLimits({
    stream_queue_bytes: 1024,
    device_queue_bytes: 4096,
    udp_idle_timeout_ms: 80,
  });
  const ws = makeWs();
  const gateway = makeGateway();
  const session = makeSession(ws, limits, gateway);
  const stream = await openUdp(session, 8);
  const socket = stream._socketFor(4);
  await waitListening(socket);
  assert.equal(stream.sockets.size, 1);

  await waitUntil(() => stream.released && session.streams.size === 0, 1000, 'idle timeout');
  assert.equal(stream.aborted, true);
  assert.equal(stream.closeReason, 'UDP_IDLE_TIMEOUT');
  assert.equal(stream.idleTimer, null);
  assert.equal(stream.sockets.size, 0);
  assert.equal(socket.listenerCount('message'), 0);
  assert.equal(socket.listenerCount('error'), 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
  await waitUntil(() => isClosed(socket), 500, 'UDP socket close after idle');
  const closeFrames = messagesOfType(ws, protocol.TYPES.CLOSE, 8);
  assert.equal(closeFrames.length, 1);
  assert.equal(closeFrames[0].reason, 'UDP_IDLE_TIMEOUT');
});

test('UDP replies are bounded by device_queue_bytes and queue accounting recovers after send', async () => {
  const limits = makeLimits({
    stream_queue_bytes: 2000,
    device_queue_bytes: 800,
    max_udp_payload_bytes: 600,
  });
  const ws = makeWs();
  const gateway = makeGateway();
  const session = makeSession(ws, limits, gateway);
  const stream = await openUdp(session, 9);
  stream._rememberTarget('127.0.0.1', 5000);

  const reply = Buffer.alloc(493, 0x61);
  const rinfo = { address: '127.0.0.1', port: 5000 };

  stream._onReply(reply, rinfo);
  assert.equal(stream.queued, 500);
  assert.equal(session.queuedTotal, 500);
  assert.equal(messagesOfType(ws, protocol.TYPES.DATA, 9).length, 1);

  stream._onReply(reply, rinfo);
  assert.equal(stream.dropped, 1, 'device cap drops the reply');
  assert.equal(stream.queued, 500);
  assert.equal(session.queuedTotal, 500);
  assert.equal(messagesOfType(ws, protocol.TYPES.DATA, 9).length, 1);

  assert.equal(ws.flushStreamData(9), true);
  assert.equal(stream.queued, 0);
  assert.equal(session.queuedTotal, 0);

  stream._onReply(reply, rinfo);
  assert.equal(stream.queued, 500);
  assert.equal(session.queuedTotal, 500);
  assert.equal(messagesOfType(ws, protocol.TYPES.DATA, 9).length, 2);

  stream.abort('TEST_ABORT');
  assert.equal(stream.queued, 0);
  assert.equal(session.queuedTotal, 0);
  assert.equal(stream.queue.length, 0);
  assert.equal(stream.targets.size, 0);
  assert.equal(session.streams.size, 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
  assert.equal(stream.idleTimer, null);
});

test('UDP inbound DATA beyond the granted window aborts with FLOW_CONTROL', async () => {
  const limits = makeLimits({
    stream_queue_bytes: 100,
    device_queue_bytes: 1000,
    max_udp_payload_bytes: 100,
  });
  const ws = makeWs();
  const gateway = makeGateway();
  const session = makeSession(ws, limits, gateway);
  const stream = await openUdp(session, 10);
  const frame = Buffer.concat([
    protocol.encodeAddress({ host: '127.0.0.1', port: 53 }),
    Buffer.alloc(73, 0x61),
  ]);
  assert.equal(frame.length, 80);

  stream.onClientData(0, frame);
  assert.equal(stream.inboundCreditRemaining, 20);
  assert.equal(stream.txBytes, 80);
  stream.onClientData(1, frame);

  assert.equal(stream.dropped, 1);
  assert.equal(stream.aborted, true);
  assert.equal(stream.released, true);
  assert.equal(stream.closeReason, 'FLOW_CONTROL');
  assert.equal(stream.idleTimer, null);
  assert.equal(stream.inboundCreditTimer, null);
  assert.equal(session.streams.size, 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
  await sleep(5);
  assert.equal(stream.pendingResolves, 0);
  const closeFrames = messagesOfType(ws, protocol.TYPES.CLOSE, 10);
  assert.equal(closeFrames.length, 1);
  assert.equal(closeFrames[0].reason, 'FLOW_CONTROL');
});
