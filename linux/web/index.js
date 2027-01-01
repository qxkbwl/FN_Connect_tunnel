'use strict';

(function () {
  fetch('healthz', { cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (body) {
      var ok = body && body.status === 'ok';
      document.getElementById('dot').className = 'dot' + (ok ? ' ok' : '');
      document.getElementById('label').textContent = ok ? '网关运行中' : '网关状态未知';
    })
    .catch(function () {
      document.getElementById('label').textContent = '无法连接网关';
    });
})();
