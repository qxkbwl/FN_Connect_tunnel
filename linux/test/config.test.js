'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, parseListen, normalizePath, ConfigError } = require('../src/config');

test('the example config loads with safe defaults', () => {
  const config = loadConfig(path.join(__dirname, '..', 'config', 'config.example.json'));
  assert.deepEqual(config.listen, { host: '127.0.0.1', port: 18081 });
  assert.deepEqual(config.gateway, { port: 0 });
  assert.equal(config.path, '/wisp/');
  assert.equal(config.authorization.required, true);
  assert.equal(config.authorization.deny_by_default, true);
  assert.deepEqual(config.authorization.devices, []);
  assert.deepEqual(config.policy.allowed_targets, []);
  assert.equal(config.policy.allow_unsafe_targets, false);
  assert.equal(config.setupRequired, true);
  assert.equal(config.policy.limits.dial_timeout_ms, 10000);
  assert.equal(config.logging.level, 'info');
});

test('device and policy fields are loaded from an explicit config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunnel-config-'));
  const file = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(file, JSON.stringify({
      listen: '0.0.0.0:18081',
      gateway: { port: 18082 },
      path: '/wisp/',
      authorization: {
        required: true,
        devices: [{ device_id: 'dev-test-01', token: 'test-device-token' }],
      },
      policy: {
        allowed_targets: [
          { cidr: '10.0.0.0/8', tcp_ports: 'all', udp_ports: 'all' },
          { cidr: '172.16.0.0/12', tcp_ports: 'all', udp_ports: 'all' },
          { cidr: '192.168.0.0/16', tcp_ports: 'all', udp_ports: 'all' },
        ],
        allow_unsafe_targets: false,
      },
    }));

    const config = loadConfig(file);
    // Old configs that listened on 0.0.0.0:18081 are migrated to loopback-only
    // management; the public tunnel must use the explicit gateway.port.
    assert.deepEqual(config.listen, { host: '127.0.0.1', port: 18081 });
    assert.deepEqual(config.gateway, { port: 18082 });
    assert.equal(config.path, '/wisp/');
    assert.equal(config.authorization.required, true);
    assert.deepEqual(config.authorization.devices, [
      { deviceId: 'dev-test-01', token: 'test-device-token' },
    ]);
    assert.equal(config.setupRequired, false);
    assert.equal(config.policy.allow_unsafe_targets, false);
    assert.deepEqual(config.policy.allowed_targets, [
      { cidr: '10.0.0.0/8', tcp_ports: 'all', udp_ports: 'all' },
      { cidr: '172.16.0.0/12', tcp_ports: 'all', udp_ports: 'all' },
      { cidr: '192.168.0.0/16', tcp_ports: 'all', udp_ports: 'all' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('required authorization without devices enters first-run setup mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunnel-config-'));
  const file = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ authorization: { required: true } }));
    const setupConfig = loadConfig(file);
    assert.equal(setupConfig.setupRequired, true);
    assert.deepEqual(setupConfig.authorization.devices, []);
    assert.equal(setupConfig.authorization.required, true);
    fs.writeFileSync(
      file,
      JSON.stringify({
        authorization: { devices: [{ device_id: 'd1', token: 'short' }] },
      }),
    );
    assert.throws(() => loadConfig(file), /at least 16 chars/);
    fs.writeFileSync(
      file,
      JSON.stringify({
        authorization: {
          devices: [{ device_id: 'd1', token: 'fn-tunnel-demo-token' }],
        },
      }),
    );
    assert.throws(() => loadConfig(file), /must not use the public demo token/);
    fs.writeFileSync(
      file,
      JSON.stringify({
        authorization: {
          devices: [{ device_id: 'd1', token: 'fn-tunnel-demo-token'.toUpperCase() }],
        },
      }),
    );
    // Case variations of the retired public token are rejected too.
    assert.throws(() => loadConfig(file), /must not use the public demo token/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gateway.port is required for first-run setup and validated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tunnel-config-'));
  const file = path.join(dir, 'config.json');
  try {
    const base = {
      listen: '127.0.0.1:18081',
      authorization: { required: true, devices: [{ device_id: 'dev-1', token: 'test-device-token' }] },
      policy: { allowed_targets: [] },
    };
    // Existing tokens but no external port still require first-run setup.
    fs.writeFileSync(file, JSON.stringify(base));
    let cfg = loadConfig(file);
    assert.equal(cfg.gateway.port, 0);
    assert.equal(cfg.setupRequired, true);

    fs.writeFileSync(file, JSON.stringify({ ...base, gateway: { port: 18082 } }));
    cfg = loadConfig(file);
    assert.equal(cfg.gateway.port, 18082);
    assert.equal(cfg.setupRequired, false);

    for (const bad of [80, 1023, 70000, 'abc', -1]) {
      fs.writeFileSync(file, JSON.stringify({ ...base, gateway: { port: bad } }));
      assert.throws(() => loadConfig(file), /gateway\.port/);
    }
    // The external tunnel port must never reuse the local management port.
    fs.writeFileSync(file, JSON.stringify({ ...base, gateway: { port: 18081 } }));
    assert.throws(() => loadConfig(file), /differ from the local management/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
