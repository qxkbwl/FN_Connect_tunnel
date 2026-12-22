'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => resolve(data));
  });
}

function createControlServer({ listen, config, client, log }) {
  const pagePath = path.join(__dirname, '..', '..', 'public', 'index.html');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(pagePath));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        state: client.state,
        streams: client.streams.size,
        stats: client.stats,
        entryUrl: config.entryUrl,
        path: config.path,
        socks5: config.socks5.enabled ? `${config.socks5.host}:${config.socks5.port}` : null,
        portForwards: config.portForwards.map((f) => ({
          listen: `${f.listen.host}:${f.listen.port}`,
          target: `${f.target.host}:${f.target.port}`,
        })),
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/connect') {
      await readBody(req);
      if (client.state === 'DISCONNECTED' || client.state === 'AUTH_REQUIRED' || client.state === 'BACKOFF') {
        client.connect();
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ state: client.state }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/disconnect') {
      await readBody(req);
      client.disconnect();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ state: client.state }));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listen.port, listen.host, () => {
          server.removeListener('error', reject);
          log.info('control.listening', { address: `http://${listen.host}:${listen.port}/` });
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { createControlServer };
