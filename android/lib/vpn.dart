// Android virtual network interface (VpnService) bridge.
//
// The native side runs hev-socks5-tunnel over a VpnService tun fd, using the
// app's local SOCKS5 listener as upstream. Only the CIDRs listed here are
// routed into the interface, so the rest of the phone keeps its normal network.

import 'dart:io' show InternetAddress, InternetAddressType;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

bool get vpnSupported =>
    !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

class CidrRoute {
  const CidrRoute(this.address, this.prefix);

  final String address;
  final int prefix;

  @override
  String toString() => '$address/$prefix';

  @override
  bool operator ==(Object other) =>
      other is CidrRoute && other.address == address && other.prefix == prefix;

  @override
  int get hashCode => Object.hash(address, prefix);
}

/// Parses one CIDR such as `192.168.1.0/24` or `fd00::/8`.
CidrRoute parseRouteCidr(String text) {
  final s = text.trim();
  final slash = s.lastIndexOf('/');
  if (slash <= 0 || slash == s.length - 1) {
    throw FormatException('路由需要形如 192.168.1.0/24: "$s"');
  }
  final addressText = s.substring(0, slash);
  final prefixText = s.substring(slash + 1);
  final address = InternetAddress.tryParse(addressText);
  if (address == null) {
    throw FormatException('无效的 IP 地址: "$addressText"');
  }
  final prefix = int.tryParse(prefixText);
  final max = address.type == InternetAddressType.IPv4 ? 32 : 128;
  if (prefix == null || prefix < 0 || prefix > max) {
    throw FormatException('无效的前缀长度: "$prefixText"（最大 $max）');
  }
  return CidrRoute(address.address, prefix);
}

/// Parses a comma/whitespace separated list, dropping duplicates.
List<CidrRoute> parseRouteList(String text) {
  final seen = <String>{};
  final routes = <CidrRoute>[];
  for (final part in text.split(RegExp(r'[,，\s]+'))) {
    if (part.isEmpty) continue;
    final route = parseRouteCidr(part);
    if (seen.add(route.toString())) routes.add(route);
  }
  return routes;
}

class VpnStatus {
  const VpnStatus({required this.running});

  final bool running;

  factory VpnStatus.fromMap(Map<Object?, Object?> map) =>
      VpnStatus(running: map['running'] == true);
}

class VpnController {
  static const MethodChannel _channel = MethodChannel('fn_tunnel/vpn');

  /// Shows the system VPN consent dialog if it has not been granted yet.
  Future<bool> prepare() async {
    if (!vpnSupported) return false;
    return await _channel.invokeMethod<bool>('prepare') ?? false;
  }

  Future<void> start({
    required String socksHost,
    required int socksPort,
    required List<CidrRoute> routes,
    int mtu = 1500,
    String address = '198.18.0.1',
  }) async {
    if (routes.isEmpty) {
      throw ArgumentError('至少需要一条分流路由');
    }
    await _channel.invokeMethod<void>('start', {
      'socksHost': socksHost,
      'socksPort': socksPort,
      'routes': [for (final route in routes) route.toString()],
      'mtu': mtu,
      'address': address,
    });
  }

  Future<void> stop() async {
    await _channel.invokeMethod<void>('stop');
  }

  Future<VpnStatus> status() async {
    final map = await _channel.invokeMethod<Map<Object?, Object?>>('status');
    return VpnStatus.fromMap(map ?? const {});
  }
}
