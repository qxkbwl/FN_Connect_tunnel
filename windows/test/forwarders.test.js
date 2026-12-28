'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { EventEmitter } = require('node:events');

const { Forwarders } = require('../src/forwarders');
const { createPortForward } = require('../src/portForward');

const log = { info() {}, warn() {}, error() {}, debug() {} };
const client = { openStream() { throw new Error('not used'); } };

test('apply starts SOCKS5 and forwards, and re-apply replaces them', async () => {
  const f = new Forwarders({ client, log });
  const first = await f.apply({ socks5: { enabled: true, host: '127.0.0.1', port: 0 }, portForwards: [] });
  assert.equal(f.running, true);
  assert.equal(first.socks5, '127.0.0.1:0');
  assert.deepEqual(first.failures, []);

  const second = await f.apply({
    socks5: { enabled: false, host: '127.0.0.1', port: 0 },
    portForwards: [{ listen: { host: '127.0.0.1', port: 0 }, target: { host: '10.0.0.1', port: 80 } }],
  });
  assert.equal(f.running, false);
  assert.equal(second.socks5, null);
  assert.equal(second.portForwards.length, 1);
  assert.equal(second.portForwards[0].target, '10.0.0.1:80');

  await f.close();
  assert.equal(f.running, false);
});

test('apply keeps going when one listener fails', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busy = blocker.address().port;
  try {
    const f = new Forwarders({ client, log });
    const r = await f.apply({
      socks5: { enabled: true, host: '127.0.0.1', port: busy },
      portForwards: [{ listen: { host: '127.0.0.1', port: 0 }, target: { host: '10.0.0.1', port: 80 } }],
    });
    assert.equal(r.socks5, null);
    assert.equal(r.failures.length, 1);
    assert.equal(r.failures[0].component, 'socks5');
    assert.equal(r.portForwards.length, 1);
    await f.close();
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test('a forward stream that closes before open releases the accepted socket', async () => {
  const stream = new EventEmitter();
  stream.write = () => true;
  stream.end = () => {};
  stream.close = () => {};
  const fakeClient = { openStream() { return stream; } };

  const fwd = createPortForward({
    listen: { host: '127.0.0.1', port: 0 },
    target: { host: '10.0.0.1', port: 80 },
    client: fakeClient,
    log,
  });
  await fwd.listen();
  const socket = net.connect(fwd.server.address().port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const closed = new Promise((resolve) => socket.once('close', resolve));
  stream.emit('close', 'ws_closed');
  await closed; // hangs the test if the socket is never destroyed
  await fwd.close();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, label) => {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${label}`);
};
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

class BridgeStream extends EventEmitter {
  constructor() {
    super();
    this.closed = false;
    this.closes = [];
  }
  write() { return true; }
  end() {}
  ackInbound() {}
  close(reason) {
    if (this.closed) return;
    this.closed = true;
    this.closes.push(reason);
    this.emit('close', reason);
  }
}

test('a local abort while the forward is still opening closes its stream', async () => {
  const stream = new BridgeStream();
  let onOpened;
  const opened = new Promise((resolve) => { onOpened = resolve; });
  const fakeClient = { openStream() { onOpened(); return stream; } };
  const fwd = createPortForward({
    listen: { host: '127.0.0.1', port: 0 },
    target: { host: '10.0.0.1', port: 80 },
    client: fakeClient,
    log,
  });
  await fwd.listen();
  const sock = net.connect(fwd.server.address().port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
  });
  await opened;
  sock.destroy();
  await waitFor(() => stream.closes.length > 0, 'forward stream close');
  assert.deepEqual(stream.closes, ['client_closed']);
  await withTimeout(fwd.close(), 500, 'forward close after early abort');
});

test('closing a port forward destroys live connections and resolves promptly', async () => {
  const stream = new BridgeStream();
  let onOpened;
  const opened = new Promise((resolve) => { onOpened = resolve; });
  const fakeClient = { openStream() { onOpened(); return stream; } };
  const fwd = createPortForward({
    listen: { host: '127.0.0.1', port: 0 },
    target: { host: '10.0.0.1', port: 80 },
    client: fakeClient,
    log,
  });
  await fwd.listen();
  const sock = net.connect(fwd.server.address().port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
  });
  await opened;
  await withTimeout(fwd.close(), 500, 'forward close with a live connection');
  await waitFor(() => stream.closed, 'stream closed by listener close');
  assert.deepEqual(stream.closes, ['client_closed']);
  assert.equal(fwd.server.listening, false);
  sock.destroy();
});

test('repeated forward apply and close release previous listeners and live streams', async () => {
  const streams = [];
  const fakeClient = {
    openStream() {
      const stream = new BridgeStream();
      streams.push(stream);
      return stream;
    },
  };
  const f = new Forwarders({ client: fakeClient, log });
  const wrappers = [];
  const sockets = [];
  for (let i = 0; i < 6; i++) {
    await f.apply({
      socks5: { enabled: false, host: '127.0.0.1', port: 0 },
      portForwards: [{ listen: { host: '127.0.0.1', port: 0 }, target: { host: '10.0.0.1', port: 80 } }],
    });
    const wrapper = f._forwards[0].server;
    wrappers.push(wrapper);
    assert.equal(wrapper.server.listening, true);
    const sock = net.connect(wrapper.server.address().port, '127.0.0.1');
    sockets.push(sock);
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    await waitFor(() => streams.length === i + 1, `stream ${i}`);
    streams[i].emit('open');
    // The next apply replaces this listener; after the loop close() does the last one.
    if (i > 0) {
      await waitFor(() => !wrappers[i - 1].server.listening, `old listener ${i - 1} closed`);
      await waitFor(() => streams[i - 1].closed, `old stream ${i - 1} closed`);
    }
    if (i === 5) {
      await withTimeout(f.close(), 500, 'forwarders close');
    }
  }
  for (const wrapper of wrappers) assert.equal(wrapper.server.listening, false);
  await waitFor(() => streams.every((stream) => stream.closed), 'all streams closed');
  for (const [i, stream] of streams.entries()) assert.equal(stream.closed, true, `stream ${i}: ${stream.closes}`);
  for (const sock of sockets) {
    await waitFor(() => sock.destroyed, 'client socket closed');
  }
});
