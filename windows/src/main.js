#!/usr/bin/env node
'use strict';

const { loadConfig, configPathFromArgs } = require('./config');
const { Logger } = require('./logger');
const { TunnelClient } = require('./tunnelClient');
const { createSocks5Server } = require('./socks5');
const { createPortForward } = require('./portForward');
const { createControlServer } = require('./ui/server');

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
    },
    log,
  });

  client.on('state', ({ state, err }) => log.info('client.state', { state, err }));
  client.on('error', (err) => log.warn('client.error', { error: err.message }));

  const cleanup = [];

  if (config.socks5.enabled) {
    const socks = createSocks5Server({ listen: config.socks5, client, log });
    await socks.listen();
    cleanup.push(() => socks.close());
  }

  for (const fwd of config.portForwards) {
    const pf = createPortForward({ listen: fwd.listen, target: fwd.target, client, log });
    await pf.listen();
    cleanup.push(() => pf.close());
  }

  const control = createControlServer({ listen: config.controlUi, config, client, log });
  await control.listen();
  cleanup.push(() => control.close());

  client.connect();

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
