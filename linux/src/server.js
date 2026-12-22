#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadConfig } = require('./config');
const { createLogger } = require('./logger');
const { createAcl } = require('./acl');
const { createWispHandler } = require('./wsHandler');

const VERSION = require('../package.json').version;

function readWebIndex() {
  return fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'));
}

function sendJson(res, statusCode, body) {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

function createGatewayServer({ config, logger }) {
  const acl = createAcl(config.policy);
  const wisp = createWispHandler({ config, logger, acl });
  const indexHtml = readWebIndex();

  const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': 0 });
      res.end();
      return;
    }
    switch (pathname) {
      case '/':
      case '/index.html':
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': indexHtml.length,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:",
        });
        res.end(req.method === 'HEAD' ? undefined : indexHtml);
        return;
      case '/healthz':
        sendJson(res, 200, { status: 'ok' });
        return;
      case '/readyz':
        sendJson(res, 200, { status: 'ready' });
        return;
      default:
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 10 });
        res.end('not found\n');
    }
  });

  server.on('upgrade', (req, socket, head) => wisp.handleUpgrade(req, socket, head));
  return { server, wisp, acl };
}

function usage() {
  return 'Usage: node src/server.js --config <path-to-config.json>\n';
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string', short: 'c' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(usage());
    return;
  }
  const configPath = values.config || path.join(__dirname, '..', 'config', 'config.json');
  const config = loadConfig(configPath);
  const logger = createLogger({ level: config.logging.level, version: VERSION });
  const { server, wisp } = createGatewayServer({ config, logger });

  server.on('error', (err) => {
    logger.error('server.error', { errorCode: err.code || 'SERVER_ERROR' });
    process.exitCode = 1;
  });

  server.listen(config.listen.port, config.listen.host, () => {
    logger.info('server.listen', {
      host: config.listen.host,
      port: server.address().port,
      path: config.path,
    });
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server.shutdown', { signal });
    for (const client of wisp.wss.clients) client.close(1001, 'server shutdown');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.name || 'Error'}: ${err.message}\n`);
    process.exit(1);
  }
}

module.exports = { createGatewayServer };
