'use strict';

(function () {
  var form = document.getElementById('setup-form');
  var tokenInput = document.getElementById('token');
  var gatewayPortInput = document.getElementById('gateway-port');
  var targetsInput = document.getElementById('targets');
  var tcpMode = document.getElementById('tcp-mode');
  var udpMode = document.getElementById('udp-mode');
  var tcpCustom = document.getElementById('tcp-custom');
  var udpCustom = document.getElementById('udp-custom');
  var tcpInput = document.getElementById('tcp-ports');
  var udpInput = document.getElementById('udp-ports');
  var generateBtn = document.getElementById('generate-token');
  var submitBtn = document.getElementById('submit-setup');
  var errorBox = document.getElementById('error');
  var result = document.getElementById('result');
  var issued = document.getElementById('issued-token');
  var issuedGatewayPort = document.getElementById('issued-gateway-port');
  var copyBtn = document.getElementById('copy-token');
  var openStatus = document.getElementById('open-status');

  function showError(message) {
    errorBox.textContent = message || '设置失败，请稍后重试。';
    errorBox.hidden = false;
  }

  function randomToken() {
    var bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    var binary = '';
    for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function syncPortMode(modeSelect, customBox) {
    customBox.hidden = modeSelect.value !== 'custom';
  }

  function readPortSelection(modeSelect, customInput, protocol) {
    if (modeSelect.value === 'all') return 'all';
    var value = customInput.value.trim();
    if (!value) {
      throw new Error('已选择自定义 ' + protocol + ' 端口，请填写端口（如 80,443），或改选「全部端口（all）」。');
    }
    return value;
  }

  tcpMode.addEventListener('change', function () { syncPortMode(tcpMode, tcpCustom); });
  udpMode.addEventListener('change', function () { syncPortMode(udpMode, udpCustom); });
  syncPortMode(tcpMode, tcpCustom);
  syncPortMode(udpMode, udpCustom);

  generateBtn.addEventListener('click', function () {
    tokenInput.value = randomToken();
    tokenInput.focus();
    tokenInput.select();
  });

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    errorBox.hidden = true;
    var tcpPorts;
    var udpPorts;
    try {
      tcpPorts = readPortSelection(tcpMode, tcpInput, 'TCP');
      udpPorts = readPortSelection(udpMode, udpInput, 'UDP');
    } catch (err) {
      showError(err.message);
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = '正在保存并锁定…';
    fetch('api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: tokenInput.value.trim(),
        gatewayPort: gatewayPortInput.value.trim(),
        targets: targetsInput.value,
        tcpPorts: tcpPorts,
        udpPorts: udpPorts,
      }),
      cache: 'no-store',
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        if (!response.ok || !body.ok) {
          throw new Error(body.message || '设置失败（HTTP ' + response.status + '）');
        }
        return body;
      });
    }).then(function (body) {
      form.hidden = true;
      result.hidden = false;
      issued.textContent = body.token;
      if (issuedGatewayPort) {
        issuedGatewayPort.textContent = body.gateway && body.gateway.port ? String(body.gateway.port) : '—';
      }
      tokenInput.value = '';
      submitBtn.disabled = false;
      submitBtn.textContent = '完成首次设置并锁定';
    }).catch(function (err) {
      submitBtn.disabled = false;
      submitBtn.textContent = '完成首次设置并锁定';
      showError(err && err.message ? err.message : String(err));
    });
  });

  copyBtn.addEventListener('click', function () {
    var text = issued.textContent || '';
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        copyBtn.textContent = '已复制';
      }).catch(function () {
        copyBtn.textContent = '请手动复制';
      });
    } else {
      var range = document.createRange();
      range.selectNodeContents(issued);
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
  });

  openStatus.addEventListener('click', function () {
    window.location.reload();
  });

  tokenInput.focus();
})();
