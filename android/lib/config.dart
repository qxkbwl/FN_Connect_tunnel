// Configuration model for the Android tunnel client.
//
// Field names mirror windows/src/config.js so the same mental model applies:
// entryUrl + path + deviceToken identify the gateway, socks5 is the local
// proxy listener and portForwards maps local TCP ports onto remote targets.

import 'dart:convert';

import 'package:flutter/foundation.dart' show kDebugMode;
import 'package:shared_preferences/shared_preferences.dart';

bool isLoopbackHost(String host) {
  final h = host.trim().toLowerCase();
  return h == '127.0.0.1' || h == 'localhost' || h == '::1' || h == '[::1]';
}

class HostPort {
  const HostPort({required this.host, required this.port});

  final String host;
  final int port;

  @override
  String toString() => '$host:$port';

  @override
  bool operator ==(Object other) =>
      other is HostPort && other.host == host && other.port == port;

  @override
  int get hashCode => Object.hash(host, port);
}

/// Parse a `host:port` string (IPv6 literals may be `[::1]:1080`).
HostPort parseHostPort(String value, [String name = 'address']) {
  final s = value.trim();
  String host;
  String portText;
  if (s.startsWith('[')) {
    final end = s.indexOf(']');
    if (end == -1 || end + 1 >= s.length || s[end + 1] != ':') {
      throw FormatException('$name must be "host:port", got "$s"');
    }
    host = s.substring(1, end);
    portText = s.substring(end + 2);
  } else {
    final idx = s.lastIndexOf(':');
    if (idx <= 0) {
      throw FormatException('$name must be "host:port", got "$s"');
    }
    host = s.substring(0, idx);
    portText = s.substring(idx + 1);
  }
  final port = int.tryParse(portText);
  if (port == null || port < 1 || port > 65535) {
    throw FormatException('$name has invalid port: "$s"');
  }
  if (host.isEmpty) {
    throw FormatException('$name has empty host: "$s"');
  }
  return HostPort(host: host, port: port);
}

class PortForwardConfig {
  const PortForwardConfig({
    required this.listen,
    required this.target,
  });

  final HostPort listen;
  final HostPort target;

  Map<String, Object?> toJson() => {
        'listen': listen.toString(),
        'target': target.toString(),
      };

  factory PortForwardConfig.fromJson(Map<String, Object?> json) {
    return PortForwardConfig(
      listen: parseHostPort('${json['listen'] ?? ''}', 'portForwards.listen'),
      target: parseHostPort('${json['target'] ?? ''}', 'portForwards.target'),
    );
  }

  PortForwardConfig copyWith({HostPort? listen, HostPort? target}) {
    return PortForwardConfig(
      listen: listen ?? this.listen,
      target: target ?? this.target,
    );
  }
}

class AppConfig {
  const AppConfig({
    this.entryUrl = 'ws://192.168.1.10:18081/',
    this.path = '/wisp/',
    this.deviceToken = '',
    this.insecure = false,
    this.socks5Enabled = true,
    this.socks5Host = '127.0.0.1',
    this.socks5Port = 1080,
    this.socks5AllowLan = false,
    this.heartbeatSeconds = 30,
    this.portForwards = const [],
  });

  static const String prefsKey = 'fn_tunnel_config_v1';

  final String entryUrl;
  final String path;
  final String deviceToken;
  final bool insecure;
  final bool socks5Enabled;
  final String socks5Host;
  final int socks5Port;
  final bool socks5AllowLan;
  final int heartbeatSeconds;
  final List<PortForwardConfig> portForwards;

  /// Gateway base URL without a trailing slash, matching the Windows config.
  String get normalizedEntryUrl =>
      entryUrl.trim().replaceFirst(RegExp(r'/+$'), '');

  /// Always `/.../`, matching the Windows config.
  String get normalizedPath {
    var p = path.trim();
    if (p.isEmpty) p = '/wisp/';
    if (!p.startsWith('/')) p = '/$p';
    if (!p.endsWith('/')) p = '$p/';
    return p;
  }

  HostPort get socks5 => HostPort(host: socks5Host, port: socks5Port);

