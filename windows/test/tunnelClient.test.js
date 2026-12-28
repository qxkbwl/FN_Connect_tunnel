'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { TunnelClient } = require('../src/tunnelClient');
const protocol = require('../src/protocol');

class FakeWebSocket extends EventEmitter {
  static OPEN = 1;
  static instances = [];

  constructor(url, opts) {
    super();
    this.url = url;
    this.opts = opts;
    this.readyState = 0;
    this.sent = [];
    this.pingCount = 0;
    this.terminated = false;
    this.paused = false;
    FakeWebSocket.instances.push(this);
  }

  send(buf) { this.sent.push(buf); }
  ping() { this.pingCount += 1; }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  terminate() {
    this.terminated = true;
    this.readyState = 3;
    this.emit('close', 1006, Buffer.from(''));
  }

  close(code = 1000, reason = '') {
    this.readyState = 3;
    this.emit('close', code, reason);
  }

  open() {
    this.readyState = 1;
    this.emit('open');
  }
}

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeClient(overrides = {}) {
  FakeWebSocket.instances = [];
  const client = new TunnelClient({
    entryUrl: 'ws://127.0.0.1:1',
    path: '/wisp/',
    token: 't',
    log,
    webSocketImpl: FakeWebSocket,
    limits: { heartbeatMs: 20, connectTimeoutMs: 1000 },
    ...overrides,
  });
  client.connect();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  return { client, ws };
}

test('a missing pong forces a reconnect', async () => {
  const { client, ws } = makeClient();
  await sleep(110); // three heartbeat intervals without any pong
  assert.equal(ws.terminated, true);
  assert.equal(client.state, 'BACKOFF');
  client.disconnect();
});

test('regular pongs keep the connection alive', async () => {
  const { client, ws } = makeClient();
  const pongs = setInterval(() => ws.emit('pong'), 10);
  await sleep(110);
  clearInterval(pongs);
  assert.equal(ws.terminated, false);
  assert.ok(ws.pingCount >= 2);
  client.disconnect();
});

test('a clock jump after sleep reconnects immediately', async () => {
  let clock = 1000;
  const { client, ws } = makeClient({ now: () => clock });
  await sleep(30);
  assert.equal(ws.terminated, false);
  clock += 60 * 1000; // the machine slept for a minute
  await sleep(40);
  assert.equal(ws.terminated, true);
  client.disconnect();
});

test('setToken reconnects an active connection and ignores an unchanged token', () => {
  const { client, ws } = makeClient();
  assert.equal(client.setToken('t'), false);
  assert.equal(ws.terminated, false);
  assert.equal(client.setToken('t2'), true);
  assert.equal(client.token, 't2');
  assert.equal(ws.terminated, true);
  client.disconnect();
});

test('setToken retries immediately from AUTH_REQUIRED', () => {
  const { client, ws } = makeClient();
  ws.close(1008, Buffer.from('auth required'));
  assert.equal(client.state, 'AUTH_REQUIRED');
  FakeWebSocket.instances = [];
  assert.equal(client.setToken('fresh'), true);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(FakeWebSocket.instances[0].opts.headers.authorization, 'Bearer fresh');
  client.disconnect();
});

test('the handshake carries the login cookie and setCookie reconnects', () => {
  const { client, ws } = makeClient({ cookie: 'sid=abc; theme=dark' });
  assert.equal(ws.opts.headers.cookie, 'sid=abc; theme=dark');
  assert.equal(client.setCookie('sid=abc; theme=dark'), false);
  assert.equal(ws.terminated, false);
  assert.equal(client.setCookie('sid=def'), true);
  assert.equal(client.cookie, 'sid=def');
  assert.equal(ws.terminated, true);
  client.disconnect();
});

test('a cookie with control characters is dropped, not forwarded', () => {
  const { client, ws } = makeClient({ cookie: 'sid=abc\r\nX-Injected: 1' });
  assert.equal(client.cookie, '');
  assert.equal(ws.opts.headers.cookie, undefined);
  assert.equal(client.setCookie('ok=1\r\nbad'), false);
  assert.equal(client.cookie, '');
  client.disconnect();
});

