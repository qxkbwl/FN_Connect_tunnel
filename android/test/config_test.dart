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
      deviceToken: 'tok-123',
      loginUrl: 'https://5ddd.com/example-fn-id',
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
      vpnRoutes: ['10.66.0.0/24', '10.88.0.0/16'],
    );

    final json = config.toJson();
    expect(json['deviceToken'], 'tok-123');
    expect(json.containsKey('insecure'), isFalse);
    expect(json['vpnRoutes'], ['10.66.0.0/24', '10.88.0.0/16']);

    final restored = AppConfig.fromJson(json);
    expect(restored.entryUrl, config.entryUrl);
    expect(restored.path, config.path);
    expect(restored.deviceToken, 'tok-123');
    expect(restored.loginUrl, 'https://5ddd.com/example-fn-id');
    expect(restored.insecure, isFalse);
    expect(restored.socks5Enabled, isFalse);
    expect(restored.socks5Host, '0.0.0.0');
    expect(restored.socks5Port, 2080);
    expect(restored.socks5AllowLan, isTrue);
    expect(restored.heartbeatSeconds, 15);
    expect(restored.portForwards, hasLength(1));
    expect(restored.portForwards.single.listen, const HostPort(host: '127.0.0.1', port: 13389));
    expect(restored.portForwards.single.target, const HostPort(host: '192.168.1.5', port: 3389));
    expect(restored.vpnRoutes, ['10.66.0.0/24', '10.88.0.0/16']);
  });

  test('vpnRoutes default, parsing and text helpers preserve custom routes', () {
    expect(const AppConfig().vpnRoutes, ['192.168.1.0/24']);
    expect(
      AppConfig.fromJson({'entryUrl': 'wss://gw.example.com'}).vpnRoutes,
      ['192.168.1.0/24'],
    );
    expect(
      AppConfig.fromJson({
        'vpnRoutes': [' 10.66.0.0/24 ', '', '10.77.0.0/24'],
      }).vpnRoutes,
      ['10.66.0.0/24', '10.77.0.0/24'],
    );
    expect(splitVpnRoutes('10.66.0.0/24, 10.88.0.0/16，192.168.2.0/24\n'),
        ['10.66.0.0/24', '10.88.0.0/16', '192.168.2.0/24']);
    expect(splitVpnRoutes('   '), isEmpty);
    expect(formatVpnRoutes(['10.66.0.0/24', '10.88.0.0/16']),
        '10.66.0.0/24, 10.88.0.0/16');
  });

  test('defaults use the public demo device token and the example gateway address', () {
    const config = AppConfig();
    expect(config.deviceToken, 'fn-tunnel-demo-token');
    expect(defaultDeviceToken, 'fn-tunnel-demo-token');
    expect(config.entryUrl, 'ws://192.168.1.10:18081/');
    expect(
      AppConfig.fromJson({'entryUrl': 'wss://gw.example.com'}).deviceToken,
      'fn-tunnel-demo-token',
    );
  });

  test('normalizes entryUrl and path like the Windows config', () {
    expect(
      AppConfig.normalizeEntryUrl('http://gw.example.com:18081/'),
      'ws://gw.example.com:18081',
    );
    expect(
      AppConfig.normalizeEntryUrl('https://gw.example.com///'),
      'wss://gw.example.com',
    );
    expect(
      AppConfig.normalizeEntryUrl('wss://gw.example.com/path/'),
      'wss://gw.example.com/path',
    );
    const config = AppConfig(entryUrl: 'https://gw.example.com/', path: 'wisp');
    expect(config.normalizedEntryUrl, 'wss://gw.example.com');
    expect(config.normalizedPath, '/wisp/');
    expect(const AppConfig(path: '/').normalizedPath, '/');
  });

  test('login session keeps cookies per origin and rejects control chars', () {
    const session = LoginSession();
    final next = session
        .withOriginCookie(
          'https://5ddd.com',
          'entry-token=abc; os-access-code=def\r\nx-injected: 1',
        )
        .withOriginCookie('https://example.com', '   ');
    expect(next.hasCookies, isTrue);
    expect(next.originCount, 1);
    expect(next.cookiesByOrigin['https://5ddd.com'], contains('entry-token=abc'));
    expect(next.cookiesByOrigin['https://5ddd.com'], isNot(contains('\n')));
    expect(next.cookiesByOrigin.containsKey('https://example.com'), isFalse);

    final restored = LoginSession.fromJson(next.toJson());
    expect(restored.cookiesByOrigin, next.cookiesByOrigin);
    expect(
      LoginSession.fromJson({
        'cookies': {'ftp://bad.example': 'a=b'},
      }).hasCookies,
      isFalse,
    );
  });

  test('tunnelCookieHeader merges origins and bounds the header', () {
    final session = LoginSession().withOriginCookie(
      'https://5ddd.com',
      'a=1; b=2',
    ).withOriginCookie(
      'https://other.example',
      'b=2; c=3',
    );
    expect(session.tunnelCookieHeader, 'a=1; b=2; c=3');
    final huge = 'k=${'x' * (maxCookieHeaderLength + 10)}';
    expect(
      const LoginSession().withOriginCookie('https://5ddd.com', huge).tunnelCookieHeader,
      isEmpty,
    );
  });

  test('tunnelOriginOfEntryUrl maps ws and http entries to cookie origins', () {
    expect(
      tunnelOriginOfEntryUrl('wss://examplecontainer1234-0.fn.5ddd.com/'),
      'https://examplecontainer1234-0.fn.5ddd.com',
    );
    expect(
      tunnelOriginOfEntryUrl('http://192.168.1.10:18081/'),
      'http://192.168.1.10:18081',
    );
    expect(
      tunnelOriginOfEntryUrl('https://gw.example.com:443/wisp/'),
      'https://gw.example.com',
    );
    expect(tunnelOriginOfEntryUrl(''), isNull);
    expect(tunnelOriginOfEntryUrl('ftp://gw.example.com'), isNull);
  });

  test('entryUrlFromLoginVisit recognizes FN Connect entry hosts under login host', () {
    expect(
      entryUrlFromLoginVisit(
        'https://examplecontainer1234-0.example-fn-id.5ddd.com/',
        'example-fn-id.5ddd.com',
      ),
      'wss://examplecontainer1234-0.example-fn-id.5ddd.com',
    );
    expect(
      entryUrlFromLoginVisit(
        'https://examplecontainer1234-0.fn.5ddd.com/login?x=1',
        '5ddd.com',
      ),
      'wss://examplecontainer1234-0.fn.5ddd.com',
    );
    expect(
      entryUrlFromLoginVisit(
        'https://example-fn-id.5ddd.com/login',
        'example-fn-id.5ddd.com',
      ),
      isNull,
    );
    expect(
      entryUrlFromLoginVisit('https://www.example.com/', '5ddd.com'),
      isNull,
    );
    expect(
      entryUrlFromLoginVisit('http://examplecontainer1234-0.fn.5ddd.com/', '5ddd.com'),
      isNull,
    );
    expect(entryUrlFromLoginVisit('not a url', '5ddd.com'), isNull);
  });

  test('entryUrlFromGatewayOpen derives entryUrl from quick-access window.open', () {
    expect(
      entryUrlFromGatewayOpen(
        'https://examplecontainer1234-0.example-fn-id.5ddd.com',
        'example-fn-id.5ddd.com',
        loginPageHost: 'example-fn-id.5ddd.com',
      ),
      'wss://examplecontainer1234-0.example-fn-id.5ddd.com',
    );
    expect(
      entryUrlFromGatewayOpen(
        'https://examplecontainer1234-0.example-fn-id.5ddd.com/',
        '5ddd.com',
        loginPageHost: '5ddd.com',
      ),
      'wss://examplecontainer1234-0.example-fn-id.5ddd.com',
    );
    expect(
      entryUrlFromGatewayOpen(
        'http://192.168.50.10:18081',
        '192.168.50.10',
        loginPageHost: '192.168.50.10',
      ),
      'ws://192.168.50.10:18081',
    );
    expect(
      entryUrlFromGatewayOpen(
        'http://192.168.50.10/',
        '192.168.50.10',
        loginPageHost: '192.168.50.10',
      ),
      'ws://192.168.50.10',
    );
    expect(
      entryUrlFromGatewayOpen('http://evil.example:18081', '192.168.50.10',
          loginPageHost: '192.168.50.10'),
      isNull,
    );
    expect(
      entryUrlFromGatewayOpen('https://random.example.com', '5ddd.com',
          loginPageHost: '5ddd.com'),
      isNull,
    );
    expect(entryUrlFromGatewayOpen('javascript:alert(1)', '5ddd.com'), isNull);
    expect(entryUrlFromGatewayOpen('', '5ddd.com'), isNull);
  });

  test('mergeQueriedCookies prefers the first header and drops duplicates', () {
    expect(
      LoginSession.mergeQueriedCookies([
        'a=1; b=2',
        'a=9; c=3; bad; =x',
      ]),
      'a=1; b=2; c=3',
    );
    expect(LoginSession.mergeQueriedCookies(['', ' ; ']), isEmpty);
  });

  test('cookieHeaderFor prefers the entry origin and enforces the limit', () {
    final session = LoginSession()
        .withOriginCookie('https://5ddd.com', 'a=1; b=2')
        .withOriginCookie('https://entry.5ddd.com', 'b=9; c=3');
    expect(session.hasCookiesForOrigin('https://entry.5ddd.com'), isTrue);
    expect(session.hasCookiesForOrigin('https://missing.example'), isFalse);
    expect(session.hasCookiesForOrigin(null), isFalse);
    expect(
      session.cookieHeaderFor('https://entry.5ddd.com'),
      'b=9; c=3; a=1',
    );
    final first = 'a=${'x' * 10000}';
    final second = 'b=${'y' * 10000}';
    final huge = LoginSession()
        .withOriginCookie('https://entry.5ddd.com', first)
        .withOriginCookie('https://5ddd.com', second);
    expect(huge.cookieHeaderFor('https://entry.5ddd.com'), isEmpty);
  });

  test('parent-domain cookies replace stale host-only duplicates', () {
    const loginOrigin = 'https://example-fn-id.5ddd.com';
    const entryOrigin = 'https://examplecontainer1234-0.example-fn-id.5ddd.com';
    final stale = LoginSession()
        .withOriginCookie(entryOrigin, 'entry-token=old; keep=1')
        .withOriginCookie(loginOrigin, 'entry-token=old-login; os-access-code=2');
    final fresh = stale.withDomainCookie(
      'example-fn-id.5ddd.com',
      'entry-token=new; edge=3',
    );
    expect(fresh.cookiesByOrigin[entryOrigin], 'keep=1');
    expect(fresh.cookiesByOrigin[loginOrigin], 'os-access-code=2');
    expect(
      fresh.domainCookiesByHost['example-fn-id.5ddd.com'],
      'entry-token=new; edge=3',
    );
    expect(
      fresh.cookieHeaderFor(entryOrigin),
      'entry-token=new; edge=3; keep=1; os-access-code=2',
    );
    expect(fresh.hasCookiesForOrigin(entryOrigin), isTrue);
    expect(fresh.hasCookiesForOrigin('https://missing.other.example'), isFalse);

    final domainOnly = const LoginSession().withDomainCookie(
      'example-fn-id.5ddd.com',
      'entry-token=new',
    );
    expect(domainOnly.hasCookies, isTrue);
    expect(domainOnly.originCount, 1);
    expect(domainOnly.hasCookiesForOrigin(entryOrigin), isTrue);
    expect(domainOnly.hasCookiesForOrigin(loginOrigin), isTrue);
    expect(domainOnly.cookieHeaderFor(entryOrigin), 'entry-token=new');

    final restored = LoginSession.fromJson(fresh.toJson());
    expect(restored.domainCookiesByHost, fresh.domainCookiesByHost);
    expect(restored.cookiesByOrigin, fresh.cookiesByOrigin);
    expect(
      restored.cookieHeaderFor(entryOrigin),
      'entry-token=new; edge=3; keep=1; os-access-code=2',
    );
  });

  test('domain cookie helpers skip IP and localhost hosts', () {
    expect(isDomainCookieHost('example-fn-id.5ddd.com'), isTrue);
    expect(isDomainCookieHost('192.168.50.10'), isFalse);
    expect(isDomainCookieHost('localhost'), isFalse);
    expect(domainCookieProbeUrl('fn.5ddd.com'),
        'https://fn-tunnel-cookie-probe.fn.5ddd.com/');
    expect(domainCookieProbeUrl('192.168.50.10'), isNull);
  });

  test('validate', () {
    expect(const AppConfig(entryUrl: 'wss://gw.example.com').validate(), isNull);
    expect(const AppConfig(entryUrl: 'https://gw.example.com').validate(), isNull);
    expect(const AppConfig(entryUrl: '').validate(), isNotNull);
    expect(
      const AppConfig(
        entryUrl: 'wss://gw.example.com',
        loginUrl: 'ftp://5ddd.com/id',
      ).validate(),
      isNotNull,
    );
    expect(
      const AppConfig(entryUrl: 'wss://gw.example.com', loginUrl: '').validate(),
      isNotNull,
    );
    expect(AppConfig.fromJson({'entryUrl': 'wss://gw.example.com'}).loginUrl, defaultLoginUrl);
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
