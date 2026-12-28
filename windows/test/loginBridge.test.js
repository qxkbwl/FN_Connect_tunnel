'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { LoginBridge, validToken, validCookie } = require('../src/loginBridge');

const log = { info() {}, warn() {}, error() {}, debug() {} };

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.killed = false;
  child.kill = () => { child.killed = true; };
  child.stderr = new EventEmitter();
  return child;
}

function makeBridge(overrides = {}) {
  const client = {
    token: '',
    cookie: '',
    setToken(t) {
      const changed = t !== this.token;
      this.token = t;
      return changed;
    },
    setCookie(c) {
      const changed = c !== this.cookie;
      this.cookie = c;
      return changed;
    },
  };
  const children = [];
  const spawnCalls = [];
  const bridge = new LoginBridge({
    helperPath: 'C:\\app\\WebViewLogin.exe',
    tokenFile: 'C:\\data\\token.bin',
    cookieFile: 'C:\\data\\cookies.bin',
    url: 'https://fn.example.com/',
    approvedOrigin: 'https://fn.example.com',
    client,
    log,
    existsSync: () => true,
    spawnImpl: (cmd, args) => {
      spawnCalls.push(args);
      const child = fakeChild();
      children.push(child);
      return child;
    },
    ...overrides,
  });
  return { bridge, client, children, spawnCalls };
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

test('validCookie keeps single-line cookies and rejects CR/LF', () => {
  assert.equal(validCookie('sid=abc; theme=dark'), true);
  assert.equal(validCookie('sid=abc\r\nX-Bad: 1'), false);
  assert.equal(validCookie(''), false);
  assert.equal(validCookie(undefined), false);
  assert.equal(validCookie('a'.repeat(16385)), false);
});

test('open passes the cookie file to the helper', () => {
  const { bridge, spawnCalls } = makeBridge();
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  const args = spawnCalls[0];
  const i = args.indexOf('--cookie-file');
  assert.notEqual(i, -1);
  assert.equal(args[i + 1], 'C:\\data\\cookies.bin');
});

test('saveToken stores a valid token through the helper', () => {
  const calls = [];
  const { bridge } = makeBridge({
    spawnSyncImpl: (cmd, args, opts) => { calls.push({ args, input: opts.input }); return { status: 0 }; },
  });
  assert.equal(bridge.saveToken('test-token-please-change-123456'), true);
  assert.deepEqual(calls[0].args.slice(0, 2), ['save-token', '--token-file']);
  assert.equal(calls[0].input, 'test-token-please-change-123456');
  assert.equal(bridge.saveToken('bad token'), false);
  assert.equal(bridge.saveToken('short'), false);
  assert.equal(calls.length, 1);
});

test('acceptToken stores and applies the login cookie', () => {
  const calls = [];
  const { bridge, client } = makeBridge({
    spawnSyncImpl: (cmd, args, opts) => {
      calls.push({ args, input: opts && opts.input });
      return { status: 0 };
    },
  });
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  const nonce = bridge.nonce;
  bridge.acceptToken({ token: 'abcdefgh', nonce, cookie: 'sid=abc; theme=dark' });
  assert.equal(client.cookie, 'sid=abc; theme=dark');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['save-cookies', '--cookie-file', 'C:\\data\\cookies.bin']);
  assert.equal(calls[0].input, 'sid=abc; theme=dark');
});

test('acceptToken rejects a cookie with control characters', () => {
  const { bridge, client } = makeBridge();
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  assert.throws(() => bridge.acceptToken({ token: 'abcdefgh', nonce: bridge.nonce, cookie: 'a=1\r\nb=2' }), /invalid cookie/);
  assert.equal(client.cookie, '');
});

test('loadSavedCookies reads the cookie header through the helper', () => {
  const calls = [];
  const { bridge } = makeBridge({
    spawnSyncImpl: (cmd, args) => {
      calls.push(args);
      return { status: 0, stdout: 'sid=saved' };
    },
  });
  assert.equal(bridge.loadSavedCookies(), 'sid=saved');
  assert.deepEqual(calls[0], ['read-cookies', '--cookie-file', 'C:\\data\\cookies.bin']);
});