test('setCookie retries immediately from AUTH_REQUIRED', () => {
  const { client, ws } = makeClient();
  ws.close(1008, Buffer.from('auth required'));
  assert.equal(client.state, 'AUTH_REQUIRED');
  FakeWebSocket.instances = [];
  assert.equal(client.setCookie('sid=fresh'), true);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(FakeWebSocket.instances[0].opts.headers.cookie, 'sid=fresh');
  client.disconnect();
});

test('setEntryUrl reconnects an active connection and ignores an unchanged URL', () => {
  const { client, ws } = makeClient();
  assert.equal(client.setEntryUrl('ws://127.0.0.1:1/'), false);
  assert.equal(ws.terminated, false);
  assert.equal(client.setEntryUrl('ws://10.0.0.5:18081/'), true);
  assert.equal(client.entryUrl, 'ws://10.0.0.5:18081');
  assert.equal(ws.terminated, true);
  client.disconnect();
});

test('setEntryUrl retries immediately from AUTH_REQUIRED with the new target', () => {
  const { client, ws } = makeClient();
  ws.close(1008, Buffer.from('auth required'));
  assert.equal(client.state, 'AUTH_REQUIRED');
  FakeWebSocket.instances = [];
  assert.equal(client.setEntryUrl('ws://10.0.0.5:18081'), true);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(FakeWebSocket.instances[0].url, 'ws://10.0.0.5:18081/wisp/');
  client.disconnect();
});

test('inbound DATA is credited only after the consumer acknowledges it, without pausing the WS', async () => {
  const { client, ws } = makeClient({ limits: { heartbeatMs: 0, streamQueueBytes: 262144 } });
  const stream = client.openStream({ host: '10.0.0.1', port: 80 });
  let seen = null;
  stream.on('data', (bytes) => { seen = bytes; });
  client._onMessage(protocol.decodeMessage(
    protocol.encodeData({ streamId: stream.streamId, seq: 0, bytes: Buffer.from('hello') }),
  ));
  await sleep(10);
  assert.equal(seen.toString(), 'hello');
  assert.equal(ws.paused, false, 'the shared WebSocket must never be paused');
  const before = ws.sent.map((b) => protocol.decodeMessage(b)).filter((m) => m.typeCode === protocol.TYPES.CREDIT);
  assert.equal(before.length, 0, 'no credit before the consumer accepts the bytes');

  stream.ackInbound(5);
  stream.ackInbound(0); // zero/duplicate acks must not produce frames
  await sleep(10);
  const credits = ws.sent.map((b) => protocol.decodeMessage(b)).filter((m) => m.typeCode === protocol.TYPES.CREDIT);
  assert.equal(credits.length, 1);
  assert.equal(credits[0].streamId, stream.streamId);
  assert.equal(credits[0].bytes, 5);
  assert.equal(ws.paused, false);
  client.disconnect();
});

test('inbound DATA with no consumer is credited immediately', async () => {
  const { client, ws } = makeClient({ limits: { heartbeatMs: 0, streamQueueBytes: 262144 } });
  const stream = client.openStream({ host: '10.0.0.1', port: 80 });
  client._onMessage(protocol.decodeMessage(
    protocol.encodeData({ streamId: stream.streamId, seq: 0, bytes: Buffer.from('abcd') }),
  ));
  await sleep(10);
  const credits = ws.sent.map((b) => protocol.decodeMessage(b)).filter((m) => m.typeCode === protocol.TYPES.CREDIT);
  assert.equal(credits.length, 1);
  assert.equal(credits[0].bytes, 4);
  client.disconnect();
});

test('batched inbound acks merge into a single CREDIT frame per turn', async () => {
  const { client, ws } = makeClient({ limits: { heartbeatMs: 0, streamQueueBytes: 262144 } });
  const stream = client.openStream({ host: '10.0.0.1', port: 80 });
  stream.ackInbound(3);
  stream.ackInbound(4);
  stream.ackInbound(5);
  await sleep(10);
  const credits = ws.sent.map((b) => protocol.decodeMessage(b)).filter((m) => m.typeCode === protocol.TYPES.CREDIT);
  assert.equal(credits.length, 1);
  assert.equal(credits[0].bytes, 12);
  client.disconnect();
});

test('openStream refuses to queue an OPEN while the tunnel is down', () => {
  const client = new TunnelClient({
    entryUrl: 'ws://127.0.0.1:1',
    log,
    webSocketImpl: FakeWebSocket,
    limits: { heartbeatMs: 0 },
  });
  // No connect(): ws is null, so a silent _send drop would hang the caller.
  assert.throws(() => client.openStream({ host: '10.0.0.1', port: 80 }), /not connected/);
});

