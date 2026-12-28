import 'dart:io' show InternetAddress;

import 'package:flutter_test/flutter_test.dart';

import 'package:fn_tunnel/network.dart';
import 'package:fn_tunnel/vpn.dart';

void main() {
  test('cidr helpers handle containment and overlap', () {
    final local = parseRouteCidr('192.168.50.23/24');
    expect(
      cidrContainsAddress(local, InternetAddress('192.168.50.10')),
      isTrue,
    );
    expect(
      cidrContainsAddress(local, InternetAddress('192.168.1.10')),
      isFalse,
    );
    expect(
      cidrsOverlap(parseRouteCidr('192.168.50.0/24'), local),
      isTrue,
    );
    expect(
      cidrsOverlap(parseRouteCidr('192.168.1.0/24'), local),
      isFalse,
    );
    expect(
      cidrsOverlap(parseRouteCidr('fd00::/8'), parseRouteCidr('fd00::1/64')),
      isTrue,
    );
  });

  test('detects an entry URL on the current LAN', () {
    final local = LocalNetworkInfo(
      addresses: [parseRouteCidr('192.168.50.23/24')],
    );
    final check = checkGatewayLan(
      entryUrl: 'ws://192.168.50.10:18081',
      localNetwork: local,
    );
    expect(check.inGatewayLan, isTrue);
    expect(gatewayLanMessage(check), contains('已经在内网，不能启动隧道服务'));
  });

  test('detects a LAN subnet matching configured VPN routes', () {
    final local = LocalNetworkInfo(
      addresses: [parseRouteCidr('192.168.50.23/24')],
    );
    final check = checkGatewayLan(
      entryUrl: 'wss://entry.example.com',
      localNetwork: local,
      vpnRoutes: [parseRouteCidr('192.168.50.0/24')],
    );
    expect(check.inGatewayLan, isTrue);
    expect(gatewayLanMessage(check), contains('分流路由'));
  });

  test('allows a remote gateway on a different network', () {
    final local = LocalNetworkInfo(
      addresses: [parseRouteCidr('192.168.50.23/24')],
    );
    final check = checkGatewayLan(
      entryUrl: 'ws://192.168.1.10:18081',
      localNetwork: local,
      vpnRoutes: [parseRouteCidr('192.168.1.0/24')],
    );
    expect(check.inGatewayLan, isFalse);
    expect(gatewayLanMessage(check), isEmpty);
  });

  test('uses resolved host addresses for hostname entries', () {
    final local = LocalNetworkInfo(
      addresses: [parseRouteCidr('192.168.50.23/24')],
    );
    final check = checkGatewayLan(
      entryUrl: 'wss://nas.example.test',
      localNetwork: local,
      entryAddresses: [InternetAddress('192.168.50.10')],
    );
    expect(check.inGatewayLan, isTrue);
  });

  test('missing local network info never blocks', () {
    final check = checkGatewayLan(
      entryUrl: 'ws://192.168.50.10:18081',
      localNetwork: const LocalNetworkInfo(),
      vpnRoutes: [parseRouteCidr('192.168.50.0/24')],
    );
    expect(check.inGatewayLan, isFalse);
  });
}
