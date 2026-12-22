'use strict';

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');

const TOKEN_MIN = 8;
const TOKEN_MAX = 512;

function validToken(token) {
  if (typeof token !== 'string') return false;
  const t = token.trim();
  if (t.length < TOKEN_MIN || t.length > TOKEN_MAX) return false;
  return !/[\s\u0000-\u001f\u007f]/.test(t);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// Drives the native WebView2 login helper: opens it on demand, accepts exactly
// one token per launch (guarded by a one-time nonce) and can restore a
// DPAPI-protected token saved by a previous login.
class LoginBridge {
  constructor({
    helperPath,
    tokenFile = '',
    url = '',
    approvedOrigin = '',
    client,
    log,
    enabled = true,
    spawnImpl = spawn,
    spawnSyncImpl = spawnSync,
    existsSync = fs.existsSync,
  }) {
    this.helperPath = helperPath;
    this.tokenFile = tokenFile;
    this.url = url;
    this.approvedOrigin = approvedOrigin;
    this.client = client;
    this.log = log;
    this.enabled = enabled;
    this._spawn = spawnImpl;
    this._spawnSync = spawnSyncImpl;
    this._exists = existsSync;
    this.child = null;
    this.nonce = null;
    this.lastError = null;
    this.lastResult = null;
  }

  available() {
    return Boolean(this.helperPath) && this._exists(this.helperPath);
  }

  status() {
    return {
      enabled: this.enabled,
      available: this.available(),
      running: Boolean(this.child),
      approvedOrigin: this.approvedOrigin || null,
      url: this.url || null,
      hasToken: Boolean(this.client && this.client.token),
      savedToken: Boolean(this.tokenFile) && this._exists(this.tokenFile),
      lastError: this.lastError,
      lastResult: this.lastResult,
    };
  }

  // Reads the DPAPI-protected token through the helper (the Node process never
  // touches the ciphertext) and feeds it to the client.
  loadSavedToken() {
    if (!this.enabled || !this.tokenFile || !this._exists(this.tokenFile) || !this.available()) return null;
    const res = this._spawnSync(
      this.helperPath,
      ['read-token', '--token-file', this.tokenFile],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
    );
    if (res.error || res.status !== 0) {
      this.log.warn('login.token_read_failed', { error: res.error ? res.error.message : `exit ${res.status}` });
      return null;
    }
    const token = String(res.stdout || '').trim();
    if (!validToken(token)) {
      this.log.warn('login.token_read_invalid', {});
      return null;
    }
    this.log.info('login.token_restored', {});
    return token;
  }

  open({ callbackUrl }) {
    if (!this.enabled) throw new Error('login bridge is disabled');
    if (!this.available()) {
      throw new Error(`WebView helper not found: ${this.helperPath || '(unset)'}; run scripts/build-native.ps1`);
    }
    if (!this.url) throw new Error('loginBridge.url is not configured');
    if (!this.approvedOrigin) throw new Error('loginBridge.approvedOrigin is not configured');
    if (this.child) return { running: true, pid: this.child.pid };

    const cb = new URL(callbackUrl);
    const loopback = cb.hostname === '127.0.0.1' || cb.hostname === '::1' || cb.hostname === 'localhost';
    if (cb.protocol !== 'http:' || !loopback) throw new Error('callback must be a loopback http URL');

    this.nonce = crypto.randomBytes(16).toString('hex');
    const args = [
      'login',
      '--url', this.url,
      '--origin', this.approvedOrigin,
      '--callback', cb.toString(),
      '--nonce', this.nonce,
    ];
    if (this.tokenFile) args.push('--token-file', this.tokenFile);

    this.lastError = null;
    this.lastResult = null;
    const child = this._spawn(this.helperPath, args, { stdio: 'ignore', windowsHide: false });
    this.child = child;
    child.once('error', (err) => {
      this.child = null;
      this.nonce = null;
      this.lastError = err.message;
      this.log.warn('login.helper_error', { error: err.message });
    });
    child.once('exit', (code) => {
      if (this.child === child) this.child = null;
      this.nonce = null;
      this.lastResult = code === 0 ? 'token_delivered' : code === 2 ? 'window_closed' : `exit_${code}`;
      this.log.info('login.helper_exit', { result: this.lastResult });
    });
    this.log.info('login.helper_started', { pid: child.pid });
    return { running: true, pid: child.pid };
  }

  close() {
    if (!this.child) return;
    try { this.child.kill(); } catch {}
    this.child = null;
    this.nonce = null;
  }

  // Called by the loopback control server when the helper posts a token.
  acceptToken({ token, nonce }) {    if (!this.nonce || !safeEqual(nonce, this.nonce)) {
      throw new Error('invalid or expired nonce');
    }
    if (!validToken(token)) throw new Error('invalid token format');
    const clean = token.trim();
    this.nonce = null;
    if (!this.client.setToken(clean)) {
      // Same token as before: still a successful login.
      this.log.info('login.token_unchanged', {});
    } else {
      this.log.info('login.token_applied', {});
    }
    return { ok: true };
  }
}

module.exports = { LoginBridge, validToken };
