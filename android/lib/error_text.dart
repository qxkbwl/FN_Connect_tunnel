import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart' show PlatformException;

bool _hasChinese(String text) => RegExp(r'[\u4e00-\u9fff]').hasMatch(text);

String httpErrorText(int statusCode) {
  if (statusCode == 401) {
    return '网关要求登录（HTTP 401），请先完成 FN Connect 登录';
  }
  if (statusCode == 403) {
    return '网关拒绝连接（HTTP 403）：设备令牌或登录状态无效，请重新登录或核对设备令牌';
  }
  if (statusCode == 404) {
    return '找不到网关入口（HTTP 404），请核对网关地址和路径是否正确';
  }
  if (statusCode == 429) {
    return '网关请求过于频繁（HTTP 429），稍后将自动重连';
  }
  if (statusCode >= 500) {
    return '网关服务暂时不可用（HTTP $statusCode），稍后将自动重连';
  }
  return '网关握手失败（HTTP $statusCode），请检查网关地址和登录状态';
}

String gatewayStateErrorText(
  String? raw, {
  bool authRequired = false,
  bool authDenied = false,
  String fallback = '网关连接状态异常，请稍后重试',
}) {
  final text = (raw ?? '').trim();
  if (text.isNotEmpty && _hasChinese(text)) return text;
  if (authDenied) {
    return '网关拒绝了设备令牌或登录状态，请重新登录并核对设备令牌';
  }
  if (authRequired) {
    return '网关需要授权，请重新登录并核对设备令牌';
  }
  final lower = text.toLowerCase();
  if (lower.contains('auth') ||
      lower.contains('denied') ||
      lower.contains('unauthorized') ||
      lower.contains('forbidden') ||
      lower.contains('token')) {
    return '网关需要授权，请重新登录并核对设备令牌';
  }
  if (lower.contains('restart') ||
      lower.contains('shutdown') ||
      lower.contains('shutting')) {
    return '网关服务正在重启，正在等待自动重连';
  }
  if (lower.contains('timeout') || lower.contains('timed out')) {
    return '网关响应超时，正在等待自动重连';
  }
  if (lower.contains('protocol') || lower.contains('invalid')) {
    return '网关协议异常，连接已中断';
  }
  return fallback;
}

String wsClosedErrorText(int? code, String? reason) {
  if (code == 1008 || code == 4403) {
    return gatewayStateErrorText(reason, authRequired: true);
  }
  final text = (reason ?? '').trim();
  if (text.isNotEmpty && _hasChinese(text)) return text;
  if (code == 1001 || code == 1012) {
    return '网关服务正在重启，稍后将自动重连';
  }
  if (code == 1015) {
    return '与网关的 TLS 握手失败，请检查证书与网络环境';
  }
  if (code == 4401) {
    return '网关需要授权，请重新登录并核对设备令牌';
  }
  if (code == 4408) {
    return '连接网关超时，稍后将自动重连';
  }
  if (code == 1006) {
    return '与网关的连接异常中断，稍后将自动重连';
  }
  if (code == 1011) {
    return '网关内部错误，稍后将自动重连';
  }
  if (code == 1013) {
    return '网关繁忙，稍后将自动重连';
  }
  if (code == null) {
    return '与网关的连接已断开，稍后将自动重连';
  }
  return '与网关的连接已断开（代码 $code），稍后将自动重连';
}

String _socketErrorText(String raw) {
  final httpMatch = RegExp(r'\bhttp\s*(\d{3})\b', caseSensitive: false).firstMatch(raw);
  if (httpMatch != null) return httpErrorText(int.parse(httpMatch.group(1)!));
  final lower = raw.toLowerCase();
  if (lower.contains('refused')) {
    return '无法连接网关：连接被拒绝，请检查网关地址、端口和网关服务是否已启动';
  }
  if (lower.contains('failed host lookup') ||
      lower.contains('nodename') ||
      lower.contains('no address') ||
      lower.contains('name or service not known')) {
    return '无法解析网关域名，请检查网关地址和网络连接';
  }
  if (lower.contains('timed out') || lower.contains('timeout')) {
    return '连接网关超时，请检查网络和网关地址后重试';
  }
  if (lower.contains('unreachable') || lower.contains('no route')) {
    return '无法到达网关，请检查网络连接';
  }
  if (lower.contains('reset') ||
      lower.contains('broken pipe') ||
      lower.contains('closed')) {
    return '与网关的连接被中断，稍后将自动重连';
  }
  if (lower.contains('certificate') ||
      lower.contains('handshake') ||
      lower.contains('tls') ||
      lower.contains('ssl')) {
    return '网关 TLS 证书校验失败，请检查证书与网络环境';
  }
  return '无法连接网关，请检查网关地址、网络和登录状态';
}

String connectionErrorText(Object error) {
  if (error is WebSocketException) {
    final status = error.httpStatusCode;
    if (status != null) return httpErrorText(status);
    return _socketErrorText(error.message);
  }
  if (error is TimeoutException) {
    return '连接网关超时，请检查网络和网关地址后重试';
  }
  if (error is TlsException) {
    return '网关 TLS 证书校验失败，请检查证书与网络环境';
  }
  if (error is SocketException) {
    return _socketErrorText(
      '${error.message} ${error.osError?.message ?? ''}',
    );
  }
  if (error is HttpException) {
    return _socketErrorText(error.message);
  }
  if (error is FormatException) {
    return '网关地址或端口格式不正确，请检查后重试';
  }
  return '连接网关失败，请检查网关地址、网络和登录状态';
}

String localServiceErrorText(Object error) {
  final raw = error is SocketException
      ? '${error.message} ${error.osError?.message ?? ''}'
      : error is PlatformException
          ? '${error.code} ${error.message ?? ''}'
          : '$error';
  final lower = raw.toLowerCase();
  if (lower.contains('address already in use') ||
      lower.contains('eaddrinuse') ||
      lower.contains('in use')) {
    return '监听地址已被占用，请更换端口或关闭占用该端口的程序';
  }
  if (lower.contains('permission denied') ||
      lower.contains('access denied') ||
      lower.contains('eacces')) {
    return '没有权限监听该地址或端口，请检查端口权限后重试';
  }
  if (lower.contains('cannot assign requested address') ||
      lower.contains('eaddrnotavail')) {
    return '无法绑定该监听地址，请检查地址是否为本机可用地址';
  }
  if (error is SocketException || error is TimeoutException) {
    return _socketErrorText(raw);
  }
  return '本地服务启动失败，请检查监听地址、端口和网络配置后重试';
}

String vpnPlatformErrorText(PlatformException error) {
  final code = error.code.toLowerCase();
  if (code == 'busy') return 'VPN 授权请求正在进行中，请先完成系统授权弹窗';
  if (code == 'cancelled') return 'VPN 授权已取消，请返回重试';
  if (code == 'bad_args') return '虚拟网卡启动参数不完整，请检查 SOCKS5 地址和分流路由';
  if (code == 'consent_error') return '无法显示系统 VPN 授权窗口，请检查系统权限后重试';
  return '虚拟网卡启动失败，请检查系统授权与 SOCKS5 端口';
}
