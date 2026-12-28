import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:fn_tunnel/error_text.dart';

void main() {
  test('connection errors are localized without exposing raw English', () {
    final cases = <Object, String>{
      TimeoutException('connect timed out'): '超时',
      const SocketException('Connection refused'): '拒绝',
      const SocketException('Failed host lookup'): '域名',
      const HandshakeException('CERTIFICATE_VERIFY_FAILED'): '证书',
      const WebSocketException('http 502'): '502',
      Exception('random upstream failure'): '连接网关失败',
    };
    for (final entry in cases.entries) {
      final text = connectionErrorText(entry.key);
      expect(text, contains(entry.value));
      expect(text, matches(RegExp(r'[\u4e00-\u9fff]')));
    }
    final forbidden = connectionErrorText(
      const WebSocketException('http 403'),
    );
    expect(forbidden, contains('403'));
    expect(forbidden, contains('网关拒绝连接'));
  });

  test('gateway state and WebSocket close errors are localized', () {
    expect(
      gatewayStateErrorText('auth required', authRequired: true),
      contains('需要授权'),
    );
    expect(
      gatewayStateErrorText('denied', authDenied: true),
      contains('拒绝'),
    );
    expect(
      gatewayStateErrorText('gateway restarting'),
      contains('重启'),
    );
    expect(gatewayStateErrorText('自定义中文错误'), '自定义中文错误');
    expect(wsClosedErrorText(1006, ''), contains('异常中断'));
    expect(wsClosedErrorText(1008, 'auth required'), contains('需要授权'));
    expect(wsClosedErrorText(1015, ''), contains('TLS'));
    expect(wsClosedErrorText(4401, ''), contains('需要授权'));
    expect(wsClosedErrorText(1001, ''), contains('重启'));
  });

  test('local listener and VPN platform errors are localized', () {
    expect(
      localServiceErrorText(
        const SocketException('Address already in use', osError: OSError('', 98)),
      ),
      contains('占用'),
    );
    expect(
      localServiceErrorText(
        const SocketException('Permission denied', osError: OSError('', 13)),
      ),
      contains('权限'),
    );
    for (final code in ['busy', 'cancelled', 'bad_args', 'consent_error']) {
      final text = vpnPlatformErrorText(PlatformException(code: code));
      expect(text, matches(RegExp(r'[\u4e00-\u9fff]')));
    }
  });
}
