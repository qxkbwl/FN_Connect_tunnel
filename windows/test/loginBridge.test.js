'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { LoginBridge, validToken } = require('../src/loginBridge');

const log = { info() {}, warn() {}, error() {}, debug() {} };

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

function makeBridge(overrides = {}) {
  const client = {
    token: '',
    setToken(t) {
      const changed = t !== this.token;
      this.token = t;
      return changed;
    },
  };
  const children = [];
  const bridge = new LoginBridge({
    helperPath: 'C:\\app\\WebViewLogin.exe',
    tokenFile: 'C:\\data\\token.bin',
    url: 'https://fn.example.com/',
    approvedOrigin: 'https://fn.example.com',
    client,
    log,
    existsSync: () => true,
    spawnImpl: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
    ...overrides,
  });
  return { bridge, client, children };
}

test('validToken enforces length and rejects whitespace/control characters', () => {
  assert.equal(validToken('abcdefgh'), true);
  assert.equal(validToken('a'.repeat(512)), true);
  assert.equal(validToken('abcdefg'), false);
  assert.equal(validToken('a'.repeat(513)), false);
  assert.equal(validToken('abcd efgh'), false);
  assert.equal(validToken('abcd\tefgh'), false);
  assert.equal(validToken('abcd\x00efgh'), false);
  assert.equal(validToken(undefined), false);
});

test('open launches the helper with the approved origin, callback and a fresh nonce', () => {
  const { bridge, children } = makeBridge();
  const res = bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  assert.equal(res.running, true);
  assert.equal(children.length, 1);
  assert.match(bridge.nonce, /^[0-9a-f]{32}$/);
  assert.deepEqual(bridge.status().approvedOrigin, 'https://fn.example.com');
  assert.equal(bridge.status().running, true);
});

test('open refuses a non-loopback callback', () => {
  const { bridge, children } = makeBridge();
  assert.throws(() => bridge.open({ callbackUrl: 'http://10.0.0.1:18090/api/login/token' }), /loopback/);
  assert.throws(() => bridge.open({ callbackUrl: 'https://127.0.0.1:18090/api/login/token' }), /loopback/);
  assert.equal(children.length, 0);
});

test('open refuses to start when the helper is missing', () => {
  const { bridge } = makeBridge({ existsSync: () => false });
  assert.equal(bridge.available(), false);
  assert.throws(() => bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' }), /not found/);
});

test('acceptToken rejects a wrong nonce and keeps the client token', () => {
  const { bridge, client } = makeBridge();
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  assert.throws(() => bridge.acceptToken({ token: 'abcdefgh', nonce: 'nope' }), /nonce/);
  assert.equal(client.token, '');
});

test('acceptToken accepts exactly one token per launch', () => {
  const { bridge, client } = makeBridge();
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  const nonce = bridge.nonce;
  assert.deepEqual(bridge.acceptToken({ token: 'abcdefgh', nonce }), { ok: true });
  assert.equal(client.token, 'abcdefgh');
  assert.throws(() => bridge.acceptToken({ token: 'ijklmnop', nonce }), /nonce/);
  assert.equal(client.token, 'abcdefgh');
});

test('acceptToken rejects a malformed token even with the right nonce', () => {
  const { bridge, client } = makeBridge();
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  assert.throws(() => bridge.acceptToken({ token: 'bad token', nonce: bridge.nonce }), /invalid token/);
  assert.equal(client.token, '');
});

test('loadSavedToken returns the DPAPI token through the helper', () => {
  const calls = [];
  const { bridge } = makeBridge({
    spawnSyncImpl: (cmd, args) => {
      calls.push([cmd, args]);
      return { status: 0, stdout: 'saved-token-123' };
    },
  });
  assert.equal(bridge.loadSavedToken(), 'saved-token-123');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], ['read-token', '--token-file', 'C:\\data\\token.bin']);
});

test('loadSavedToken returns null on helper failure or invalid output', () => {
  const failing = makeBridge({ spawnSyncImpl: () => ({ status: 1, stdout: '' }) });
  assert.equal(failing.bridge.loadSavedToken(), null);
  const invalid = makeBridge({ spawnSyncImpl: () => ({ status: 0, stdout: 'has space' }) });
  assert.equal(invalid.bridge.loadSavedToken(), null);
  const missing = makeBridge({ existsSync: () => false });
  assert.equal(missing.bridge.loadSavedToken(), null);
});

test('close kills a running helper and forgets the nonce', () => {
  const { bridge, children } = makeBridge();
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  bridge.close();
  assert.equal(children[0].killed, true);
  assert.equal(bridge.nonce, null);
  assert.equal(bridge.status().running, false);
});