  /// Returns null when the configuration is usable, otherwise a message.
  String? validate() {
    final url = normalizedEntryUrl;
    if (url.isEmpty) return '请填写网关地址 entryUrl';
    final uri = Uri.tryParse(url);
    if (uri == null || (uri.scheme != 'ws' && uri.scheme != 'wss')) {
      return '网关地址必须以 ws:// 或 wss:// 开头';
    }
    if (uri.scheme == 'ws' && !kDebugMode) {
      return '非调试构建必须使用 wss://（ws:// 会明文传输设备令牌）';
    }
    if (uri.host.isEmpty) return '网关地址缺少主机名';
    if (socks5Enabled) {
      if (socks5Host.trim().isEmpty) return 'SOCKS5 监听地址不能为空';
      if (socks5Port < 1 || socks5Port > 65535) return 'SOCKS5 端口无效';
      if (!socks5AllowLan && !isLoopbackHost(socks5Host)) {
        return 'SOCKS5 监听地址默认仅允许回环地址；如需局域网访问，请先开启“允许局域网访问”';
      }
    }
    for (final f in portForwards) {
      if (f.listen.port < 1 || f.listen.port > 65535) {
        return '端口映射监听端口无效: ${f.listen}';
      }
      if (f.target.host.isEmpty) return '端口映射目标主机不能为空';
    }
    return null;
  }

  AppConfig copyWith({
    String? entryUrl,
    String? path,
    String? deviceToken,
    bool? insecure,
    bool? socks5Enabled,
    String? socks5Host,
    int? socks5Port,
    bool? socks5AllowLan,
    int? heartbeatSeconds,
    List<PortForwardConfig>? portForwards,
  }) {
    return AppConfig(
      entryUrl: entryUrl ?? this.entryUrl,
      path: path ?? this.path,
      deviceToken: deviceToken ?? this.deviceToken,
      insecure: insecure ?? this.insecure,
      socks5Enabled: socks5Enabled ?? this.socks5Enabled,
      socks5Host: socks5Host ?? this.socks5Host,
      socks5Port: socks5Port ?? this.socks5Port,
      socks5AllowLan: socks5AllowLan ?? this.socks5AllowLan,
      heartbeatSeconds: heartbeatSeconds ?? this.heartbeatSeconds,
      portForwards: portForwards ?? this.portForwards,
    );
  }

  // deviceToken is persisted so the app reconnects after a restart without
  // retyping it. It lives in app-private shared_preferences; a keystore-backed
  // store is the planned upgrade. insecure is not persisted; it is a
  // per-session debug switch.
  Map<String, Object?> toJson() => {
        'entryUrl': entryUrl,
        'path': path,
        'deviceToken': deviceToken,
        'socks5': {
          'enabled': socks5Enabled,
          'host': socks5Host,
          'port': socks5Port,
          'allowLan': socks5AllowLan,
        },
        'heartbeatSeconds': heartbeatSeconds,
        'portForwards': [for (final f in portForwards) f.toJson()],
      };

  factory AppConfig.fromJson(Map<String, Object?> json) {
    final socks5 = json['socks5'];
    final socks5Map = socks5 is Map ? socks5 : const {};
    final forwards = json['portForwards'];
    return AppConfig(
      entryUrl: '${json['entryUrl'] ?? 'ws://192.168.1.10:18081/'}',
      path: '${json['path'] ?? '/wisp/'}',
      deviceToken: '${json['deviceToken'] ?? ''}',
      socks5Enabled: socks5Map['enabled'] != false,
      socks5Host: '${socks5Map['host'] ?? '127.0.0.1'}',
      socks5Port: (socks5Map['port'] as num?)?.toInt() ?? 1080,
      socks5AllowLan: socks5Map['allowLan'] == true,
      heartbeatSeconds: (json['heartbeatSeconds'] as num?)?.toInt() ?? 30,
      portForwards: forwards is List
          ? [
              for (final f in forwards)
                if (f is Map)
                  PortForwardConfig.fromJson(f.cast<String, Object?>()),
            ]
          : const [],
    );
  }

  static Future<AppConfig> load() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(prefsKey);
    if (raw == null || raw.isEmpty) return const AppConfig();
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map) return AppConfig.fromJson(decoded.cast<String, Object?>());
    } on FormatException {
      // Corrupt storage: fall back to defaults instead of crashing startup.
    }
    return const AppConfig();
  }

  Future<void> save() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(prefsKey, jsonEncode(toJson()));
  }
}