test('loadSavedCookies returns null on helper failure or invalid output', () => {
  const failing = makeBridge({ spawnSyncImpl: () => ({ status: 1, stdout: '' }) });
  assert.equal(failing.bridge.loadSavedCookies(), null);
  const invalid = makeBridge({ spawnSyncImpl: () => ({ status: 0, stdout: 'a=1\r\nb=2' }) });
  assert.equal(invalid.bridge.loadSavedCookies(), null);
});

test('close kills a running helper and forgets the nonce', () => {
  const { bridge, children } = makeBridge();
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  bridge.close();
  assert.equal(children[0].killed, true);
  assert.equal(bridge.nonce, null);
  assert.equal(bridge.status().running, false);
});

test('open derives the entry callback and passes it to the helper', () => {
  const { bridge, spawnCalls } = makeBridge();
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  const args = spawnCalls[0];
  const i = args.indexOf('--entry-callback');
  assert.notEqual(i, -1);
  assert.equal(args[i + 1], 'http://127.0.0.1:18090/api/login/entry');
});

test('open accepts an explicit loopback entry callback and rejects a remote one', () => {
  const { bridge, spawnCalls } = makeBridge();
  assert.throws(() => bridge.open({
    callbackUrl: 'http://127.0.0.1:18090/api/login/token',
    entryCallbackUrl: 'http://10.0.0.1:18090/api/login/entry',
  }), /entry callback/);
  assert.equal(spawnCalls.length, 0);
  bridge.open({
    callbackUrl: 'http://127.0.0.1:18090/api/login/token',
    entryCallbackUrl: 'http://127.0.0.1:18090/custom-entry',
  });
  const args = spawnCalls[0];
  const i = args.indexOf('--entry-callback');
  assert.equal(args[i + 1], 'http://127.0.0.1:18090/custom-entry');
});

test('checkEntryNonce validates the launch nonce without consuming it', () => {
  const { bridge } = makeBridge();
  assert.throws(() => bridge.checkEntryNonce('nope'), /nonce/);
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  const nonce = bridge.nonce;
  bridge.checkEntryNonce(nonce);
  bridge.checkEntryNonce(nonce);
  assert.throws(() => bridge.checkEntryNonce('nope'), /nonce/);
  bridge.close();
  assert.throws(() => bridge.checkEntryNonce(nonce), /nonce/);
});

test('gateway discovery on exit records the entry, applies cookie and reconnects', () => {
  let connects = 0;
  const client = {
    token: '',
    cookie: '',
    state: 'DISCONNECTED',
    setToken(t) { this.token = t; return false; },
    setCookie(c) { const changed = c !== this.cookie; this.cookie = c; return changed; },
    connect() { connects += 1; },
  };
  const { bridge, children } = makeBridge({
    client,
    spawnSyncImpl: () => ({ status: 0, stdout: 'sid=fresh' }),
  });
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  bridge.noteEntryUrl('wss://abc-0.example-fn-id.5ddd.com');
  assert.equal(bridge.status().lastEntryUrl, 'wss://abc-0.example-fn-id.5ddd.com');
  children[0].emit('exit', 0);
  assert.equal(bridge.status().lastResult, 'gateway_discovered');
  assert.equal(bridge.status().completionSeq, 1);
  assert.equal(client.cookie, 'sid=fresh');
  assert.equal(connects, 1);
});

test('exit without gateway discovery increments completion and reconnects once', () => {
  let connects = 0;
  const client = {
    token: '',
    cookie: '',
    state: 'AUTH_REQUIRED',
    setToken(t) { this.token = t; return false; },
    setCookie(c) { this.cookie = c; return true; },
    connect() { connects += 1; },
  };
  const { bridge, children } = makeBridge({
    client,
    spawnSyncImpl: () => ({ status: 0, stdout: 'sid=fresh' }),
  });
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  children[0].emit('exit', 0);
  assert.equal(bridge.status().lastResult, 'token_delivered');
  assert.equal(bridge.status().completionSeq, 1);
  assert.equal(connects, 1);
});

