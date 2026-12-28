// Configuration model for the Android tunnel client.
//
// Field names mirror windows/src/config.js so the same mental model applies:
// entryUrl + path + deviceToken identify the gateway, socks5 is the local
// proxy listener and portForwards maps local TCP ports onto remote targets.

import 'dart:convert';

import 'package:flutter/foundation.dart' show kDebugMode;
import 'package:shared_preferences/shared_preferences.dart';

const String defaultLoginUrl = 'https://5ddd.com/example-fn-id';
// Public demo token shared by the sample gateway and both clients. Production
// deployments should replace it in the gateway config and in each client.
const String defaultDeviceToken = 'fn-tunnel-demo-token';
const int maxCookieHeaderLength = 16384;
const String tutorialSeenPrefsKey = 'fn_tunnel_tutorial_seen_v1';

bool isValidDeviceToken(String value) {
  final token = value.trim();
  if (token.length < 8 || token.length > 512) return false;
  return !RegExp(r'[\s\u0000-\u001f\u007f]').hasMatch(token);
}

bool isLoopbackHost(String host) {
  final h = host.trim().toLowerCase();
  return h == '127.0.0.1' || h == 'localhost' || h == '::1' || h == '[::1]';
}

/// Canonical `scheme://host[:port]` for an http(s) URL, or null otherwise.
String? originOfUrl(String value) {
  final uri = Uri.tryParse(value.trim());
  if (uri == null || uri.host.isEmpty) return null;
  final scheme = uri.scheme.toLowerCase();
  if (scheme != 'http' && scheme != 'https') return null;
  final host = uri.host.toLowerCase();
  final h = host.contains(':') ? '[$host]' : host;
  final defaultPort = scheme == 'https' ? 443 : 80;
  final port = uri.hasPort ? uri.port : defaultPort;
  return port == defaultPort ? '$scheme://$h' : '$scheme://$h:$port';
}

/// Whether [host] can own a parent-domain cookie shared with the tunnel entry
/// subdomain (for example `.fn.5ddd.com` or
/// `.example-fn-id.5ddd.com`). IP literals and localhost cannot.
bool isDomainCookieHost(String host) {
  final h = host.trim().toLowerCase();
  if (h.isEmpty || h == 'localhost' || h.contains(':')) return false;
  if (!h.contains('.')) return false;
  if (RegExp(r'^\d{1,3}(\.\d{1,3}){3}$').hasMatch(h)) return false;
  return true;
}

/// Synthetic sibling host under [host]; `CookieManager.getCookie` on it
/// returns the parent-domain cookies that would be sent to any entry
/// subdomain, without host-only duplicates from the concrete page origin.
String? domainCookieProbeUrl(String host) {
  final h = host.trim().toLowerCase();
  if (!isDomainCookieHost(h)) return null;
  return 'https://fn-tunnel-cookie-probe.$h/';
}

/// HTTP(S) origin that serves the tunnel entry host, used to pick and check
/// the login cookie that FN Connect's edge expects.
String? tunnelOriginOfEntryUrl(String entryUrl) {
  final uri = Uri.tryParse(AppConfig.normalizeEntryUrl(entryUrl));
  if (uri == null || uri.host.isEmpty) return null;
  final scheme = uri.scheme.toLowerCase();
  final String httpScheme;
  if (scheme == 'wss' || scheme == 'https') {
    httpScheme = 'https';
  } else if (scheme == 'ws' || scheme == 'http') {
    httpScheme = 'http';
  } else {
    return null;
  }
  return originOfUrl('$httpScheme://${uri.authority}');
}

/// Derives the FN Connect tunnel entry URL from a visited page whose host is
/// `<container-id>-0.<login host>` (for example
/// `examplecontainer1234-0.fn.5ddd.com`). Recreating the gateway container changes
/// that host, so the login WebView refreshes entryUrl from the page the user
/// actually opened instead of keeping a stale address.
String? entryUrlFromLoginVisit(String url, String loginHost) {
  final uri = Uri.tryParse(url.trim());
  if (uri == null || uri.host.isEmpty) return null;
  if (uri.scheme.toLowerCase() != 'https') return null;
  final host = uri.host.toLowerCase();
  final base = loginHost.trim().toLowerCase();
  if (base.isEmpty || host == base || !host.endsWith('.$base')) return null;
  if (!host.split('.').first.endsWith('-0')) return null;
  return 'wss://$host';
}

