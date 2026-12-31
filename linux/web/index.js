'use strict';

(function () {
  fetch('/healthz', { cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (body) {
      var ok = body && body.status === 'ok';
      document.getElementById('dot').className = 'dot' + (ok ? ' ok' : '');
      document.getElementById('label').textContent = ok ? 'gateway is running' : 'gateway status unknown';
    })
    .catch(function () {
      document.getElementById('label').textContent = 'gateway is unreachable';
    });

  // Device authorization is only available when this page runs inside the
  // desktop client's native bridge. The native side injects the bridge only on
  // this approved origin, never on the FN login pages. This is the client's
  // own credential entry, not a gateway security setting: the gateway key and
  // access policy are locked after the first-run setup page completes.
  (function () {
    var section = document.getElementById('bridge');
    var input = document.getElementById('bridge-token');
    var msg = document.getElementById('bridge-msg');
    function show() { section.hidden = false; }
    document.addEventListener('fn-tunnel-bridge-ready', show);
    if (window.__fnTunnelBridge) show();
    document.getElementById('bridge-send').onclick = function () {
      if (!window.__fnTunnelBridge) { msg.textContent = 'Open this page from the desktop client to authorize.'; return; }
      var token = input.value.trim();
      if (!token) { msg.textContent = 'Enter the device token first.'; return; }
      window.__fnTunnelBridge.postToken(token);
      input.value = '';
      msg.textContent = 'Token sent to the desktop client. You can close this window.';
    };
  })();
})();