test('an unanswered OPEN times out instead of hanging forever and sends CLOSE', async () => {
  const { client, ws } = makeClient({ limits: { heartbeatMs: 0, openTimeoutMs: 20 } });
  const stream = client.openStream({ host: '10.0.0.1', port: 80 });
  const err = await new Promise((resolve) => stream.once('open-error', resolve));
  assert.equal(err, 'OPEN_TIMEOUT');
  assert.equal(stream.closed, true);
  assert.equal(client.streams.size, 0);
  const frames = ws.sent.map((b) => protocol.decodeMessage(b));
  const close = frames.find((m) => m.typeCode === protocol.TYPES.CLOSE && m.streamId === stream.streamId);
  assert.ok(close, 'gateway must be told to cancel the pending dial');
  assert.equal(close.reason, 'open_timeout');
  client.disconnect();
});

test('an OPEN_RESULT clears the open timeout', async () => {
  const { client } = makeClient({ limits: { heartbeatMs: 0, openTimeoutMs: 20 } });
  const stream = client.openStream({ host: '10.0.0.1', port: 80 });
  let errored = false;
  stream.on('open-error', () => { errored = true; });
  client._onMessage(protocol.decodeMessage(
    protocol.encodeOpenResult({ requestId: stream.streamId, ok: 1 }),
  ));
  await sleep(40);
  assert.equal(errored, false);
  assert.equal(stream.opened, true);
  client.disconnect();
});

class FakeResponse extends EventEmitter {
  constructor(statusCode, statusMessage = '') {
    super();
    this.statusCode = statusCode;
    this.statusMessage = statusMessage;
    this.headers = {};
    this.destroyed = false;
  }
  setEncoding() {}
  destroy() { this.destroyed = true; }
}

function fakeRequest() {
  const req = new EventEmitter();
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  return req;
}

test('a 403 handshake response lands in AUTH_REQUIRED and does not retry', async () => {
  const warnings = [];
  const testLog = {
    info() {}, warn(event, fields) { warnings.push({ event, fields }); },
    error() {}, debug() {}, child() { return this; },
  };
  const { client, ws } = makeClient({ log: testLog });
  const res = new FakeResponse(403, 'Forbidden');
  const req = fakeRequest();
  ws.emit('unexpected-response', req, res);
  res.emit('data', 'unauthorized\n');
  res.emit('end');
  assert.equal(client.state, 'AUTH_REQUIRED');
  assert.equal(client.reconnectTimer, null);
  assert.equal(res.destroyed, true);
  assert.equal(req.destroyed, true);
  const logged = warnings.find((w) => w.event === 'ws.unexpected_response');
  assert.ok(logged, 'the refusal is logged');
  assert.equal(logged.fields.statusCode, 403);
  assert.equal(logged.fields.body, 'unauthorized\n');
  await sleep(80);
  assert.equal(FakeWebSocket.instances.length, 1, '403 must not schedule a reconnect');
  client.disconnect();
});

test('a non-auth handshake refusal backs off and reconnects', async () => {
  const { client, ws } = makeClient();
  const res = new FakeResponse(502, 'Bad Gateway');
  const req = fakeRequest();
  ws.emit('unexpected-response', req, res);
  res.emit('end');
  assert.equal(client.state, 'BACKOFF');
  assert.ok(client.reconnectTimer, 'a retry is scheduled');
  assert.equal(res.destroyed, true);
  client.disconnect();
});

