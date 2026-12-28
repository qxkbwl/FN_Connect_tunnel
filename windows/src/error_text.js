'use strict';

function hasChinese(value) {
  return /[\u4e00-\u9fff]/.test(String(value ?? ''));
}

function tunnelStateLabel(state) {
  switch (String(state || '')) {
    case 'READY': return '已连接';
    case 'CONNECTING': return '连接中';
    case 'BACKOFF': return '重连中';
    case 'AUTH_REQUIRED': return '需要授权';
    case 'DISCONNECTED': return '未连接';
    case 'ERROR': return '连接异常';
    default: return '未知';
  }
}

function httpErrorText(statusCode) {
  const code = Number(statusCode);
  if (code === 401) return '网关要求登录（HTTP 401），请先完成 FN Connect 登录';
  if (code === 403) return '网关拒绝连接（HTTP 403）：设备令牌或登录状态无效，请重新登录或核对设备令牌';
  if (code === 404) return '找不到网关入口（HTTP 404），请核对网关地址和路径是否正确';
  if (code === 429) return '网关请求过于频繁（HTTP 429），稍后将自动重连';
  if (code >= 500) return `网关服务暂时不可用（HTTP ${code}），稍后将自动重连`;
  return `网关握手失败（HTTP ${code}），请检查网关地址和登录状态`;
}

function gatewayStateErrorText(raw, { authRequired = false, authDenied = false, fallback = '网关连接状态异常，请稍后重试' } = {}) {
  const text = String(raw ?? '').trim();
  if (text && hasChinese(text)) return text;
  if (authDenied) return '网关拒绝了设备令牌或登录状态，请重新登录并核对设备令牌';
  if (authRequired) return '网关需要授权，请重新登录并核对设备令牌';
  const lower = text.toLowerCase();
  if (/auth|denied|unauthorized|forbidden|token/.test(lower)) {
    return '网关需要授权，请重新登录并核对设备令牌';
  }
  if (/restart|shutdown|shutting/.test(lower)) return '网关服务正在重启，正在等待自动重连';
  if (/timeout|timed out/.test(lower)) return '网关响应超时，正在等待自动重连';
  if (/protocol|invalid/.test(lower)) return '网关协议异常，连接已中断';
  return fallback;
}

function wsCloseErrorText(code, reason) {
  const numeric = Number(code);
  if (numeric === 1008 || numeric === 4403) {
    return gatewayStateErrorText(reason, { authRequired: true });
  }
  const text = String(reason ?? '').trim();
  if (text && hasChinese(text)) return text;
  if (numeric === 1001 || numeric === 1012) return '网关服务正在重启，稍后将自动重连';
  if (numeric === 1015) return '与网关的 TLS 握手失败，请检查证书与网络环境';
  if (numeric === 4401) return '网关需要授权，请重新登录并核对设备令牌';
  if (numeric === 4408) return '连接网关超时，稍后将自动重连';
  if (numeric === 1006) return '与网关的连接异常中断，稍后将自动重连';
  if (numeric === 1011) return '网关内部错误，稍后将自动重连';
  if (numeric === 1013) return '网关繁忙，稍后将自动重连';
  if (!numeric) return '与网关的连接已断开，稍后将自动重连';
  return `与网关的连接已断开（代码 ${numeric}），稍后将自动重连`;
}

function connectionErrorText(err) {
  const code = String((err && err.code) || '').toUpperCase();
  const raw = String((err && err.message) || err || '');
  const lower = raw.toLowerCase();
  const httpMatch = raw.match(/\bhttp\s*(\d{3})\b/i);
  if (httpMatch && !code) return httpErrorText(Number(httpMatch[1]));
  if (code === 'ECONNREFUSED' || lower.includes('econnrefused')) {
    return '无法连接网关：连接被拒绝，请检查网关地址、端口和网关服务是否已启动';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || lower.includes('enotfound')) {
    return '无法解析网关域名，请检查网关地址和网络连接';
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timed out|timeout/.test(lower)) {
    return '连接网关超时，请检查网络和网关地址后重试';
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || /unreachable|no route/.test(lower)) {
    return '无法到达网关，请检查网络连接';
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || /socket hang up|connection reset|broken pipe/.test(lower)) {
    return '与网关的连接被中断，稍后将自动重连';
  }
  if (/CERT|TLS|SSL/.test(code)
    || /certificate|tls|ssl|handshake/.test(lower)) {
    return '网关 TLS 证书校验失败，请检查证书与网络环境';
  }
  if (lower && hasChinese(raw)) return raw;
  return '连接网关失败，请检查网关地址、网络和登录状态';
}

function loginErrorText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '登录失败，请重新打开登录页重试';
  if (hasChinese(text)) return text;
  const lower = text.toLowerCase();
  if (lower.includes('login bridge is disabled')) {
    return '登录桥已禁用，请在配置中启用后重试';
  }
  if (lower.includes('webview helper not found') || /spawn\s+enoent/.test(lower) || lower.includes('enoent')) {
    return '找不到登录辅助程序，请重新安装客户端或重新构建本机组件';
  }
  if (lower.includes('loginbridge.url is not configured')) {
    return '尚未配置登录页地址，请先在「FN Connect 登录」中填写';
  }
  if (lower.includes('loginbridge.approvedorigin is not configured')) {
    return '登录页域名尚未配置，请先填写登录页地址';
  }
  if (lower.includes('callback must be a loopback')) {
    return '登录回调地址必须使用本机回环 HTTP 地址';
  }
  if (lower.includes('nonce')) {
    return '登录请求已失效，请重新打开登录页';
  }
  if (lower.includes('invalid token')) {
    return '网关返回的设备令牌格式不正确';
  }
  if (lower.includes('invalid cookie')) {
    return '保存的登录状态格式不正确';
  }
  if (lower.includes('eacces') || lower.includes('permission denied')) {
    return '没有权限启动登录辅助程序，请检查安全软件或文件权限';
  }
  if (lower.includes('etimedout') || lower.includes('timed out') || lower.includes('timeout')) {
    return '登录操作超时，请重新打开登录页重试';
  }
  return '登录失败，请重新打开登录页重试';
}

function forwardFailureText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '本地监听启动失败，请检查监听地址和端口';
  if (hasChinese(text)) return text;
  const lower = text.toLowerCase();
  if (lower.includes('eaddrinuse') || lower.includes('address already in use')) {
    return '监听地址已被占用，请更换端口或关闭占用该端口的程序';
  }
  if (lower.includes('eacces') || lower.includes('permission denied')) {
    return '没有权限监听该地址或端口，请检查端口权限后重试';
  }
  if (lower.includes('eaddrnotavail') || lower.includes('cannot assign requested address')) {
    return '无法绑定该监听地址，请检查地址是否为本机可用地址';
  }
  return '本地监听启动失败，请检查监听地址和端口';
}

module.exports = {
  hasChinese,
  tunnelStateLabel,
  httpErrorText,
  gatewayStateErrorText,
  wsCloseErrorText,
  connectionErrorText,
  loginErrorText,
  forwardFailureText,
};
