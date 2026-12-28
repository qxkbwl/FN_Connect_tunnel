'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const protocol = require('../src/protocol');
const { Session, Stream } = require('../src/wsHandler');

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
    stream_queue_bytes: 1000,
    device_queue_bytes: 5000,
    max_frame_bytes: 4096,
    metrics_interval_sec: 0,
    heartbeat_interval_sec: 0,
    dial_timeout_ms: 1000,
    udp_idle_timeout_ms: 1000,
    max_udp_payload_bytes: 100,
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

function makeFakeWs() {
  const ws = {
    readyState: 1,
    sentFrames: [],
    pendingCallbacks: [],
    send(frame, _opts, cb) {
      this.sentFrames.push(frame);
      if (typeof cb === 'function') this.pendingCallbacks.push({ frame, cb });
    },
  };
  ws.flushNext = () => {
    const item = ws.pendingCallbacks.shift();
    if (!item) return false;
    item.cb();
    return true;
  };
  ws.flushAll = () => {
    let count = 0;
    while (ws.pendingCallbacks.length) {
      const item = ws.pendingCallbacks.shift();
      item.cb();
      count += 1;
      if (count > 10000) throw new Error('flush loop did not settle');
    }
    return count;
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
  return new Session({
    ws,
    device: { deviceId: 'd' },
    connectionId: 'c',
    log,
    config: { policy: { limits } },
    acl: null,
    gateway,
  });
}

function makeTargetSocket({ writeResult = true } = {}) {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.writeResult = writeResult;
  socket.paused = false;
  socket.pauseCount = 0;
  socket.resumeCount = 0;
  socket.writes = [];
  socket.write = (buf) => {
    socket.writes.push(Buffer.from(buf));
    return socket.writeResult;
  };
  socket.end = () => {};
  socket.destroy = () => {
    socket.destroyed = true;
  };
  socket.pause = () => {
    socket.paused = true;
    socket.pauseCount += 1;
  };
  socket.resume = () => {
    socket.paused = false;
    socket.resumeCount += 1;
  };
  return socket;
}

function addStream(session, gateway, streamId, socket) {
  const stream = new Stream({ session, socket, streamId, log });
  session.streams.set(streamId, stream);
  gateway.activeStreams += 1;
  gateway.streamsByDevice.set(
    'd',
    (gateway.streamsByDevice.get('d') || 0) + 1,
  );
  return stream;
}

function dataMessages(ws) {
  return ws.sentFrames
    .map((frame) => protocol.decodeMessage(frame))
    .filter((msg) => msg.typeCode === protocol.TYPES.DATA);
}

function totalDataBytes(ws, streamId = null) {
  return dataMessages(ws)
    .filter((msg) => streamId === null || msg.streamId === streamId)
    .reduce((total, msg) => total + msg.bytes.length, 0);
}

test('unsolicited CREDIT cannot grow the stream send buffer past stream_queue_bytes', () => {
  const limits = makeLimits({ stream_queue_bytes: 1000, device_queue_bytes: 10000 });
  const ws = makeFakeWs();
  const gateway = makeGateway();
  const session = makeSession(ws, limits, gateway);
  const socket = makeTargetSocket();
  const stream = addStream(session, gateway, 1, socket);

  socket.emit('data', Buffer.alloc(5000, 0x61));
  assert.equal(totalDataBytes(ws, 1), 1000);
  assert.equal(dataMessages(ws).length, 1);
  assert.equal(stream.queued, 1000);
  assert.equal(session.queuedTotal, 1000);
  assert.equal(socket.paused, true, 'target socket is paused at the window limit');

  for (let i = 0; i < 5; i += 1) {
    session.onMessage(protocol.encodeCredit({ streamId: 1, bytes: 500000 }), true);
  }
  assert.equal(totalDataBytes(ws, 1), 1000, 'in-flight bytes still consume the window');
  assert.equal(dataMessages(ws).length, 1);
  assert.equal(stream.queued, 1000);
  assert.equal(socket.paused, true);

  assert.equal(ws.flushStreamData(1), true);
  assert.equal(socket.resumeCount, 1, 'socket resumes once send callbacks free the window');
  assert.equal(totalDataBytes(ws, 1), 2000, 'queued data resumes after the callback flushes');
  assert.equal(stream.queued, 1000);
  assert.equal(session.queuedTotal, 1000);
  assert.equal(socket.paused, true);

  for (let i = 0; i < 3; i += 1) {
    session.onMessage(protocol.encodeCredit({ streamId: 1, bytes: 500000 }), true);
  }
  assert.equal(totalDataBytes(ws, 1), 2000);

  stream.abort('TEST_DONE');
  assert.equal(session.streams.size, 0);
  assert.equal(session.queuedTotal, 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
});

test('device_queue_bytes caps aggregate buffered DATA and waking resumes other streams', () => {
  const limits = makeLimits({ stream_queue_bytes: 1000, device_queue_bytes: 1200 });
  const ws = makeFakeWs();
  const gateway = makeGateway();
  const session = makeSession(ws, limits, gateway);
  const socket1 = makeTargetSocket();
  const socket2 = makeTargetSocket();
  addStream(session, gateway, 1, socket1);
  addStream(session, gateway, 2, socket2);

  socket1.emit('data', Buffer.alloc(5000, 0x61));
  assert.equal(totalDataBytes(ws, 1), 1000);
  assert.equal(session.queuedTotal, 1000);
  assert.equal(socket1.paused, true);

  socket2.emit('data', Buffer.alloc(5000, 0x62));
  assert.equal(totalDataBytes(ws, 2), 200, 'device window leaves only 200 bytes');
  assert.equal(session.queuedTotal, 1200);
  assert.equal(socket2.paused, true, 'paused because the device window is full');

  session.onMessage(protocol.encodeCredit({ streamId: 2, bytes: 500000 }), true);
  assert.equal(totalDataBytes(ws, 2), 200, 'no DATA while the device window is full');

  assert.equal(ws.flushStreamData(2), true);
  assert.equal(session.queuedTotal, 1200, 'wake-up refills the freed 200-byte device room');
  assert.equal(totalDataBytes(ws, 2), 400, 'second stream resumed after the device queue drained');
  assert.ok(socket2.resumeCount >= 1);
  assert.equal(socket1.resumeCount, 0, 'stream over its own cap stays paused');

  for (const stream of session.streams.values()) stream.abort('TEST_DONE');
  assert.equal(session.streams.size, 0);
  assert.equal(session.queuedTotal, 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
  assert.equal(socket1.destroyed, true);
  assert.equal(socket2.destroyed, true);
});

test('normal release and abort clear stream maps, timers and target socket listeners', () => {
  const limits = makeLimits({ stream_queue_bytes: 1000, device_queue_bytes: 5000 });
  const ws = makeFakeWs();
  const gateway = makeGateway();
  const session = makeSession(ws, limits, gateway);
  const socket = makeTargetSocket();
  const stream = addStream(session, gateway, 1, socket);

  socket.emit('data', Buffer.from('hello'));
  socket.emit('end');
  assert.ok(stream.halfCloseTimer, 'half-close timer is armed after target END');
  socket.emit('close');
  assert.equal(stream.halfCloseTimer, null, 'target close clears the half-close timer');
  assert.ok(stream.closeFlushTimer, 'waiting for flush is bounded by a timer');
  assert.equal(session.streams.size, 1);

  ws.flushAll();
  assert.equal(stream.released, true);
  assert.equal(session.streams.size, 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
  assert.equal(session.queuedTotal, 0);
  assert.equal(socket.destroyed, true);
  assert.equal(socket.listenerCount('data'), 0);
  assert.equal(socket.listenerCount('end'), 0);
  assert.equal(socket.listenerCount('close'), 0);
  assert.equal(socket.listenerCount('drain'), 0);
  assert.equal(socket.listenerCount('error'), 1, 'only the leak-free error swallow remains');
  assert.equal(stream.closeFlushTimer, null);
  assert.equal(stream.halfCloseTimer, null);

  const socket2 = makeTargetSocket();
  const stream2 = addStream(session, gateway, 2, socket2);
  stream2.onClientData(0, Buffer.from('abcdef'));
  assert.equal(socket2.writes.length, 1);
  assert.ok(stream2.inboundCreditTimer, 'inbound credit batching is scheduled');
  assert.equal(stream2.inboundCreditPending, 6);

  stream2.abort('TEST_ABORT');
  assert.equal(stream2.released, true);
  assert.equal(session.streams.size, 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
  assert.equal(session.queuedTotal, 0);
  assert.equal(socket2.destroyed, true);
  assert.equal(socket2.listenerCount('data'), 0);
  assert.equal(socket2.listenerCount('end'), 0);
  assert.equal(socket2.listenerCount('close'), 0);
  assert.equal(socket2.listenerCount('drain'), 0);
  assert.equal(stream2.inboundCreditTimer, null);
  assert.equal(stream2.inboundCreditScheduled, false);
  assert.equal(stream2.inboundCreditPending, 0);
  socket2.emit('data', Buffer.from('ignored'));
  assert.equal(socket2.writes.length, 1);
});

test('closed target waiting for client credit is released after close_flush_timeout_ms', async () => {
  const limits = makeLimits({
    stream_queue_bytes: 1000,
    device_queue_bytes: 5000,
    close_flush_timeout_ms: 30,
  });
  const ws = makeFakeWs();
  const gateway = makeGateway();
  const session = makeSession(ws, limits, gateway);
  const socket = makeTargetSocket();
  const stream = addStream(session, gateway, 1, socket);

  socket.emit('data', Buffer.alloc(5000, 0x61));
  assert.equal(totalDataBytes(ws, 1), 1000);
  socket.emit('end');
  assert.ok(stream.halfCloseTimer);
  socket.emit('close');
  assert.equal(stream.halfCloseTimer, null);
  assert.ok(stream.closeFlushTimer);
  assert.equal(session.streams.size, 1);

  await waitUntil(() => session.streams.size === 0, 1000, 'close flush timeout cleanup');
  assert.equal(stream.released, true);
  assert.equal(stream.aborted, true);
  assert.equal(session.queuedTotal, 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
  assert.equal(socket.destroyed, true);
  assert.equal(stream.closeFlushTimer, null);
  assert.equal(socket.listenerCount('data'), 0);
  assert.equal(socket.listenerCount('end'), 0);
  assert.equal(socket.listenerCount('close'), 0);
  assert.equal(socket.listenerCount('drain'), 0);
  const closeFrames = ws.sentFrames
    .map((frame) => protocol.decodeMessage(frame))
    .filter((msg) => msg.typeCode === protocol.TYPES.CLOSE && msg.streamId === 1);
  assert.ok(closeFrames.length >= 1, 'client is told the stream was closed');
});

test('inbound DATA beyond the granted window closes the stream without writing to target', () => {
  const limits = makeLimits({ stream_queue_bytes: 100, device_queue_bytes: 1000 });
  const ws = makeFakeWs();
  const gateway = makeGateway();
  const session = makeSession(ws, limits, gateway);
  const socket = makeTargetSocket();
  const stream = addStream(session, gateway, 1, socket);

  stream.start();
  stream.onClientData(0, Buffer.alloc(80, 0x61));
  assert.equal(socket.writes.length, 1);
  assert.equal(stream.txBytes, 80);
  assert.equal(stream.inboundCreditRemaining, 20);

  stream.onClientData(1, Buffer.alloc(30, 0x62));
  assert.equal(socket.writes.length, 1, 'bytes over the window are never written');
  assert.equal(stream.txBytes, 80);
  assert.equal(stream.aborted, true);
  assert.equal(stream.released, true);
  assert.equal(session.streams.size, 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
  assert.equal(stream.inboundCreditTimer, null);
  const closeFrames = ws.sentFrames
    .map((frame) => protocol.decodeMessage(frame))
    .filter((msg) => msg.typeCode === protocol.TYPES.CLOSE && msg.streamId === 1);
  assert.equal(closeFrames.length, 1);
  assert.equal(closeFrames[0].reason, 'FLOW_CONTROL');
});

test('target socket backpressure withholds inbound CREDIT until drain', async () => {
  const limits = makeLimits({ stream_queue_bytes: 100, device_queue_bytes: 1000 });
  const ws = makeFakeWs();
  const gateway = makeGateway();
  const session = makeSession(ws, limits, gateway);
  const socket = makeTargetSocket({ writeResult: false });
  const stream = addStream(session, gateway, 1, socket);

  stream.start();
  const creditBefore = ws.sentFrames
    .map((frame) => protocol.decodeMessage(frame))
    .filter((msg) => msg.typeCode === protocol.TYPES.CREDIT).length;
  stream.onClientData(0, Buffer.alloc(60, 0x61));
  assert.equal(socket.writes.length, 1);
  assert.equal(stream.inboundCreditBlocked, true);
  assert.equal(stream.inboundCreditPending, 60);
  await new Promise((resolve) => setImmediate(resolve));
  const creditWhileBlocked = ws.sentFrames
    .map((frame) => protocol.decodeMessage(frame))
    .filter((msg) => msg.typeCode === protocol.TYPES.CREDIT).length;
  assert.equal(creditWhileBlocked, creditBefore, 'no CREDIT is returned while write is backpressured');
  assert.equal(stream.inboundCreditRemaining, 40);

  socket.writeResult = true;
  socket.emit('drain');
  await new Promise((resolve) => setImmediate(resolve));
  const credits = ws.sentFrames
    .map((frame) => protocol.decodeMessage(frame))
    .filter((msg) => msg.typeCode === protocol.TYPES.CREDIT);
  assert.equal(credits.at(-1).streamId, 1);
  assert.equal(credits.at(-1).bytes, 60);
  assert.equal(stream.inboundCreditRemaining, 100);
  assert.equal(stream.inboundCreditPending, 0);
  assert.equal(stream.inboundCreditBlocked, false);

  stream.onClientData(1, Buffer.alloc(100, 0x62));
  assert.equal(socket.writes.length, 2);
  assert.equal(stream.inboundCreditRemaining, 0);

  stream.abort('TEST_DONE');
  assert.equal(session.streams.size, 0);
  assert.equal(gateway.activeStreams, 0);
  assert.equal(gateway.streamsByDevice.size, 0);
});