/// Derives the tunnel entry URL from the address Docker's quick-access menu
/// opens. Externally the page opens `https://<container-id>-0.<login host>`
/// (turned into wss://); on a LAN login it opens `http://<login host>:<port>`
/// (turned into ws://).
String? entryUrlFromGatewayOpen(
  String url,
  String loginHost, {
  String? loginPageHost,
}) {
  final external = entryUrlFromLoginVisit(url, loginHost);
  if (external != null) return external;
  final uri = Uri.tryParse(url.trim());
  if (uri == null || uri.host.isEmpty) return null;
  if (uri.scheme.toLowerCase() != 'http') return null;
  final host = uri.host.toLowerCase();
  final base = loginHost.trim().toLowerCase();
  final pageHost = (loginPageHost ?? '').trim().toLowerCase();
  if (host != base && (pageHost.isEmpty || host != pageHost)) return null;
  final port = uri.hasPort ? uri.port : 80;
  final h = host.contains(':') ? '[$host]' : host;
  return port == 80 ? 'ws://$h' : 'ws://$h:$port';
}

/// Splits the VPN route text field into trimmed non-empty CIDR entries.
List<String> splitVpnRoutes(String value) {
  return [
    for (final part in value.split(RegExp(r'[,，\s]+')))
      if (part.trim().isNotEmpty) part.trim(),
  ];
}

