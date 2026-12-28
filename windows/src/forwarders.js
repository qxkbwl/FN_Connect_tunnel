'use strict';

// Owns the local listeners (SOCKS5 + port forwards) so the web UI can
// reconfigure them at runtime: applying new settings closes the old
// listeners and opens the new ones.

const { createSocks5Server } = require('./socks5');
const { createPortForward } = require('./portForward');

function endpoint(e) {
  return `${e.host}:${e.port}`;
}

async function closeServer(wrapper) {
  // Drop live connections first, otherwise server.close() waits for them.
  try {
    wrapper.server?.closeAllConnections?.();
  } catch {}
  try {
    await wrapper.close();
  } catch {}
}

class Forwarders {
  constructor({ client, log }) {
    this.client = client;
    this.log = log;
    this._socks = null;
    this._socksConfig = null;
    this._forwards = [];
    this._failures = [];
    // Serializes apply/close so two reconfigurations never interleave.
    this._chain = Promise.resolve();
  }

  _run(fn) {
    const next = this._chain.then(fn, fn);
    this._chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  get running() {
    return Boolean(this._socks);
  }

  status() {
    return {
      socks5: this._socksConfig ? endpoint(this._socksConfig) : null,
      portForwards: this._forwards.map(({ cfg }) => ({
        listen: endpoint(cfg.listen),
        target: endpoint(cfg.target),
      })),
      failures: [...this._failures],
    };
  }

  apply({ socks5, portForwards = [] }) {
    return this._run(async () => {
      await this._closeAll();
      this._failures = [];
      if (socks5 && socks5.enabled) {
        try {
          const server = createSocks5Server({ listen: socks5, client: this.client, log: this.log });
          await server.listen();
          this._socks = server;
          this._socksConfig = { host: socks5.host, port: socks5.port };
        } catch (err) {
          this._failures.push({ component: 'socks5', error: err.message });
        }
      }
      for (const cfg of portForwards) {
        try {
          const server = createPortForward({ listen: cfg.listen, target: cfg.target, client: this.client, log: this.log });
          await server.listen();
          this._forwards.push({ cfg, server });
        } catch (err) {
          this._failures.push({ component: `portForward ${endpoint(cfg.listen)}`, error: err.message });
        }
      }
      return this.status();
    });
  }

  close() {
    return this._run(() => this._closeAll());
  }

  async _closeAll() {
    const servers = [this._socks, ...this._forwards.map((f) => f.server)].filter(Boolean);
    this._socks = null;
    this._socksConfig = null;
    this._forwards = [];
    await Promise.all(servers.map(closeServer));
  }
}

module.exports = { Forwarders };
