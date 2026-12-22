'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, parseListen, normalizePath, ConfigError } = require('../src/config');

test('the example config loads with safe defaults', () => {
  const config = loadConfig(path.join(__dirname, '..', 'config', 'config.example.json'));
  assert.deepEqual(config.listen, { host: '0.0.0.0', port: 18081 });
  assert.equal(config.path, '/wisp/');
  assert.equal(config.authorization.required, true);
  assert.equal(config.policy.allow_unsafe_targets, false);
  assert.equal(config.policy.limits.dial_timeout_ms, 10000);
  assert.equal(config.logging.level, 'info');
});

test('parseListen accepts host:port, [v6]:port, bare port and objects', () => {
  assert.deepEqual(parseListen('127.0.0.1:9000'), { host: '127.0.0.1', port: 9000 });
  assert.deepEqual(parseListen('[::1]:9001'), { host: '::1', port: 9001 });
  assert.deepEqual(parseListen('9002'), { host: '0.0.0.0', port: 9002 });
  assert.deepEqual(parseListen({ host: '10.0.0.1', port: 9003 }), { host: '10.0.0.1', port: 9003 });
  assert.throws(() => parseListen('nope'), ConfigError);
});

test('normalizePath enforces leading and trailing slashes', () => {
  assert.equal(normalizePath('wisp'), '/wisp/');
  assert.equal(normalizePath('/wisp'), '/wisp/');
  assert.equal(normalizePath('/wisp/'), '/wisp/');
});

test('a required authorization with no devices is rejected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunnel-config-'));
  const file = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ authorization: { required: true } }));
    assert.throws(() => loadConfig(file), /no devices/);
    fs.writeFileSync(
      file,
      JSON.stringify({
        authorization: { devices: [{ device_id: 'd1', token: 'short' }] },
      }),
    );
    assert.throws(() => loadConfig(file), /at least 8 chars/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
