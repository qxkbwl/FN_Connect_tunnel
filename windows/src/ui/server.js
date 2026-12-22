'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const MAX_BODY = 8192;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function createControlServer({ listen, config, client, log, tun = null, failures = [], login = null }) {
  const pagePath = path.join(__dirname, '..', '..', 'public', 'index.html');

  // The control plane only ever answers requests addressed to loopback. Comparing
  // the Host header defeats DNS rebinding, and requiring a JSON content type on
  // POST forces a CORS preflight, which blocks cross-site form/fetch CSRF.
  const loopbackNames = (port) => ({
    hosts: new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]),
    origins: new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]),
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const bound = server.address();
    const port = bound && bound.port ? bound.port : listen.port;
    const { hosts, origins } = loopbackNames(port);

    if (!hosts.has(req.headers.host || '')) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('forbidden host');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'content-security-policy':
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:",
      });
      res.end(fs.readFileSync(pagePath));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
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
        tun: tun ? tun.status : null,
        login: login ? login.status() : null,
        failures,
      }));
      return;
    }

    // The native login helper posts here with a one-time nonce; it has no
    // Origin header, so loopback + nonce replace the origin check.
    if (req.method === 'POST' && url.pathname === '/api/login/token') {
      const remote = req.socket.remoteAddress || '';
      const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      if (!login || !loopback) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden');
        return;
      }
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'content-type': 'text/plain' });
        res.end('application/json required');
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(await readBody(req));
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('invalid body');
        return;
      }
      try {
        login.acceptToken({ token: parsed && parsed.token, nonce: req.headers['x-fn-tunnel-nonce'] });
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
        res.end(JSON.stringify({ error: err.message }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const isPost = req.method === 'POST' && [
      '/api/connect',
      '/api/disconnect',
      '/api/login/open',
      '/api/tun/start',
      '/api/tun/stop',
    ].includes(url.pathname);
    if (isPost) {
      const origin = req.headers.origin;
      if (origin && !origins.has(origin)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden origin');
        return;
      }
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'content-type': 'text/plain' });
        res.end('application/json required');
        return;
      }
      try {
        await readBody(req);
      } catch {
        res.writeHead(413, { 'content-type': 'text/plain' });
        res.end('body too large');
        return;
      }
      if (url.pathname === '/api/connect') {
        if (client.state === 'DISCONNECTED' || client.state === 'AUTH_REQUIRED' || client.state === 'BACKOFF') {
          client.connect();
        }
      } else if (url.pathname === '/api/disconnect') {
        client.disconnect();
      } else if (url.pathname === '/api/login/open') {
        if (!login) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('login bridge not configured');
          return;
        }
        try {
          login.open({ callbackUrl: `http://127.0.0.1:${port}/api/login/token` });
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
      } else {
        if (!tun) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('tun not configured');
          return;
        }
        try {
          if (url.pathname === '/api/tun/start') await tun.start();
          else await tun.stop();
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({ state: client.state, tun: tun ? tun.status : null }));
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
