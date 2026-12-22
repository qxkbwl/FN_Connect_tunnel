import 'package:flutter_test/flutter_test.dart';
import 'package:fn_tunnel/config.dart';

void main() {
  test('parseHostPort', () {
    expect(parseHostPort('127.0.0.1:1080'), const HostPort(host: '127.0.0.1', port: 1080));
    expect(parseHostPort('[::1]:8080'), const HostPort(host: '::1', port: 8080));
    expect(() => parseHostPort('nohost'), throwsFormatException);
    expect(() => parseHostPort('127.0.0.1:0'), throwsFormatException);
    expect(() => parseHostPort('127.0.0.1:70000'), throwsFormatException);
  });

  test('json roundtrip persists the token but not the insecure switch', () {
    const config = AppConfig(
      entryUrl: 'wss://gw.example.com',
      path: '/wisp/',
      deviceToken: 'device-token',
      insecure: true,
      socks5Enabled: false,
      socks5Host: '0.0.0.0',
      socks5Port: 2080,
      socks5AllowLan: true,
      heartbeatSeconds: 15,
      portForwards: [
        PortForwardConfig(
          listen: HostPort(host: '127.0.0.1', port: 13389),
          target: HostPort(host: '192.168.1.5', port: 3389),
        ),
      ],
    );

    final json = config.toJson();
    expect(json['deviceToken'], 'device-token');
    expect(json.containsKey('insecure'), isFalse);

    final restored = AppConfig.fromJson(json);
    expect(restored.entryUrl, config.entryUrl);
    expect(restored.path, config.path);
    expect(restored.deviceToken, 'device-token');
    expect(restored.insecure, isFalse);
    expect(restored.socks5Enabled, isFalse);
    expect(restored.socks5Host, '0.0.0.0');
    expect(restored.socks5Port, 2080);
    expect(restored.socks5AllowLan, isTrue);
    expect(restored.heartbeatSeconds, 15);
    expect(restored.portForwards, hasLength(1));
    expect(restored.portForwards.single.listen, const HostPort(host: '127.0.0.1', port: 13389));
    expect(restored.portForwards.single.target, const HostPort(host: '192.168.1.5', port: 3389));
  });

  test('normalizes entryUrl and path like the Windows config', () {
    const config = AppConfig(entryUrl: 'wss://gw.example.com///', path: 'wisp');
    expect(config.normalizedEntryUrl, 'wss://gw.example.com');
    expect(config.normalizedPath, '/wisp/');
    expect(const AppConfig(path: '/').normalizedPath, '/');
  });

  test('validate', () {
    expect(const AppConfig(entryUrl: 'wss://gw.example.com').validate(), isNull);
    expect(const AppConfig(entryUrl: 'https://gw.example.com').validate(), isNotNull);
    expect(const AppConfig(entryUrl: '').validate(), isNotNull);
    expect(const AppConfig(entryUrl: 'wss://gw', socks5Port: 0).validate(), isNotNull);
    // A no-auth SOCKS5 listener needs an explicit opt-in to leave loopback.
    expect(
      const AppConfig(entryUrl: 'wss://gw', socks5Host: '0.0.0.0').validate(),
      isNotNull,
    );
    expect(
      const AppConfig(
        entryUrl: 'wss://gw',
        socks5Host: '0.0.0.0',
        socks5AllowLan: true,
      ).validate(),
      isNull,
    );
    expect(
      const AppConfig(
        entryUrl: 'wss://gw',
        portForwards: [
          PortForwardConfig(
            listen: HostPort(host: '127.0.0.1', port: 1234),
            target: HostPort(host: '', port: 80),
          ),
        ],
      ).validate(),
      isNotNull,
    );
  });
}
