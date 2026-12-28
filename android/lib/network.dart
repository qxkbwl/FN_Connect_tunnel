// Local network probing used to detect when the phone is already on the
// gateway's LAN. The Android side reports the active network's link addresses;
// the pure helpers below stay testable without platform channels.

import 'dart:io' show InternetAddress;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/services.dart'
    show MethodChannel, MissingPluginException, PlatformException;

import 'config.dart';
import 'vpn.dart';

class LocalNetworkInfo {
  const LocalNetworkInfo({this.addresses = const []});

  final List<CidrRoute> addresses;

  bool get isEmpty => addresses.isEmpty;

  factory LocalNetworkInfo.fromMap(Map<Object?, Object?> map) {
    final raw = map['addresses'];
    final parsed = <CidrRoute>[];
    if (raw is List) {
      for (final item in raw) {
        if (item is! String) continue;
        try {
          parsed.add(parseRouteCidr(item));
        } on FormatException {
          // Ignore malformed native entries and keep usable addresses.
        }
      }
    }
    return LocalNetworkInfo(addresses: parsed);
  }
}

Future<LocalNetworkInfo> loadLocalNetworkInfo() async {
  if (kIsWeb) return const LocalNetworkInfo();
  try {
    final map = await const MethodChannel('fn_tunnel/network')
        .invokeMethod<Map<Object?, Object?>>('localNetwork');
    if (map == null) return const LocalNetworkInfo();
    return LocalNetworkInfo.fromMap(map);
  } on MissingPluginException {
    return const LocalNetworkInfo();
  } on PlatformException {
    return const LocalNetworkInfo();
  }
}

Future<List<InternetAddress>> resolveGatewayEntryAddresses(
  String entryUrl,
) async {
  final uri = Uri.tryParse(AppConfig.normalizeEntryUrl(entryUrl));
  final host = uri?.host.trim() ?? '';
  if (host.isEmpty) return const [];
  final literal = InternetAddress.tryParse(host);
  if (literal != null) return [literal];
  try {
    return await InternetAddress.lookup(host)
        .timeout(const Duration(milliseconds: 800));
  } catch (_) {
    return const [];
  }
}

class GatewayLanCheck {
  const GatewayLanCheck({required this.inGatewayLan, this.detail});

  final bool inGatewayLan;
  final String? detail;
}

bool _prefixMatches(List<int> a, List<int> b, int bits) {
  var remaining = bits;
  for (var i = 0; i < a.length && remaining > 0; i++) {
    final take = remaining >= 8 ? 8 : remaining;
    final mask = (0xff << (8 - take)) & 0xff;
    if ((a[i] & mask) != (b[i] & mask)) return false;
    remaining -= take;
  }
  return true;
}

bool cidrContainsAddress(CidrRoute cidr, InternetAddress address) {
  final network = InternetAddress.tryParse(cidr.address);
  if (network == null) return false;
  final a = network.rawAddress;
  final b = address.rawAddress;
  if (a.length != b.length) return false;
  return _prefixMatches(a, b, cidr.prefix);
}

bool cidrsOverlap(CidrRoute a, CidrRoute b) {
  final na = InternetAddress.tryParse(a.address);
  final nb = InternetAddress.tryParse(b.address);
  if (na == null || nb == null) return false;
  final ra = na.rawAddress;
  final rb = nb.rawAddress;
  if (ra.length != rb.length) return false;
  final bits = a.prefix < b.prefix ? a.prefix : b.prefix;
  return _prefixMatches(ra, rb, bits);
}

GatewayLanCheck checkGatewayLan({
  required String entryUrl,
  required LocalNetworkInfo localNetwork,
  List<CidrRoute> vpnRoutes = const [],
  List<InternetAddress> entryAddresses = const [],
}) {
  if (localNetwork.isEmpty) {
    return const GatewayLanCheck(inGatewayLan: false);
  }
  final normalized = AppConfig.normalizeEntryUrl(entryUrl);
  final uri = Uri.tryParse(normalized);
  final host = uri?.host.trim() ?? '';
  final parsedHost = host.isEmpty ? null : InternetAddress.tryParse(host);
  final candidates = <InternetAddress>[
    ?parsedHost,
    ...entryAddresses,
  ];

  for (final subnet in localNetwork.addresses) {
    for (final address in candidates) {
      if (cidrContainsAddress(subnet, address)) {
        return GatewayLanCheck(
          inGatewayLan: true,
          detail: '网关入口 $host 与当前局域网 ${subnet.toString()} 在同一网段',
        );
      }
    }
  }
  for (final route in vpnRoutes) {
    for (final subnet in localNetwork.addresses) {
      if (cidrsOverlap(route, subnet)) {
        return GatewayLanCheck(
          inGatewayLan: true,
          detail: '当前局域网 ${subnet.toString()} 与分流路由 ${route.toString()} 重叠',
        );
      }
    }
  }
  return const GatewayLanCheck(inGatewayLan: false);
}

String gatewayLanMessage(GatewayLanCheck check) {
  if (!check.inGatewayLan) return '';
  final detail = check.detail;
  if (detail == null || detail.isEmpty) return '已经在内网，不能启动隧道服务';
  return '已经在内网，不能启动隧道服务（$detail）';
}
