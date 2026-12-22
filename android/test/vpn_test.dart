import 'package:flutter_test/flutter_test.dart';

import 'package:fn_tunnel/vpn.dart';

void main() {
  test('parseRouteCidr accepts IPv4 and IPv6', () {
    expect(
      parseRouteCidr('192.168.1.0/24'),
      const CidrRoute('192.168.1.0', 24),
    );
    expect(parseRouteCidr(' 10.0.0.5/8 '), const CidrRoute('10.0.0.5', 8));
    expect(parseRouteCidr('fd00::/8'), const CidrRoute('fd00::', 8));
    expect(parseRouteCidr('0.0.0.0/0'), const CidrRoute('0.0.0.0', 0));
  });

  test('parseRouteCidr rejects malformed input', () {
    expect(() => parseRouteCidr('192.168.1.0'), throwsFormatException);
    expect(() => parseRouteCidr('not-an-ip/24'), throwsFormatException);
    expect(() => parseRouteCidr('192.168.1.0/33'), throwsFormatException);
    expect(() => parseRouteCidr('fd00::/129'), throwsFormatException);
    expect(() => parseRouteCidr('192.168.1.0/-1'), throwsFormatException);
    expect(() => parseRouteCidr('192.168.1.0/abc'), throwsFormatException);
  });

  test('parseRouteList splits, trims and de-duplicates', () {
    final routes = parseRouteList(
      '192.168.1.0/24, 192.168.1.0/24\nfd00::/8，10.0.0.0/8',
    );
    expect(routes, const [
      CidrRoute('192.168.1.0', 24),
      CidrRoute('fd00::', 8),
      CidrRoute('10.0.0.0', 8),
    ]);
    expect(parseRouteList('   '), isEmpty);
    expect(() => parseRouteList('192.168.1.0/24, bad'), throwsFormatException);
  });

  test('VpnStatus reads the native running flag', () {
    expect(VpnStatus.fromMap({'running': true}).running, isTrue);
    expect(VpnStatus.fromMap({'running': false}).running, isFalse);
    expect(VpnStatus.fromMap(const {}).running, isFalse);
  });
}