String formatVpnRoutes(Iterable<String> routes) =>
    routes.map((r) => r.trim()).where((r) => r.isNotEmpty).join(', ');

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
    this.deviceToken = defaultDeviceToken,
    this.loginUrl = defaultLoginUrl,
    this.insecure = false,
    this.socks5Enabled = true,
    this.socks5Host = '127.0.0.1',
    this.socks5Port = 1080,
    this.socks5AllowLan = false,
    this.heartbeatSeconds = 30,
    this.portForwards = const [],
    this.vpnRoutes = const ['192.168.1.0/24'],
  });

  static const String prefsKey = 'fn_tunnel_config_v1';

  final String entryUrl;
  final String path;
  final String deviceToken;
  final String loginUrl;
  final bool insecure;
  final bool socks5Enabled;
  final String socks5Host;
  final int socks5Port;
  final bool socks5AllowLan;
  final int heartbeatSeconds;
  final List<PortForwardConfig> portForwards;
  final List<String> vpnRoutes;

  /// Accepts ws(s)://, http(s):// and bare host inputs; http(s) becomes ws(s).
  static String normalizeEntryUrl(String value) {
    var s = value.trim();
    if (s.isEmpty) return s;
    final sep = s.indexOf('://');
    if (sep > 0) {
      final scheme = s.substring(0, sep).toLowerCase();
      final rest = s.substring(sep + 3);
      if (scheme == 'http') {
        s = 'ws://$rest';
      } else if (scheme == 'https') {
        s = 'wss://$rest';
      }
    }
    return s.replaceFirst(RegExp(r'/+$'), '');
  }

  /// Gateway base URL without a trailing slash, matching the Windows config.
  String get normalizedEntryUrl => normalizeEntryUrl(entryUrl);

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
      return '网关地址必须以 ws://、wss://、http:// 或 https:// 开头';
    }
    if (uri.scheme == 'ws' && !kDebugMode) {
      return '非调试构建必须使用 wss://（ws:// 会明文传输设备令牌）';
    }
    if (uri.host.isEmpty) return '网关地址缺少主机名';
    final login = loginUrl.trim();
    if (login.isEmpty) return '请填写登录页地址 loginUrl';
    final loginUri = Uri.tryParse(login);
    if (loginUri == null ||
        (loginUri.scheme != 'http' && loginUri.scheme != 'https') ||
        loginUri.host.isEmpty) {
      return '登录页地址必须以 http:// 或 https:// 开头';
    }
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
    String? loginUrl,
    bool? insecure,
    bool? socks5Enabled,
    String? socks5Host,
    int? socks5Port,
    bool? socks5AllowLan,
    int? heartbeatSeconds,
    List<PortForwardConfig>? portForwards,
    List<String>? vpnRoutes,
  }) {
    return AppConfig(
      entryUrl: entryUrl ?? this.entryUrl,
      path: path ?? this.path,
      deviceToken: deviceToken ?? this.deviceToken,
      loginUrl: loginUrl ?? this.loginUrl,
      insecure: insecure ?? this.insecure,
      socks5Enabled: socks5Enabled ?? this.socks5Enabled,
      socks5Host: socks5Host ?? this.socks5Host,
      socks5Port: socks5Port ?? this.socks5Port,
      socks5AllowLan: socks5AllowLan ?? this.socks5AllowLan,
      heartbeatSeconds: heartbeatSeconds ?? this.heartbeatSeconds,
      portForwards: portForwards ?? this.portForwards,
      vpnRoutes: vpnRoutes ?? this.vpnRoutes,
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
        'loginUrl': loginUrl,
        'socks5': {
          'enabled': socks5Enabled,
          'host': socks5Host,
          'port': socks5Port,
          'allowLan': socks5AllowLan,
        },
        'heartbeatSeconds': heartbeatSeconds,
        'portForwards': [for (final f in portForwards) f.toJson()],
        'vpnRoutes': vpnRoutes,
      };

  factory AppConfig.fromJson(Map<String, Object?> json) {
    final socks5 = json['socks5'];
    final socks5Map = socks5 is Map ? socks5 : const {};
    final forwards = json['portForwards'];
    final routes = json['vpnRoutes'];
    return AppConfig(
      entryUrl: '${json['entryUrl'] ?? 'ws://192.168.1.10:18081/'}',
      path: '${json['path'] ?? '/wisp/'}',
      deviceToken: '${json['deviceToken'] ?? defaultDeviceToken}',
      loginUrl: '${json['loginUrl'] ?? defaultLoginUrl}',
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
      vpnRoutes: routes is List
          ? [
              for (final r in routes)
                if ('$r'.trim().isNotEmpty) '$r'.trim(),
            ]
          : const ['192.168.1.0/24'],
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

/// Cookie jar captured from the in-app login WebView, grouped by origin.
/// Parent-domain cookies (such as FN Connect's `entry-token`) are stored
/// separately because Android's `CookieManager.getCookie(origin)` returns
/// host-only and domain cookies in one flat header and can surface a stale
/// host-only duplicate first.
/// Stored in app-private shared_preferences; never logged.
class LoginSession {
  const LoginSession({
    this.cookiesByOrigin = const {},
    this.domainCookiesByHost = const {},
  });

  static const String prefsKey = 'fn_tunnel_login_v1';

  final Map<String, String> cookiesByOrigin;
  final Map<String, String> domainCookiesByHost;

  bool get hasCookies =>
      cookiesByOrigin.values.any((v) => v.trim().isNotEmpty) ||
      domainCookiesByHost.values.any((v) => v.trim().isNotEmpty);

  int get originCount =>
      cookiesByOrigin.values.where((v) => v.trim().isNotEmpty).length +
      domainCookiesByHost.values.where((v) => v.trim().isNotEmpty).length;

  bool hasCookiesForOrigin(String? origin) {
    if (origin == null) return false;
    if ((cookiesByOrigin[origin] ?? '').trim().isNotEmpty) return true;
    return _matchingDomainEntries(origin)
        .any((entry) => entry.value.trim().isNotEmpty);
  }

  /// Header captured for [host]'s parent domain, if any, or empty.
  String domainCookieForHost(String host) {
    final clean = host.trim().toLowerCase();
    if (clean.isEmpty) return '';
    final entries = _domainEntriesForHost(clean);
    for (final entry in entries) {
      if (entry.value.trim().isNotEmpty) return entry.value;
    }
    return '';
  }

  bool domainHostCoversOrigin(String domainHost, String origin) {
    return _hostMatchesDomain(_originHost(origin), domainHost.trim().toLowerCase());
  }

  /// Stores parent-domain cookies captured through a sibling probe host and
  /// removes those same cookie names from matching host-only origin buckets so
  /// a stale host-only copy cannot shadow the fresh domain cookie.
  LoginSession withDomainCookie(String host, String cookie) {
    final cleanHost = host.trim().toLowerCase();
    if (cleanHost.isEmpty) return this;
    final nextDomains = Map<String, String>.from(domainCookiesByHost);
    final clean = _sanitizeCookieHeader(cookie);
    if (clean.isEmpty) {
      nextDomains.remove(cleanHost);
    } else {
      nextDomains[cleanHost] = clean;
    }
    final nextCookies = Map<String, String>.from(cookiesByOrigin);
    if (clean.isNotEmpty) {
      final names = cookieNames(clean);
      for (final entry in nextCookies.entries.toList()) {
        if (!_hostMatchesDomain(_originHost(entry.key), cleanHost)) continue;
        final filtered = _dropCookieNames(entry.value, names);
        if (filtered.isEmpty) {
          nextCookies.remove(entry.key);
        } else if (filtered != entry.value) {
          nextCookies[entry.key] = filtered;
        }
      }
    }
    return LoginSession(
      cookiesByOrigin: nextCookies,
      domainCookiesByHost: nextDomains,
    );
  }

  LoginSession withOriginCookie(String origin, String cookie) {
    final next = Map<String, String>.from(cookiesByOrigin);
    var clean = _sanitizeCookieHeader(cookie);
    if (clean.isNotEmpty) {
      final coveredNames = <String>{};
      for (final entry in _matchingDomainEntries(origin)) {
        coveredNames.addAll(cookieNames(entry.value));
      }
      if (coveredNames.isNotEmpty) {
        clean = _dropCookieNames(clean, coveredNames);
      }
    }
    if (clean.isEmpty) {
      next.remove(origin);
    } else {
      next[origin] = clean;
    }
    return LoginSession(
      cookiesByOrigin: next,
      domainCookiesByHost: domainCookiesByHost,
    );
  }

  /// Merges `getCookie` results for one origin. Earlier headers win on a
  /// duplicate cookie name, so callers should query the most specific URL
  /// (the last visited page) before the origin root.
  static String mergeQueriedCookies(Iterable<String> headers) {
    return _mergeCookieHeaders(headers);
  }

  static String _mergeCookieHeaders(Iterable<String> headers) {
    final pairs = <String>[];
    final seenNames = <String>{};
    for (final header in headers) {
      for (final raw in header.split(';')) {
        final pair = raw.trim();
        final eq = pair.indexOf('=');
        if (eq <= 0) continue;
        final name = pair.substring(0, eq).trim();
        if (name.isEmpty || !seenNames.add(name)) continue;
        pairs.add(pair);
      }
    }
    return pairs.join('; ');
  }

  /// Cookie names present in a Cookie header, e.g. `entry-token`.
  static Set<String> cookieNames(String header) {
    final names = <String>{};
    for (final raw in header.split(';')) {
      final pair = raw.trim();
      final eq = pair.indexOf('=');
      if (eq <= 0) continue;
      final name = pair.substring(0, eq).trim();
      if (name.isNotEmpty) names.add(name);
    }
    return names;
  }

  /// One bounded Cookie header for the tunnel handshake (best effort).
  String get tunnelCookieHeader => cookieHeaderFor(null);

  /// Like [tunnelCookieHeader], but parent-domain cookies for
  /// [preferredOrigin]'s host and then cookies captured for
  /// [preferredOrigin] itself come first so the freshest edge session wins.
  String cookieHeaderFor(String? preferredOrigin) {
    final headers = <String>[];
    if (preferredOrigin != null) {
      final host = _originHost(preferredOrigin);
      if (host != null) {
        headers.addAll(
          _domainEntriesForHost(host).map((entry) => entry.value),
        );
      }
      final preferred = cookiesByOrigin[preferredOrigin];
      if (preferred != null) headers.add(preferred);
      for (final entry in cookiesByOrigin.entries) {
        if (entry.key != preferredOrigin) headers.add(entry.value);
      }
    } else {
      final domains = domainCookiesByHost.entries.toList()
        ..sort((a, b) => b.key.length.compareTo(a.key.length));
      headers.addAll(domains.map((entry) => entry.value));
      headers.addAll(cookiesByOrigin.values);
    }
    final joined = _mergeCookieHeaders(headers);
    if (joined.isEmpty || joined.length > maxCookieHeaderLength) return '';
    return joined;
  }

  Map<String, Object?> toJson() => {
        'cookies': cookiesByOrigin,
        if (domainCookiesByHost.isNotEmpty)
          'domainCookies': domainCookiesByHost,
      };

  factory LoginSession.fromJson(Map<String, Object?> json) {
    final raw = json['cookies'];
    final cookies = <String, String>{};
    if (raw is Map) {
      for (final entry in raw.entries) {
        final origin = '${entry.key}'.trim();
        final cookie = _sanitizeCookieHeader('${entry.value ?? ''}');
        if (origin.startsWith('http://') ||
            origin.startsWith('https://')) {
          if (cookie.isNotEmpty) cookies[origin] = cookie;
        }
      }
    }
    final rawDomains = json['domainCookies'];
    final domains = <String, String>{};
    if (rawDomains is Map) {
      for (final entry in rawDomains.entries) {
        final host = '${entry.key}'.trim().toLowerCase();
        final cookie = _sanitizeCookieHeader('${entry.value ?? ''}');
        if (isDomainCookieHost(host) && cookie.isNotEmpty) {
          domains[host] = cookie;
        }
      }
    }
    return LoginSession(
      cookiesByOrigin: cookies,
      domainCookiesByHost: domains,
    );
  }

  static Future<LoginSession> load() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(prefsKey);
    if (raw == null || raw.isEmpty) return const LoginSession();
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map) {
        return LoginSession.fromJson(decoded.cast<String, Object?>());
      }
    } on FormatException {
      // Corrupt storage: start with an empty cookie jar.
    }
    return const LoginSession();
  }

  Future<void> save() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(prefsKey, jsonEncode(toJson()));
  }

  static Future<void> clear() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(prefsKey);
  }

  static String? _originHost(String? origin) {
    if (origin == null) return null;
    final uri = Uri.tryParse(origin.trim());
    if (uri == null || uri.host.isEmpty) return null;
    return uri.host.toLowerCase();
  }

  static bool _hostMatchesDomain(String? host, String domainHost) {
    if (host == null || host.isEmpty || domainHost.isEmpty) return false;
    return host == domainHost || host.endsWith('.$domainHost');
  }

  List<MapEntry<String, String>> _domainEntriesForHost(String host) {
    final entries = domainCookiesByHost.entries
        .where((entry) => _hostMatchesDomain(host, entry.key))
        .toList()
      ..sort((a, b) => b.key.length.compareTo(a.key.length));
    return entries;
  }

  List<MapEntry<String, String>> _matchingDomainEntries(String? origin) {
    final host = _originHost(origin);
    if (host == null) return const [];
    return _domainEntriesForHost(host);
  }

  static String _dropCookieNames(String header, Set<String> names) {
    if (names.isEmpty) return _sanitizeCookieHeader(header);
    final pairs = <String>[];
    for (final raw in header.split(';')) {
      final pair = raw.trim();
      final eq = pair.indexOf('=');
      if (eq <= 0) continue;
      final name = pair.substring(0, eq).trim();
      if (name.isEmpty || names.contains(name)) continue;
      pairs.add(pair);
    }
    return _sanitizeCookieHeader(pairs.join('; '));
  }

  static String _sanitizeCookieHeader(String value) {
    var cookie = value.trim();
    if (cookie.isEmpty) return '';
    cookie = cookie.replaceAll(RegExp(r'[\r\n\u0000-\u001f\u007f]'), ' ');
    if (cookie.length > maxCookieHeaderLength) return '';
    return cookie;
  }
}