test('closing the login window without success does not auto-connect', () => {
  let connects = 0;
  const client = {
    token: '',
    cookie: '',
    state: 'DISCONNECTED',
    setToken(t) { this.token = t; return false; },
    setCookie(c) { this.cookie = c; return true; },
    connect() { connects += 1; },
  };
  const { bridge, children } = makeBridge({ client });
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  children[0].emit('exit', 2);
  assert.equal(bridge.status().lastResult, 'window_closed');
  assert.equal(bridge.status().completionSeq, 0);
  assert.equal(connects, 0);
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('beforeConnect rejection blocks post-login auto-connect and records lastError', async () => {
  let connects = 0;
  const client = {
    token: '',
    cookie: '',
    state: 'DISCONNECTED',
    setToken(t) { this.token = t; return false; },
    setCookie(c) { this.cookie = c; return true; },
    connect() { connects += 1; },
  };
  const reason = '已经在内网，不能启动隧道服务（网关入口与当前局域网 192.0.2.65/24 在同一网段）';
  const { bridge, children } = makeBridge({
    client,
    beforeConnect: async () => reason,
    spawnSyncImpl: () => ({ status: 0, stdout: 'sid=fresh' }),
  });
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  bridge.noteEntryUrl('wss://abc-0.example-fn-id.5ddd.com');
  children[0].emit('exit', 0);
  await tick();
  assert.equal(connects, 0);
  assert.equal(bridge.status().lastResult, 'gateway_discovered');
  assert.equal(bridge.status().completionSeq, 1);
  assert.equal(bridge.status().lastError, reason);
});

test('beforeConnect returning an empty message allows post-login auto-connect', async () => {
  let connects = 0;
  const client = {
    token: '',
    cookie: '',
    state: 'DISCONNECTED',
    setToken(t) { this.token = t; return false; },
    setCookie(c) { this.cookie = c; return true; },
    connect() { connects += 1; },
  };
  const { bridge, children } = makeBridge({
    client,
    beforeConnect: async () => '',
    spawnSyncImpl: () => ({ status: 0, stdout: 'sid=fresh' }),
  });
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  children[0].emit('exit', 0);
  await tick();
  assert.equal(connects, 1);
  assert.equal(bridge.status().completionSeq, 1);
  assert.equal(bridge.status().lastError, null);
});

test('helper stderr logging is bounded and its listener is detached on close and exit', () => {
  const logs = [];
  const testLog = {
    info(event, fields) { if (event === 'login.helper_log') logs.push(fields.line); },
    warn() {}, error() {}, debug() {},
  };
  const { bridge, children } = makeBridge({ log: testLog });
  const url = { callbackUrl: 'http://127.0.0.1:18090/api/login/token' };
  bridge.open(url);
  const stderr = children[0].stderr;
  assert.equal(stderr.listenerCount('data'), 1);

  stderr.emit('data', Buffer.from('a'.repeat(200000)));
  assert.equal(logs.length, 1, 'one overlong line is emitted once, truncated');
  assert.ok(logs[0].length <= 64 * 1024 + ' [truncated]'.length);
  assert.match(logs[0], /\[truncated\]$/);

  stderr.emit('data', Buffer.from('dropped-tail\nnext-line\n'));
  assert.equal(logs.length, 2, 'the rest of the overlong line is discarded until its newline');
  assert.equal(logs[1], 'next-line');
  assert.ok(!logs.some((line) => line.includes('dropped-tail')));

  bridge.close();
  assert.equal(stderr.listenerCount('data'), 0, 'close detaches the stderr pipe listener');

  bridge.open(url);
  const stderr2 = children[1].stderr;
  assert.equal(stderr2.listenerCount('data'), 1);
  children[1].emit('exit', 2);
  assert.equal(stderr2.listenerCount('data'), 0, 'exit detaches the stderr pipe listener');
});

test('a late exit or error from a closed helper does not clobber a newer login', () => {
  let connects = 0;
  const client = {
    token: '',
    cookie: '',
    state: 'DISCONNECTED',
    setToken(t) { this.token = t; return false; },
    setCookie(c) { this.cookie = c; return true; },
    connect() { connects += 1; },
  };
  const { bridge, children } = makeBridge({
    client,
    spawnSyncImpl: () => ({ status: 0, stdout: 'sid=fresh' }),
  });
  const url = { callbackUrl: 'http://127.0.0.1:18090/api/login/token' };
  bridge.open(url);
  const firstNonce = bridge.nonce;
  bridge.close();
  assert.equal(children[0].killed, true);

  bridge.open(url);
  const secondNonce = bridge.nonce;
  assert.notEqual(secondNonce, firstNonce);
  assert.equal(bridge.child, children[1]);

  // The old helper's exit (e.g. delivered after kill) must be ignored entirely.
  children[0].emit('exit', 0);
  assert.equal(bridge.child, children[1]);
  assert.equal(bridge.nonce, secondNonce, 'the new launch keeps its nonce');
  assert.equal(bridge.status().completionSeq, 0);
  assert.equal(bridge.status().lastResult, null);
  assert.equal(connects, 0);
  children[0].emit('error', new Error('late error'));
  assert.equal(bridge.lastError, null);
  assert.equal(bridge.child, children[1]);
  assert.equal(bridge.nonce, secondNonce);

  // The current helper still completes normally.
  children[1].emit('exit', 0);
  assert.equal(bridge.child, null);
  assert.equal(bridge.nonce, null);
  assert.equal(bridge.status().completionSeq, 1);
  assert.equal(bridge.status().lastResult, 'token_delivered');
  assert.equal(connects, 1);
});

test('a synchronous spawn failure clears the launch state and records the error', () => {
  const { bridge } = makeBridge({
    spawnImpl: () => { throw new Error('spawn ENOENT'); },
  });
  assert.throws(
    () => bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' }),
    /spawn ENOENT/,
  );
  assert.equal(bridge.nonce, null);
  assert.equal(bridge.child, null);
  assert.equal(bridge._launchEntryUrl, null);
  assert.match(bridge.lastError, /spawn ENOENT/);
  assert.equal(bridge.status().running, false);
});

test('blockLan kills the helper, clears the nonce and records a LAN block', () => {
  let connects = 0;
  const client = {
    token: '',
    cookie: '',
    state: 'DISCONNECTED',
    setToken() { return false; },
    setCookie() { return false; },
    connect() { connects += 1; },
  };
  const { bridge, children } = makeBridge({ client });
  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  const message = bridge.blockLan('已经在内网，不能启动隧道服务；不能登录飞牛账号');
  assert.equal(message, '已经在内网，不能启动隧道服务；不能登录飞牛账号');
  assert.equal(children[0].killed, true);
  assert.equal(bridge.child, null);
  assert.equal(bridge.nonce, null);
  assert.equal(connects, 0);
  const st = bridge.status();
  assert.equal(st.running, false);
  assert.equal(st.lanBlocked, true);
  assert.equal(st.blockedSeq, 1);
  assert.equal(st.lastResult, 'gateway_blocked_lan');
  assert.match(st.lastError, /不能登录飞牛账号/);
  // A late exit event from the killed helper must not trigger auto-connect.
  children[0].emit('exit', 0);
  assert.equal(connects, 0);
  assert.equal(bridge.status().completionSeq, 0);

  bridge.open({ callbackUrl: 'http://127.0.0.1:18090/api/login/token' });
  assert.equal(bridge.status().lanBlocked, false, 'new launch clears the active LAN block');
  assert.equal(bridge.status().blockedSeq, 1, 'blocked sequence stays monotonic for UI notices');
});
