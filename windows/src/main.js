#!/usr/bin/env node
'use strict';

const {
  loadConfig,
  configPathFromArgs,
} = require('./config');
const { Logger } = require('./logger');
const { TunnelClient } = require('./tunnelClient');
const { Forwarders } = require('./forwarders');
const { TunService, TunHostService, TUN_HOST_PORT } = require('./tun');
const { createControlServer } = require('./ui/server');
const { LoginBridge } = require('./loginBridge');
const { checkGatewayLanOnHost, gatewayLanMessage } = require('./lanGuard');
const { connectionErrorText, hasChinese } = require('./error_text');
const path = require('node:path');
const os = require('node:os');

async function gatewayLanMessageForConfig(config) {
  const check = await checkGatewayLanOnHost({
    entryUrl: config.entryUrl,
    routes: (config.tun && config.tun.routes) || [],
  });
  return gatewayLanMessage(check);
}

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
    cookieFile: config.loginBridge.cookieFile || path.join(localAppData, 'FNTunnel', 'session-cookies.bin'),
  };
}

async function main() {
  const configPath = configPathFromArgs(process.argv);
  const config = loadConfig(configPath);
  const log = new Logger(config.logging.level || 'info');
  log.info('app.config', {
    entry: config.entryUrl,
    path: config.path,
    hasToken: Boolean(config.deviceToken),
    socks5: `${config.socks5.host}:${config.socks5.port}`,
    portForwards: (config.portForwards || []).length,
    tun: {
      enabled: config.tun.enabled,
      mode: config.tun.mode || 'host',
      autoStart: config.tun.autoStart !== false,
      name: config.tun.name,
      ipv4: config.tun.ipv4,
      routes: config.tun.routes || [],
      logLevel: config.tun.logLevel || 'info',
    },
    limits: {
      heartbeatMs: config.limits.heartbeatMs,
      connectTimeoutMs: config.limits.connectTimeoutMs,
    },
  });

  const client = new TunnelClient({
    entryUrl: config.entryUrl,
    path: config.path,
    token: config.deviceToken,
    insecure: config.insecure,
    limits: {
      connectTimeoutMs: config.limits.connectTimeoutMs,
      openTimeoutMs: config.limits.openTimeoutMs,
      heartbeatMs: config.limits.heartbeatMs,
      streamQueueBytes: config.limits.streamQueueBytes,
      maxUdpDatagramBytes: config.limits.maxUdpDatagramBytes,
      udpIdleTimeoutMs: config.limits.udpIdleTimeoutMs,
    },
    log,
  });

  let lastError = null;
  client.on('state', ({ state, err }) => {
    if (state === 'READY' || state === 'CONNECTING' || state === 'DISCONNECTED') lastError = null;
    if (err) lastError = hasChinese(err) ? String(err) : connectionErrorText(err);
    log.info('client.state', { state, err, gatewayReady: client.gatewayReady });
  });
  client.on('error', (err) => {
    lastError = connectionErrorText(err);
    log.warn('client.error', { entry: config.entryUrl, error: err.message });
  });

  const loginOpts = loginDefaults(config);
  const login = new LoginBridge({
    helperPath: loginOpts.helper,
    tokenFile: loginOpts.tokenFile,
    cookieFile: loginOpts.cookieFile,
    url: loginOpts.url,
    approvedOrigin: loginOpts.approvedOrigin,
    enabled: config.loginBridge.enabled,
    beforeConnect: () => gatewayLanMessageForConfig(config),
    client,
    log,
  });
  if (!client.token) {
    const saved = login.loadSavedToken();
    if (saved) client.setToken(saved);
  }
  if (!client.cookie) {
    const savedCookie = login.loadSavedCookies();
    if (savedCookie) client.setCookie(savedCookie);
  }
  log.info('client.auth', {
    entry: config.entryUrl,
    hasToken: Boolean(client.token),
    hasCookie: Boolean(client.cookie),
  });

  const cleanup = [];
  const failures = [];
  const fail = (component, err) => {
    failures.push({ component, error: err.message });
    log.error('component.listen_failed', { component, error: err.message });
  };

  const forwarders = new Forwarders({ client, log });
  cleanup.push(() => forwarders.close());
  const initialForwards = await forwarders.apply({
    socks5: config.socks5,
    portForwards: config.portForwards,
  });
  for (const f of initialForwards.failures) fail(f.component, new Error(f.error));

  let tun = null;
  if (!forwarders.running) {
    log.warn('tun.unavailable', { reason: 'socks5 must be listening for TUN' });
  } else {
    let entryHost = '';
    try { entryHost = new URL(config.entryUrl).hostname; } catch {}
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    if (config.tun.mode === 'direct') {
      tun = new TunService({
        config: config.tun,
        socks: config.socks5,
        log,
        entryHost,
      });
      cleanup.push(() => tun.stop());
    } else {
      tun = new TunHostService({
        config: config.tun,
        socks: config.socks5,
        log,
        entryHost,
        tokenFile: path.join(localAppData, 'FNTunnel', 'tun-host-token.bin'),
        port: config.tun.hostPort || TUN_HOST_PORT,
      });
      cleanup.push(() => tun.stop());
    }
  }

  if (tun) {
    let lastHealth = '';
    const healthTimer = setInterval(async () => {
      let st;
      try {
        st = typeof tun.refresh === 'function' ? await tun.refresh() : tun.status;
      } catch (err) {
        st = { running: false, error: err.message };
      }
      const key = JSON.stringify(st);
      if (key !== lastHealth) {
        lastHealth = key;
        log.info('tun.health', st);
      }
    }, 10000);
    if (healthTimer.unref) healthTimer.unref();
    cleanup.push(() => clearInterval(healthTimer));
  }

  let control = null;
  try {
    control = createControlServer({ listen: config.controlUi, config, configPath, client, log, tun, failures, login, forwarders, getLastError: () => lastError });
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
