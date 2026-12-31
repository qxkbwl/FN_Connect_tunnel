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

// App launch only starts TUN when the user explicitly opted in, the feature is
// enabled, SOCKS5 is ready (the caller checks tun is non-null) and the same LAN
// guard as the UI permits it. It never connects the gateway: auto-connect stays
// a consequence of the UI switch or a completed login. The service-specific
// safety checks (installed service / admin rights) live in TunHostService and
// TunService autoStart so neither path can raise a UAC prompt.
async function autoStartTunIfSafe({
  tun,
  config,
  log,
  lanCheck = gatewayLanMessageForConfig,
} = {}) {
  if (!tun || typeof tun.autoStart !== 'function') {
    return { attempted: false, started: false, reason: 'unavailable' };
  }
  if (!config || !config.tun || config.tun.enabled !== true) {
    return { attempted: false, started: false, reason: 'disabled' };
  }
  if (config.tun.autoStart !== true) {
    return { attempted: false, started: false, reason: 'not_enabled' };
  }

  let lanMessage;
  try {
    lanMessage = await lanCheck(config);
  } catch (err) {
    log?.warn('tun.autostart_skipped', { reason: 'lan_check_failed', error: err.message });
    return { attempted: false, started: false, reason: 'lan_check_failed' };
  }
  if (lanMessage) {
    log?.warn('tun.autostart_skipped', { reason: 'lan_guard', message: lanMessage });
    return { attempted: false, started: false, reason: 'lan_guard', message: lanMessage };
  }

  try {
    const status = await tun.autoStart();
    const started = Boolean(status && status.running);
    log?.info('tun.autostart_result', {
      started,
      lastError: (status && status.lastError) || null,
    });
    return { attempted: true, started, status };
  } catch (err) {
    log?.warn('tun.autostart_failed', { error: err.message });
    return { attempted: true, started: false, error: err.message };
  }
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
      autoStart: config.tun.autoStart === true,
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
  if (!config.tun.enabled) {
    log.info('tun.disabled', { reason: 'config.tun.enabled is false' });
  } else if (!forwarders.running) {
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

  // The control page is already listening and the cleanup chain is in place.
  // Awaiting this task during shutdown ensures a slow host probe cannot start
  // TUN after stop() has run.
  if (tun && control && forwarders.running) {
    const autoStartTask = autoStartTunIfSafe({ tun, config, log });
    cleanup.push(() => autoStartTask);
  } else if (tun) {
    log.info('tun.autostart_skipped', {
      reason: control ? 'socks5_not_running' : 'control_ui_unavailable',
    });
  }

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

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`fatal: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  autoStartTunIfSafe,
  gatewayLanMessageForConfig,
  loginDefaults,
  main,
};
