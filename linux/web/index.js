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
})();
