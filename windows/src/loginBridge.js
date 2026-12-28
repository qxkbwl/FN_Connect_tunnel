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

// Cookie headers are one line by definition; keep them bounded and free of
// control characters so they cannot break the WS handshake.
const COOKIE_MAX = 16384;

function validCookie(cookie) {
  if (typeof cookie !== 'string') return false;
  const c = cookie.trim();
  if (c.length === 0 || c.length > COOKIE_MAX) return false;
  return !/[\u0000-\u001f\u007f]/.test(c);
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
    cookieFile = '',
    url = '',
    approvedOrigin = '',
    client,
    log,
    enabled = true,
    beforeConnect = null,
    spawnImpl = spawn,
    spawnSyncImpl = spawnSync,
    existsSync = fs.existsSync,
  }) {
    this.helperPath = helperPath;
    this.tokenFile = tokenFile;
    this.cookieFile = cookieFile;
    this.url = url;
    this.approvedOrigin = approvedOrigin;
    this.client = client;
    this.log = log;
    this.enabled = enabled;
    this.beforeConnect = beforeConnect;
    this._spawn = spawnImpl;
    this._spawnSync = spawnSyncImpl;
    this._exists = existsSync;
    this.child = null;
    this.nonce = null;
    this.lastError = null;
    this.lastResult = null;
    this.lastEntryUrl = null;
    this.completionSeq = 0;
    this.lanBlocked = false;
    this.blockedSeq = 0;
    this._launchEntryUrl = null;
    this._detachStderr = () => {};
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
      hasCookie: Boolean(this.client && this.client.cookie),
      savedCookie: Boolean(this.cookieFile) && this._exists(this.cookieFile),
      lastError: this.lastError,
      lastResult: this.lastResult,
      lastEntryUrl: this.lastEntryUrl,
      completionSeq: this.completionSeq,
      lanBlocked: this.lanBlocked,
      blockedSeq: this.blockedSeq,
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

  // Same DPAPI path as the token: the helper decrypts the cookie header, the
  // Node process only sees the plaintext value in memory.
  loadSavedCookies() {
    if (!this.enabled || !this.cookieFile || !this._exists(this.cookieFile) || !this.available()) return null;
    const res = this._spawnSync(
      this.helperPath,
      ['read-cookies', '--cookie-file', this.cookieFile],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
    );
    if (res.error || res.status !== 0) {
      this.log.warn('login.cookie_read_failed', { error: res.error ? res.error.message : `exit ${res.status}` });
      return null;
    }
    const cookie = String(res.stdout || '').trim();
    if (!validCookie(cookie)) {
      this.log.warn('login.cookie_read_invalid', {});
      return null;
    }
    this.log.info('login.cookie_restored', {});
    return cookie;
  }

  open({ callbackUrl, entryCallbackUrl }) {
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
    const entryCb = entryCallbackUrl
      ? new URL(entryCallbackUrl)
      : new URL('/api/login/entry', cb);
    const entryLoopback = entryCb.hostname === '127.0.0.1' || entryCb.hostname === '::1' || entryCb.hostname === 'localhost';
    if (entryCb.protocol !== 'http:' || !entryLoopback) {
      throw new Error('entry callback must be a loopback http URL');
    }

    this.nonce = crypto.randomBytes(16).toString('hex');
    this._launchEntryUrl = null;
    const args = [
      'login',
      '--url', this.url,
      '--origin', this.approvedOrigin,
      '--callback', cb.toString(),
      '--entry-callback', entryCb.toString(),
      '--nonce', this.nonce,
    ];
    if (this.tokenFile) args.push('--token-file', this.tokenFile);
    if (this.cookieFile) args.push('--cookie-file', this.cookieFile);
    // Diagnostic journal next to the cookie: what the page kept its session in
    // and how the FN Connect layer answers a browser GET/WS on /wisp/.
    if (this.cookieFile) args.push('--probe-file', this.cookieFile + '.probe.txt');

    this.lastError = null;
    this.lastResult = null;
    this.lanBlocked = false;
    let child;
    try {
      child = this._spawn(this.helperPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false });
    } catch (err) {
      // A synchronous spawn failure must not leave a usable-looking launch behind.
      this.nonce = null;
      this._launchEntryUrl = null;
      this.lastError = err && err.message ? err.message : String(err);
      this.log.warn('login.helper_spawn_failed', { error: this.lastError });
      throw err;
    }
    let detachStderr = () => {};
    if (child.stderr) {
      // Keep the diagnostic buffer bounded: a helper stuck printing a huge line
      // must not grow Node memory without limit. Cap each line and drop the rest
      // until its newline so following lines still come through.
      const HELPER_LOG_LINE_MAX = 64 * 1024;
      let buf = '';
      let skipping = false;
      const emitLine = (raw, truncated) => {
        const line = raw.trim();
        if (line) this.log.info('login.helper_log', { line: truncated ? `${line} [truncated]` : line });
      };
      const onStderrData = (chunk) => {
        let text = chunk.toString();
        if (skipping) {
          const nl = text.indexOf('\n');
          if (nl < 0) return;
          text = text.slice(nl + 1);
          skipping = false;
        }
        buf += text;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const raw = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (raw.length > HELPER_LOG_LINE_MAX) emitLine(raw.slice(0, HELPER_LOG_LINE_MAX), true);
          else emitLine(raw, false);
        }
        if (buf.length > HELPER_LOG_LINE_MAX) {
          emitLine(buf.slice(0, HELPER_LOG_LINE_MAX), true);
          buf = '';
          skipping = true;
        }
      };
      child.stderr.on('data', onStderrData);
      detachStderr = () => {
        try { child.stderr.removeListener('data', onStderrData); } catch {}
      };
    }
    this._detachStderr = detachStderr;
    this.child = child;
    child.once('error', (err) => {
      detachStderr();
      if (this.child !== child) return;
      this.child = null;
      this.nonce = null;
      this.lastError = err.message;
      this.log.warn('login.helper_error', { error: err.message });
    });
    child.once('exit', (code) => {
      detachStderr();
      // A late exit/error from a helper the user already closed (or replaced)
      // must not clear the new launch's nonce or report a bogus completion.
      if (this.child !== child) return;
      this.child = null;
      this.nonce = null;
      const discovered = code === 0 && Boolean(this._launchEntryUrl);
      this.lastResult = code === 0
        ? (discovered ? 'gateway_discovered' : 'token_delivered')
        : code === 2 ? 'window_closed' : `exit_${code}`;
      const savedCookie = Boolean(this.cookieFile) && this._exists(this.cookieFile);
      this.log.info('login.helper_exit', {
        result: this.lastResult,
        savedCookie,
        entryUrl: this._launchEntryUrl || null,
      });
      // The window captures the session on close; hand it to the running
      // client so the next reconnect uses the fresh cookie, not the old one.
      if (savedCookie && this.client) {
        const cookie = this.loadSavedCookies();
        if (cookie && this.client.setCookie(cookie)) this.log.info('login.cookie_applied', { after: 'helper_exit' });
      }
      if (code === 0 && this.client) {
        this.completionSeq += 1;
        this.log.info('login.completed', { seq: this.completionSeq, result: this.lastResult });
        // setCookie/setEntryUrl already reconnect a live client; a waiting or
        // disconnected one needs an explicit kick after the login window closes.
        const reconnect = () => {
          if (typeof this.client.connect === 'function'
            && ['DISCONNECTED', 'BACKOFF', 'AUTH_REQUIRED'].includes(this.client.state)) {
            this.client.connect();
          }
        };
        if (typeof this.beforeConnect === 'function') {
          Promise.resolve()
            .then(() => this.beforeConnect())
            .then((blocked) => {
              if (blocked) {
                this.lastError = String(blocked);
                this.log.warn('login.connect_blocked', { error: this.lastError });
                return;
              }
              reconnect();
            })
            .catch((err) => {
              this.lastError = err && err.message ? err.message : String(err);
              this.log.warn('login.connect_check_failed', { error: this.lastError });
            });
        } else {
          reconnect();
        }
      }
    });
    this.log.info('login.helper_started', { pid: child.pid });
    return { running: true, pid: child.pid };
  }

  close() {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    this.nonce = null;
    this._launchEntryUrl = null;
    try { this._detachStderr(); } catch {}
    this._detachStderr = () => {};
    try { child.kill(); } catch {}
  }

  // A login that lands on the gateway's own LAN is unusable: stop the WebView
  // immediately, drop the launch nonce and surface the reason to the UI.
  blockLan(message) {
    const detail = String(message || '').trim()
      || '已经在内网，不能启动隧道服务；当前设备与网关处于同一内网，不能登录飞牛账号';
    this.close();
    this.lanBlocked = true;
    this.blockedSeq += 1;
    this.lastResult = 'gateway_blocked_lan';
    this.lastError = detail;
    this.log.warn('login.blocked_lan', { error: detail });
    return detail;
  }

  checkEntryNonce(nonce) {
    if (!this.child || !this.nonce || !safeEqual(nonce, this.nonce)) {
      throw new Error('invalid or expired nonce');
    }
  }

  noteEntryUrl(entryUrl) {
    const clean = String(entryUrl || '').trim();
    if (!clean) return;
    this._launchEntryUrl = clean;
    this.lastEntryUrl = clean;
  }

  // Called by the loopback control server when the helper posts a token.
  acceptToken({ token, nonce, cookie }) {
    if (!this.nonce || !safeEqual(nonce, this.nonce)) {
      throw new Error('invalid or expired nonce');
    }
    if (!validToken(token)) throw new Error('invalid token format');
    if (cookie !== undefined && cookie !== null && cookie !== '' && !validCookie(cookie)) {
      throw new Error('invalid cookie format');
    }
    const clean = token.trim();
    this.nonce = null;
    if (!this.client.setToken(clean)) {
      // Same token as before: still a successful login.
      this.log.info('login.token_unchanged', {});
    } else {
      this.log.info('login.token_applied', {});
    }
    if (cookie) {
      this._saveCookies(cookie.trim());
      if (this.client.setCookie(cookie.trim())) this.log.info('login.cookie_applied', {});
    }
    return { ok: true };
  }

  _saveCookies(cookie) {
    if (!this.cookieFile || !this.available()) return;
    const res = this._spawnSync(
      this.helperPath,
      ['save-cookies', '--cookie-file', this.cookieFile],
      { input: cookie, encoding: 'utf8', timeout: 5000, windowsHide: true },
    );
    if (res.error || res.status !== 0) {
      this.log.warn('login.cookie_save_failed', { error: res.error ? res.error.message : `exit ${res.status}` });
    }
  }

  // Stores a manually entered device token with DPAPI through the helper, the
  // same protection the login flow uses, so it never lands in config.json.
  saveToken(token) {
    if (!validToken(token) || !this.tokenFile || !this.available()) return false;
    const res = this._spawnSync(
      this.helperPath,
      ['save-token', '--token-file', this.tokenFile],
      { input: token, encoding: 'utf8', timeout: 5000, windowsHide: true },
    );
    if (res.error || res.status !== 0) {
      this.log.warn('login.token_save_failed', { error: res.error ? res.error.message : `exit ${res.status}` });
      return false;
    }
    this.log.info('login.token_saved', {});
    return true;
  }
}

module.exports = { LoginBridge, validToken, validCookie };