test('connect is idempotent while CONNECTING/READY and replaces a live socket that is not READY', () => {
  FakeWebSocket.instances = [];
  const client = new TunnelClient({
    entryUrl: 'ws://127.0.0.1:1',
    path: '/wisp/',
    token: 't',
    log,
    webSocketImpl: FakeWebSocket,
    limits: { heartbeatMs: 20, connectTimeoutMs: 1000 },
  });
  client.connect();
  client.connect();
  assert.equal(FakeWebSocket.instances.length, 1, 'a second connect while CONNECTING reuses the socket');
  const ws = FakeWebSocket.instances[0];
  ws.open();
  assert.equal(client.state, 'READY');
  client.connect();
  assert.equal(FakeWebSocket.instances.length, 1, 'a second connect while READY is a no-op');
  assert.equal(ws.terminated, false);
  assert.ok(client.heartbeatTimer);

  client._onMessage(protocol.decodeMessage(
    protocol.encodeState({ stateCode: protocol.STATE.AUTH_REQUIRED, err: 'auth required' }),
  ));
  assert.equal(client.state, 'AUTH_REQUIRED');
  const stream = client.openStream({ host: '10.0.0.1', port: 80 });
  const reasons = [];
  stream.on('close', (reason) => reasons.push(reason));
  client.connect();
  assert.equal(FakeWebSocket.instances.length, 2, 'an unusable live socket is replaced, not orphaned');
  const ws2 = FakeWebSocket.instances[1];
  assert.equal(ws.terminated, true);
  assert.equal(client.ws, ws2);
  assert.deepEqual(reasons, ['ws_replaced']);
  assert.equal(client.streams.size, 0);
  assert.equal(client.heartbeatTimer, null, 'the old heartbeat is stopped before the new socket opens');

  // Late events from the replaced socket must not reach the new connection or
  // throw just because no 'error' listener is attached.
  ws.emit('error', new Error('late error'));
  ws.emit('close', 1006, Buffer.from('late close'));
  ws.emit('pong');
  assert.equal(client.ws, ws2);
  assert.equal(client.state, 'CONNECTING');
  ws2.open();
  assert.equal(client.state, 'READY');
  assert.ok(client.heartbeatTimer, 'the replacement socket gets its own heartbeat');
  client.disconnect();
  assert.equal(client.heartbeatTimer, null);
});

test('disconnect clears reconnect/heartbeat timers and fails active streams', async () => {
  const { client, ws } = makeClient({ limits: { heartbeatMs: 1000, openTimeoutMs: 1000 } });
  const stream = client.openStream({ host: '10.0.0.1', port: 80 });
  assert.ok(stream.openTimer);
  assert.ok(client.heartbeatTimer);

  ws.terminate(); // unexpected close schedules a reconnect
  assert.equal(client.state, 'BACKOFF');
  assert.ok(client.reconnectTimer);
  assert.equal(client.heartbeatTimer, null);
  assert.equal(stream.closed, true);
  assert.equal(stream.openTimer, null);
  assert.equal(client.streams.size, 0);

  const instances = FakeWebSocket.instances.length;
  client.disconnect();
  assert.equal(client.reconnectTimer, null);
  assert.equal(client.heartbeatTimer, null);
  assert.equal(client.ws, null);
  assert.equal(client.state, 'DISCONNECTED');
  await sleep(30);
  assert.equal(FakeWebSocket.instances.length, instances, 'a cleared reconnect timer must not fire');
});

test('repeated connect/disconnect cycles release sockets, streams and timers', () => {
  FakeWebSocket.instances = [];
  const client = new TunnelClient({
    entryUrl: 'ws://127.0.0.1:1',
    path: '/wisp/',
    token: 't',
    log,
    webSocketImpl: FakeWebSocket,
    limits: { heartbeatMs: 20, openTimeoutMs: 1000 },
  });
  for (let i = 0; i < 25; i++) {
    client.connect();
    assert.equal(FakeWebSocket.instances.length, i + 1);
    const ws = FakeWebSocket.instances[i];
    ws.open();
    assert.equal(client.state, 'READY');
    assert.ok(client.heartbeatTimer);
    const stream = client.openStream({ host: '10.0.0.1', port: 80 });
    assert.equal(client.streams.size, 1);

    client.disconnect();
    assert.equal(ws.readyState, 3, 'the socket is closed on disconnect');
    assert.equal(client.ws, null);
    assert.equal(client.state, 'DISCONNECTED');
    assert.equal(client.streams.size, 0);
    assert.equal(client.pending.size, 0);
    assert.equal(stream.closed, true);
    assert.equal(stream.openTimer, null);
    assert.equal(client.heartbeatTimer, null);
    assert.equal(client.reconnectTimer, null);

    // Late events from the socket of the previous cycle are ignored.
    ws.emit('error', new Error('late error'));
    ws.emit('close', 1006, Buffer.from('late close'));
    assert.equal(client.state, 'DISCONNECTED');
    assert.equal(client.reconnectTimer, null);
  }
  assert.equal(FakeWebSocket.instances.length, 25);
});

