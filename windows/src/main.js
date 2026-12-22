#!/usr/bin/env node
'use strict';

const { loadConfig, configPathFromArgs } = require('./config');
const { Logger } = require('./logger');
const { TunnelClient } = require('./tunnelClient');
const { createSocks5Server } = require('./socks5');
const { createPortForward } = require('./portForward');
const { TunService } = require('./tun');
const { createControlServer } = require('./ui/server');
const { LoginBridge } = require('./loginBridge');
const path = require('node:path');
const os = require('node:os');

function loginDefaults(config) {
  let origin = '';
  try {
    const u = new URL(config.entryUrl);
    origin = `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
  } catch {}
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return {
    url: config.loginBridge.url || (origin ? origin + '/' : ''),
    approvedOrigin: config.loginBridge.approvedOrigin || origin,
    helper: config.loginBridge.helper || path.join(__dirname, '..', 'bin', 'WebViewLogin.exe'),
    tokenFile: config.loginBridge.tokenFile || path.join(localAppData, 'FNTunnel', 'device-token.bin'),
  };
}

async function main() {
  const configPath = configPathFromArgs(process.argv);
  const config = loadConfig(configPath);
  const log = new Logger(config.logging.level || 'info');

  const client = new TunnelClient({
    entryUrl: config.entryUrl,
    path: config.path,
    token: config.deviceToken,
    insecure: config.insecure,
    limits: {
      connectTimeoutMs: config.limits.connectTimeoutMs,
      heartbeatMs: config.limits.heartbeatMs,
      streamQueueBytes: config.limits.streamQueueBytes,
      maxUdpDatagramBytes: config.limits.maxUdpDatagramBytes,
      udpIdleTimeoutMs: config.limits.udpIdleTimeoutMs,
    },
    log,
  });

  client.on('state', ({ state, err }) => log.info('client.state', { state, err }));
  client.on('error', (err) => log.warn('client.error', { error: err.message }));

  const loginOpts = loginDefaults(config);
  const login = new LoginBridge({
    helperPath: loginOpts.helper,
    tokenFile: loginOpts.tokenFile,
    url: loginOpts.url,
    approvedOrigin: loginOpts.approvedOrigin,
    enabled: config.loginBridge.enabled,
    client,
    log,
  });
  if (!client.token) {
    const saved = login.loadSavedToken();
    if (saved) client.setToken(saved);
  }

  const cleanup = [];
  const failures = [];
  const fail = (component, err) => {
    failures.push({ component, error: err.message });
    log.error('component.listen_failed', { component, error: err.message });
  };

  let socks = null;
  if (config.socks5.enabled) {
    try {
      socks = createSocks5Server({ listen: config.socks5, client, log });
      await socks.listen();
      cleanup.push(() => socks.close());
    } catch (err) {
      socks = null;
      fail('socks5', err);
    }
  }

  for (const fwd of config.portForwards) {
    const label = `portForward ${fwd.listen.host}:${fwd.listen.port}`;
    try {
      const pf = createPortForward({ listen: fwd.listen, target: fwd.target, client, log });
      await pf.listen();
      cleanup.push(() => pf.close());
    } catch (err) {
      fail(label, err);
    }
  }

  let tun = null;
  if (config.tun.enabled) {
    if (!socks) {
      log.warn('tun.disabled', { reason: 'socks5 must be listening for TUN' });
    } else {
      let entryHost = '';
      try { entryHost = new URL(config.entryUrl).hostname; } catch {}
      tun = new TunService({
        config: config.tun,
        socks: config.socks5,
        log,
        entryHost,
      });
      cleanup.push(() => tun.stop());
      try {
        await tun.start();
      } catch (err) {
        // TUN is optional: SOCKS5 and port forwards keep working without it.
        log.warn('tun.start_failed', { error: err.message });
      }
    }
  }

  let control = null;
  try {
    control = createControlServer({ listen: config.controlUi, config, client, log, tun, failures, login });
    await control.listen();
    cleanup.push(() => control.close());
  } catch (err) {
    control = null;
    fail('controlUi', err);
  }

  if (cleanup.length === 0) {
    log.error('app.no_listeners', { failures });
    process.exit(1);
  }

  client.connect();
  cleanup.push(() => login.close());

  const shutdown = async (signal) => {
    log.info('app.shutdown', { signal });
    client.disconnect();
    for (const fn of cleanup.reverse()) {
      try { await fn(); } catch {}
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`fatal: ${err.stack || err.message}\n`);
  process.exit(1);
});
