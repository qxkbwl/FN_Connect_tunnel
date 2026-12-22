'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { TunnelClient } = require('../src/tunnelClient');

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

test('inbound pause counter only pauses and resumes the WS once', () => {
  const { client, ws } = makeClient();
  client._pauseInbound();
  client._pauseInbound();
  assert.equal(ws.paused, true);
  client._resumeInbound();
  assert.equal(ws.paused, true, 'still paused while another stream is backed up');
  client._resumeInbound();
  assert.equal(ws.paused, false);
  client._resumeInbound(); // extra resume is a no-op, never goes negative
  assert.equal(client.inboundPaused, 0);
  client.disconnect();
});
