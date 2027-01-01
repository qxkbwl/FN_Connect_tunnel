// Android UI for the FN tunnel client. Deliberately uses plain setState
// instead of a state-management package: one owner with top-selected pages.

import 'dart:async';
import 'dart:io' show WebSocketException;

import 'package:material_ui/material_ui.dart';
import 'package:flutter/foundation.dart' show kDebugMode;
import 'package:flutter/services.dart'
    show MethodChannel, MissingPluginException, PlatformException;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';

import 'config.dart';
import 'error_text.dart';
import 'network.dart';
import 'port_forward.dart';
import 'socks5.dart';
import 'tunnel_client.dart';
import 'vpn.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const FnTunnelApp());
}

class FnTunnelApp extends StatelessWidget {
  const FnTunnelApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'FN Tunnel',
      theme: ThemeData(
        colorScheme: ColorScheme.fromSeed(seedColor: Colors.teal),
      ),
      home: const HomePage(),
    );
  }
}

enum _AppPage {
  status('状态', Icons.settings_ethernet),
  login('FN Connect 登录', Icons.login),
  overview('网关连接', Icons.speed),
  forward('代理与转发', Icons.swap_horiz),
  tutorial('新手教程', Icons.menu_book_outlined);

  const _AppPage(this.title, this.icon);

  final String title;
  final IconData icon;
}

class HomePage extends StatefulWidget {
  const HomePage({super.key});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  // Debug builds can pre-fill a LAN test gateway; release builds never ship one.
  final _entryUrl = TextEditingController(text: 'ws://192.168.1.10:18082/');
  final _path = TextEditingController(text: '/wisp/');
  final _token = TextEditingController(text: defaultDeviceToken);
  final _loginUrl = TextEditingController(text: defaultLoginUrl);
  final _socks5Host = TextEditingController(text: '127.0.0.1');
  final _socks5Port = TextEditingController(text: '1080');
  final _vpnRoutes = TextEditingController(text: '192.168.1.0/24');
  final _heartbeat = TextEditingController(text: '30');

  _AppPage _page = _AppPage.tutorial;
  bool _initialized = false;
  bool _menuExpanded = false;
  bool _socks5Enabled = true;
  bool _socks5AllowLan = false;
  bool _vpnRunning = false;
  bool _vpnBusy = false;
  bool _insecure = false;
  bool _showToken = false;
  List<PortForwardConfig> _forwards = const [];
  LoginSession _loginSession = const LoginSession();

  TunnelClient? _client;
  Socks5Server? _socks5;
  String? _socks5Key;
  Future<void> _socksSyncQueue = Future<void>.value();
  final VpnController _vpn = VpnController();
  final List<PortForwardServer> _forwardServers = [];
  Timer? _statsTimer;
  Timer? _configSaveTimer;
  bool _disposing = false;

  TunnelConnectionState _state = TunnelConnectionState.disconnected;
  String? _stateError;
  int _txBytes = 0;
  int _rxBytes = 0;
  int _activeStreams = 0;
  BigInt? _gatewayTx;
  BigInt? _gatewayRx;
  int? _gatewayActive;
  double _txRate = 0;
  double _rxRate = 0;
  DateTime? _statsSampleAt;
  int _statsSampleTx = 0;
  int _statsSampleRx = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_loadConfig());
  }

  Future<void> _loadConfig() async {
    final prefs = await SharedPreferences.getInstance();
    final tutorialSeen = prefs.getBool(tutorialSeenPrefsKey) ?? false;
    final config = await AppConfig.load();
    final session = await LoginSession.load();
    if (!mounted) return;
    setState(() {
      _entryUrl.text = config.normalizedEntryUrl;
      _path.text = config.path;
      if (config.deviceToken.isNotEmpty || !kDebugMode) {
        _token.text = config.deviceToken;
      }
      _loginUrl.text = config.loginUrl;
      _socks5Host.text = config.socks5Host;
      _socks5Port.text = '${config.socks5Port}';
      _socks5Enabled = config.socks5Enabled;
      _socks5AllowLan = config.socks5AllowLan;
      _insecure = config.insecure;
      _heartbeat.text = '${config.heartbeatSeconds}';
      _forwards = config.portForwards;
      _vpnRoutes.text = formatVpnRoutes(config.vpnRoutes);
      _loginSession = session;
      _page = tutorialSeen ? _AppPage.status : _AppPage.tutorial;
      _initialized = true;
    });
    if (!tutorialSeen) {
      await prefs.setBool(tutorialSeenPrefsKey, true);
    }
  }

  @override
  void dispose() {
    _disposing = true;
    final savePending = _configSaveTimer?.isActive ?? false;
    _configSaveTimer?.cancel();
    _configSaveTimer = null;
    if (savePending) {
      // Persist synchronously read form values only; running _applyConfig()
      // after dispose could reopen the SOCKS5 listener on a disposed widget.
      final config = _readForm();
      if (config.validate() == null) unawaited(config.save());
    }
    _statsTimer?.cancel();
    _statsTimer = null;
    final client = _client;
    _client = null;
    client?.disconnect();
    unawaited(_stopVpn(notify: false));
    unawaited(_stopServers());
    _entryUrl.dispose();
    _path.dispose();
    _token.dispose();
    _loginUrl.dispose();
    _socks5Host.dispose();
    _socks5Port.dispose();
    _vpnRoutes.dispose();
    _heartbeat.dispose();
    super.dispose();
  }

  AppConfig _readForm() {
    return AppConfig(
      entryUrl: AppConfig.normalizeEntryUrl(_entryUrl.text),
      path: _path.text.trim(),
      deviceToken: _token.text.trim(),
      loginUrl: _loginUrl.text.trim(),
      insecure: _insecure,
      socks5Enabled: _socks5Enabled,
      socks5Host: _socks5Host.text.trim(),
      socks5Port: int.tryParse(_socks5Port.text.trim()) ?? 0,
      socks5AllowLan: _socks5AllowLan,
      heartbeatSeconds: int.tryParse(_heartbeat.text.trim()) ?? 30,
      portForwards: _forwards,
      vpnRoutes: splitVpnRoutes(_vpnRoutes.text),
    );
  }

  void _snack(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  void _onConfigChanged({bool immediate = false}) {
    _configSaveTimer?.cancel();
    _configSaveTimer = null;
    if (immediate) {
      unawaited(_applyConfig());
      return;
    }
    _configSaveTimer = Timer(const Duration(milliseconds: 400), () {
      _configSaveTimer = null;
      unawaited(_applyConfig());
    });
  }

  Future<void> _applyConfig() async {
    if (_disposing) return;
    final config = _readForm();
    if (config.validate() != null) return;
    await config.save();
    if (_disposing || !mounted) return;
    await _syncSocks5();
  }

  bool get _isActive =>
      _client != null &&
      (_state == TunnelConnectionState.connecting ||
          _state == TunnelConnectionState.ready ||
          _state == TunnelConnectionState.backoff);

  Future<String?> _gatewayLanMessage(AppConfig config) async {
    final local = await loadLocalNetworkInfo();
    if (local.isEmpty) return null;
    List<CidrRoute> routes;
    try {
      routes = parseRouteList(_vpnRoutes.text);
    } on FormatException {
      routes = const [];
    }
    final entryAddresses =
        await resolveGatewayEntryAddresses(config.normalizedEntryUrl);
    final check = checkGatewayLan(
      entryUrl: config.normalizedEntryUrl,
      localNetwork: local,
      vpnRoutes: routes,
      entryAddresses: entryAddresses,
    );
    if (!check.inGatewayLan) return null;
    return gatewayLanMessage(check);
  }

  Future<String?> _urlGatewayLanMessage(String rawUrl) async {
    final normalized = AppConfig.normalizeEntryUrl(rawUrl);
    if (normalized.isEmpty) return null;
    final local = await loadLocalNetworkInfo();
    if (local.isEmpty) return null;
    final entryAddresses = await resolveGatewayEntryAddresses(normalized);
    final check = checkGatewayLan(
      entryUrl: normalized,
      localNetwork: local,
      entryAddresses: entryAddresses,
    );
    if (!check.inGatewayLan) return null;
    return gatewayLanMessage(check);
  }

  Future<void> _showLoginLanBlockedDialog(String message) async {
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('无法登录飞牛账号'),
        content: Text(message),
        actions: [
          FilledButton(
            onPressed: () => Navigator.of(context).pop(),
            child: const Text('知道了'),
          ),
        ],
      ),
    );
  }

  Future<bool> _connect({
    bool checkLan = true,
  }) async {
    if (_disposing) return false;
    final config = _readForm();
    final error = config.validate();
    if (error != null) {
      _snack(error);
      return false;
    }
    if (checkLan) {
      final lanMessage = await _gatewayLanMessage(config);
      if (_disposing || !mounted) return false;
      if (lanMessage != null) {
        _snack(lanMessage);
        return false;
      }
    }
    _entryUrl.text = config.entryUrl;
    await config.save();
    if (_disposing || !mounted) return false;
    _statsTimer?.cancel();
    _statsTimer = null;
    final previous = _client;
    _client = null;
    previous?.disconnect();
    await _stopVpn();
    await _stopServers();
    if (_disposing || !mounted) return false;

    final entryOrigin = tunnelOriginOfEntryUrl(config.normalizedEntryUrl);
    final hs = _loginSession.cookieHeaderFor(entryOrigin);
    late final TunnelClient client;
    client = TunnelClient(
      entryUrl: config.normalizedEntryUrl,
      path: config.normalizedPath,
      token: config.deviceToken,
      cookie: hs,
      insecure: config.insecure,
      heartbeat: Duration(seconds: config.heartbeatSeconds),
      onStateChanged: (state, err) {
        if (_disposing || !mounted || !identical(_client, client)) return;
        setState(() {
          _state = state;
          _stateError = err;
          _txBytes = client.txBytes;
          _rxBytes = client.rxBytes;
        });
      },
      onMetrics: (metrics) {
        if (_disposing || !mounted || !identical(_client, client)) return;
        if (_gatewayTx == metrics.txBytes &&
            _gatewayRx == metrics.rxBytes &&
            _gatewayActive == metrics.activeStreams) {
          return;
        }
        setState(() {
          _gatewayTx = metrics.txBytes;
          _gatewayRx = metrics.rxBytes;
          _gatewayActive = metrics.activeStreams;
        });
      },
      onLog: (level, message) => debugPrint('[$level] $message'),
    );

    setState(() {
      _client = client;
      _state = TunnelConnectionState.connecting;
      _stateError = null;
      _gatewayTx = null;
      _gatewayRx = null;
      _gatewayActive = null;
      _txBytes = 0;
      _rxBytes = 0;
      _activeStreams = 0;
      _txRate = 0;
      _rxRate = 0;
      _statsSampleAt = null;
      _statsSampleTx = 0;
      _statsSampleRx = 0;
    });

    await _syncSocks5();
    if (_disposing || !mounted || !identical(_client, client)) return false;

    for (final forward in config.portForwards) {
      if (_disposing || !mounted || !identical(_client, client)) return false;
      try {
        final server = await PortForwardServer.start(
          config: forward,
          client: client,
          onLog: (level, message) => debugPrint('[$level] $message'),
        );
        if (_disposing || !mounted || !identical(_client, client)) {
          await server.close();
          return false;
        }
        _forwardServers.add(server);
      } catch (err) {
        debugPrint('[forward] listen failed ${forward.listen}: $err');
        _snack('端口映射 ${forward.listen} 启动失败：${localServiceErrorText(err)}');
      }
    }

    _statsTimer?.cancel();
    _statsTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (_disposing || !mounted || !identical(_client, client)) return;
      final tx = client.txBytes;
      final rx = client.rxBytes;
      final active = client.activeStreams;
      final now = DateTime.now();
      final previousAt = _statsSampleAt;
      var txRate = 0.0;
      var rxRate = 0.0;
      if (previousAt != null) {
        final elapsedMs = now.difference(previousAt).inMilliseconds;
        if (elapsedMs > 0) {
          final txDelta = tx - _statsSampleTx;
          final rxDelta = rx - _statsSampleRx;
          if (txDelta >= 0) txRate = txDelta * 1000 / elapsedMs;
          if (rxDelta >= 0) rxRate = rxDelta * 1000 / elapsedMs;
        }
      }
      _statsSampleAt = now;
      _statsSampleTx = tx;
      _statsSampleRx = rx;
      if (tx == _txBytes &&
          rx == _rxBytes &&
          active == _activeStreams &&
          (txRate - _txRate).abs() < 0.5 &&
          (rxRate - _rxRate).abs() < 0.5) {
        return;
      }
      setState(() {
        _txBytes = tx;
        _rxBytes = rx;
        _activeStreams = active;
        _txRate = txRate;
        _rxRate = rxRate;
      });
    });

    try {
      await client.connect();
      if (_disposing || !mounted || !identical(_client, client)) return false;
      return true;
    } catch (err) {
      if (_disposing || !mounted || !identical(_client, client)) return false;
      final forbidden = err is WebSocketException && err.httpStatusCode == 403;
      if (mounted) {
        _snack(
          forbidden
              ? _forbiddenMessage(
                  entryOrigin: entryOrigin,
                  cookieSent: hs.isNotEmpty,
                  hasEntryCookie: _loginSession.hasCookiesForOrigin(entryOrigin),
                )
              : '连接失败：${connectionErrorText(err)}',
        );
      }
      return false;
    }
  }

  String _forbiddenMessage({
    required String? entryOrigin,
    required bool cookieSent,
    required bool hasEntryCookie,
  }) {
    if (!cookieSent) {
      return '连接失败（HTTP 403）：未携带登录 Cookie。FN Connect 边缘会拒绝没有登录状态的请求；'
          '请先在「FN Connect 登录」完成登录并进入隧道入口页面后再返回';
    }
    if (entryOrigin != null && !hasEntryCookie) {
      return '连接失败（HTTP 403）：已携带登录 Cookie，但缺少隧道入口 $entryOrigin 的登录状态。'
          '请重新登录并等待自动获取网关地址完成；1.0.4 网关无 18081 快捷访问，如自动获取失败请在「网关连接」手工填写对外端口入口并核对设备令牌';
    }
    return '连接失败（HTTP 403）：已携带登录 Cookie。可能是登录状态已过期、入口已变化或设备令牌不匹配；'
        '请重新登录或核对设备令牌';
  }

  Future<void> _disconnect() async {
    _statsTimer?.cancel();
    _statsTimer = null;
    final client = _client;
    _client = null;
    client?.disconnect();
    await _stopVpn();
    await _stopServers();
    if (_disposing || !mounted) return;
    setState(() {
      _state = TunnelConnectionState.disconnected;
      _stateError = null;
      _activeStreams = 0;
      _txRate = 0;
      _rxRate = 0;
      _statsSampleAt = null;
      _statsSampleTx = 0;
      _statsSampleRx = 0;
    });
  }

  Future<void> _closeSocks5() async {
    final socks = _socks5;
    _socks5 = null;
    _socks5Key = null;
    if (socks != null) await socks.close();
  }

  /// Starts, stops or rebinds the local SOCKS5 listener so toggling the
  /// switch or saving new settings takes effect without reconnecting.
  Future<void> _syncSocks5() {
    if (_disposing) return Future<void>.value();
    final next = _socksSyncQueue.then((_) => _syncSocks5Now());
    _socksSyncQueue = next.then<void>((_) {}, onError: (Object _) {});
    return next;
  }

  Future<void> _syncSocks5Now() async {
    if (_disposing || !mounted) return;
    final config = _readForm();
    if (!config.socks5Enabled) {
      if (_socks5 != null) {
        await _stopVpn();
        if (_disposing || !mounted) return;
        await _closeSocks5();
      }
      return;
    }
    final client = _client;
    if (client == null) return;
    final key =
        '${config.socks5Host}:${config.socks5Port}:${config.socks5AllowLan}';
    if (_socks5 != null && _socks5Key == key) return;
    final error = config.validate();
    if (error != null) {
      _snack(error);
      return;
    }
    if (_socks5 != null) {
      await _stopVpn();
      if (_disposing || !mounted) return;
      await _closeSocks5();
      if (_disposing || !mounted) return;
    }
    if (!identical(_client, client)) return;
    try {
      final server = await Socks5Server.start(
        client: client,
        host: config.socks5Host,
        port: config.socks5Port,
        allowNonLoopback: config.socks5AllowLan,
        onLog: (level, message) => debugPrint('[$level] $message'),
      );
      if (_disposing ||
          !mounted ||
          !identical(_client, client) ||
          !config.socks5Enabled) {
        await server.close();
        return;
      }
      _socks5 = server;
      _socks5Key = key;
    } catch (err) {
      debugPrint('[socks5] listen failed: $err');
      _snack('SOCKS5 启动失败：${localServiceErrorText(err)}');
    }
  }

  Future<void> _stopServers() async {
    await _closeSocks5();
    final forwards = _forwardServers.toList();
    _forwardServers.clear();
    for (final forward in forwards) {
      await forward.close();
    }
  }

  Future<void> _stopVpn({bool notify = true}) async {
    if (!_vpnRunning) return;
    _vpnRunning = false;
    try {
      await _vpn.stop();
    } catch (err) {
      debugPrint('[vpn] stop failed: $err');
    }
    if (notify && mounted) setState(() {});
  }

  Future<void> _toggleVpn() async {
    if (_vpnBusy) return;
    setState(() => _vpnBusy = true);
    try {
      if (_vpnRunning) {
        await _disconnect();
        return;
      }
      if (!vpnSupported) {
        _snack('虚拟网卡仅 Android 支持');
        return;
      }
      final config = _readForm();
      final error = config.validate();
      if (error != null) {
        _snack(error);
        return;
      }
      if (!config.socks5Enabled) {
        _snack('请先启用 SOCKS5 监听');
        return;
      }
      List<CidrRoute> routes;
      try {
        routes = parseRouteList(_vpnRoutes.text);
      } on FormatException catch (err) {
        _snack(err.message);
        return;
      }
      if (routes.isEmpty) {
        _snack('至少填写一条分流路由');
        return;
      }
      final lanMessage = await _gatewayLanMessage(config);
      if (_disposing || !mounted) return;
      if (lanMessage != null) {
        _snack(lanMessage);
        return;
      }
      if (_state != TunnelConnectionState.ready) {
        final connected = await _connect(checkLan: false);
        if (!connected || _disposing || !mounted) return;
      }
      if (_socks5 == null && _socks5Enabled) {
        await _syncSocks5();
        if (_disposing || !mounted) return;
      }
      if (_socks5 == null) {
        if (!_socks5Enabled) _snack('请先启用 SOCKS5 监听');
        return;
      }
      if (config.validate() == null) await config.save();
      if (_disposing || !mounted) return;
      final prepared = await _vpn.prepare();
      if (_disposing || !mounted) return;
      if (!prepared) {
        await _disconnect();
        _snack('未授予 VPN 权限');
        return;
      }
      try {
        await _vpn.start(
          socksHost: config.socks5Host,
          socksPort: config.socks5Port,
          routes: routes,
        );
      } on PlatformException catch (err) {
        debugPrint('[vpn] start failed: ${err.code} ${err.message}');
        await _disconnect();
        _snack('虚拟网卡启动失败：${vpnPlatformErrorText(err)}');
        return;
      }
      if (_disposing || !mounted) {
        // The page went away while the VPN was starting; dispose() could not
        // stop it because _vpnRunning was still false at that point.
        try {
          await _vpn.stop();
        } catch (_) {
          // best effort during teardown
        }
        return;
      }
      await Future<void>.delayed(const Duration(milliseconds: 500));
      VpnStatus status;
      try {
        status = await _vpn.status();
      } catch (_) {
        status = const VpnStatus(running: false);
      }
      if (_disposing || !mounted) {
        if (status.running) {
          try {
            await _vpn.stop();
          } catch (_) {
            // best effort during teardown
          }
        }
        return;
      }
      setState(() => _vpnRunning = status.running);
      if (!status.running) {
        await _disconnect();
        _snack('虚拟网卡启动失败（检查系统授权与 SOCKS5 端口）');
      }
    } finally {
      if (!_disposing && mounted) setState(() => _vpnBusy = false);
    }
  }

  Future<void> _editForward({PortForwardConfig? initial, int? index}) async {
    final result = await showDialog<PortForwardConfig>(
      context: context,
      builder: (context) => _ForwardDialog(initial: initial),
    );
    if (result == null || !mounted) return;
    setState(() {
      final next = _forwards.toList();
      if (index == null) {
        next.add(result);
      } else {
        next[index] = result;
      }
      _forwards = next;
    });
    _onConfigChanged(immediate: true);
  }

  void _removeForward(int index) {
    setState(() {
      final next = _forwards.toList()..removeAt(index);
      _forwards = next;
    });
    _onConfigChanged(immediate: true);
  }

  Future<void> _openLoginPage() async {
    final url = _loginUrl.text.trim();
    final uri = Uri.tryParse(url);
    if (uri == null ||
        (uri.scheme != 'http' && uri.scheme != 'https') ||
        uri.host.isEmpty) {
      _snack('登录页地址必须以 http:// 或 https:// 开头');
      return;
    }
    final approvedOrigin = originOfUrl(url);
    if (approvedOrigin == null) {
      _snack('登录页地址必须以 http:// 或 https:// 开头');
      return;
    }
    final lanMessage = await _gatewayLanMessage(_readForm());
    if (lanMessage != null) {
      _snack(lanMessage);
      return;
    }
    final loginPageLan = await _urlGatewayLanMessage(url);
    if (loginPageLan != null) {
      _snack('$loginPageLan；当前设备与网关处于同一内网，不能登录飞牛账号');
      return;
    }
    if (!mounted) return;
    String? lanBlockedMessage;
    final updated = await Navigator.of(context).push<LoginSession>(
      MaterialPageRoute<LoginSession>(
        builder: (_) => LoginWebViewPage(
          url: url,
          approvedOrigin: approvedOrigin,
          entryOrigin: tunnelOriginOfEntryUrl(_entryUrl.text),
          session: _loginSession,
          onToken: (token) => unawaited(_onLoginToken(token)),
          onEntryUrl: (entry) => unawaited(_onEntryUrlDiscovered(entry)),
          onLanBlocked: (message) {
            lanBlockedMessage = message;
          },
        ),
      ),
    );
    if (!mounted) return;
    if (lanBlockedMessage != null) {
      await _showLoginLanBlockedDialog(lanBlockedMessage!);
      return;
    }
    if (updated == null) return;
    setState(() {
      _loginSession = updated;
      _page = _AppPage.status;
    });
    final entryOrigin = tunnelOriginOfEntryUrl(_entryUrl.text);
    if (!updated.hasCookies) {
      _snack('已从登录页返回，但没有保存到登录状态；旧版网关可重新打开登录页等待自动获取，1.0.4 请在「网关连接」手工填写对外端口入口并填入设备令牌');
    } else if (entryOrigin != null && !updated.hasCookiesForOrigin(entryOrigin)) {
      _snack('已保存登录状态，但缺少隧道入口的 Cookie；旧版网关请重新打开登录页等待自动获取；1.0.4 请在「网关连接」手工填写对外端口入口');
    } else {
      _snack('登录状态已保存，正在自动连接网关');
    }
    if (mounted && !_isActive && updated.hasCookies) {
      await _connect();
    }
  }

  Future<void> _onLoginToken(String token) async {
    final clean = token.trim();
    if (!isValidDeviceToken(clean) || !mounted) return;
    setState(() => _token.text = clean);
    final config = _readForm();
    if (config.validate() == null) await config.save();
    _snack('已从网关页面接收设备令牌');
  }

  Future<void> _onEntryUrlDiscovered(String entryUrl) async {
    if (!mounted || _entryUrl.text.trim() == entryUrl) return;
    final previous = _entryUrl.text.trim();
    setState(() => _entryUrl.text = entryUrl);
    final config = _readForm();
    if (config.validate() == null) await config.save();
    if (!mounted) return;
    _snack('检测到新的 FN Connect 入口，隧道入口地址已从 $previous 更新为 $entryUrl');
  }

  Future<void> _clearLoginSession() async {
    await LoginSession.clear();
    try {
      await const MethodChannel('fn_tunnel/cookies').invokeMethod('clearCookies');
    } on PlatformException {
      // Native WebView cookie store may be unavailable; local state is enough.
    } on MissingPluginException {
      // Unit tests and non-Android platforms have no cookie channel.
    }
    if (!mounted) return;
    setState(() => _loginSession = const LoginSession());
    _snack('已清除保存的登录状态');
  }

  Color get _stateColor {
    switch (_state) {
      case TunnelConnectionState.ready:
        return Colors.green;
      case TunnelConnectionState.connecting:
      case TunnelConnectionState.backoff:
        return Colors.orange;
      case TunnelConnectionState.authRequired:
      case TunnelConnectionState.error:
        return Colors.red;
      case TunnelConnectionState.disconnected:
        return Colors.grey;
    }
  }

  String _formatBytes(int value) {
    if (value >= 1000000000) {
      return '${(value / 1000000000).toStringAsFixed(2)} GB';
    }
    if (value >= 1000000) {
      return '${(value / 1000000).toStringAsFixed(2)} MB';
    }
    if (value >= 1000) {
      return '${(value / 1000).toStringAsFixed(1)} KB';
    }
    return '$value B';
  }
  String _formatBig(BigInt? value) =>
      value == null ? '-' : _formatBytes(value.toInt());

  String _formatRate(double bytesPerSecond) {
    final value = bytesPerSecond.isFinite && bytesPerSecond > 0
        ? bytesPerSecond
        : 0.0;
    if (value >= 1000000000) {
      return '${(value / 1000000000).toStringAsFixed(2)} GB/s';
    }
    if (value >= 1000000) {
      return '${(value / 1000000).toStringAsFixed(2)} MB/s';
    }
    if (value >= 1000) {
      return '${(value / 1000).toStringAsFixed(1)} KB/s';
    }
    return '${value.round()} B/s';
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(
        leading: IconButton(
          key: const Key('menuToggle'),
          tooltip: _menuExpanded ? '收起菜单' : '展开菜单',
          icon: Icon(_menuExpanded ? Icons.menu_open : Icons.menu),
          onPressed: () => setState(() => _menuExpanded = !_menuExpanded),
        ),
        title: const Text('FN Tunnel'),
      ),
      body: !_initialized
          ? const Center(child: Text('正在加载…'))
          : Stack(
        children: [
          Positioned.fill(
            child: switch (_page) {
              _AppPage.tutorial => _tutorialPage(theme),
              _AppPage.overview => _overviewPage(theme),
              _AppPage.forward => _forwardPage(),
              _AppPage.status => _statusPage(theme),
              _AppPage.login => _loginPage(theme),
            },
          ),
          if (_menuExpanded) ...[
            Positioned.fill(
              child: ModalBarrier(
                color: Colors.black54,
                dismissible: true,
                onDismiss: () => setState(() => _menuExpanded = false),
              ),
            ),
            Positioned(
              left: 0,
              top: 0,
              bottom: 0,
              width: 208,
              child: Material(
                elevation: 8,
                color: theme.colorScheme.surface,
                child: _sidebar(theme),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _sidebar(ThemeData theme) {
    final selectedBg = theme.colorScheme.secondaryContainer;
    return ListView(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 8),
      children: [
        for (final page in _AppPage.values)
          Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Material(
              color: _page == page ? selectedBg : Colors.transparent,
              borderRadius: BorderRadius.circular(24),
              child: InkWell(
                key: Key('nav-${page.name}'),
                borderRadius: BorderRadius.circular(24),
                onTap: () => setState(() {
                  _page = page;
                  _menuExpanded = false;
                }),
                child: SizedBox(
                  height: 48,
                  child: Row(
                    children: [
                      SizedBox(
                        width: 44,
                        child: Align(
                          alignment: Alignment.center,
                          child: Icon(
                            page.icon,
                            size: 22,
                            color: _page == page
                                ? theme.colorScheme.onSecondaryContainer
                                : theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ),
                      Expanded(
                        child: Padding(
                          padding: const EdgeInsets.only(right: 8),
                          child: Text(
                            page.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: theme.textTheme.labelLarge?.copyWith(
                              color: _page == page
                                  ? theme.colorScheme.onSecondaryContainer
                                  : theme.colorScheme.onSurfaceVariant,
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }

  Widget _pageList(List<Widget> children) {
    return ListView(
      padding: const EdgeInsets.all(12),
      children: [...children, const SizedBox(height: 24)],
    );
  }

  Widget _overviewPage(ThemeData theme) {
    return _pageList([
      _statusCard(theme),
      const SizedBox(height: 12),
      _gatewayCard(),
    ]);
  }

  Widget _forwardPage() {
    return _pageList([
      _socks5Card(),
      const SizedBox(height: 12),
      _forwardsCard(),
    ]);
  }

  Widget _statusPage(ThemeData theme) {
    return _pageList([
      _statusCard(theme, showLogin: true),
      const SizedBox(height: 12),
      _vpnCard(theme),
    ]);
  }

  Widget _loginPage(ThemeData theme) {
    return _pageList([
      _loginCard(theme),
      const SizedBox(height: 12),
      _deviceTokenCard(theme),
    ]);
  }

  String? get _entryOrigin => tunnelOriginOfEntryUrl(_entryUrl.text);

  bool get _loginSaved => _loginSession.hasCookies;

  bool get _entryCookieReady {
    final entryOrigin = _entryOrigin;
    return entryOrigin == null || _loginSession.hasCookiesForOrigin(entryOrigin);
  }

  bool get _loggedIn => _loginSaved && _entryCookieReady;

  String _loginStatusText() {
    if (!_loginSaved) return '登录状态：尚未保存';
    if (!_entryCookieReady) return '登录状态：缺少隧道入口 Cookie，请重新登录';
    return '登录状态：已保存，可用于隧道鉴权';
  }

  Widget _loginBadge(ThemeData theme) {
    final loggedIn = _loggedIn;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(
        color: loggedIn
            ? theme.colorScheme.primaryContainer
            : theme.colorScheme.errorContainer,
        borderRadius: BorderRadius.circular(16),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(
            loggedIn ? Icons.check_circle : Icons.error_outline,
            size: 16,
            color: loggedIn
                ? theme.colorScheme.onPrimaryContainer
                : theme.colorScheme.onErrorContainer,
          ),
          const SizedBox(width: 6),
          Text(
            loggedIn ? '已登录' : '未登录',
            style: theme.textTheme.labelMedium?.copyWith(
              color: loggedIn
                  ? theme.colorScheme.onPrimaryContainer
                  : theme.colorScheme.onErrorContainer,
            ),
          ),
        ],
      ),
    );
  }

  Widget _statusCard(ThemeData theme, {bool showLogin = false}) {
    final compactStyle = theme.textTheme.bodySmall?.copyWith(
      color: theme.colorScheme.onSurfaceVariant,
    );
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (showLogin) ...[
              Text('隧道网关连接状态', style: theme.textTheme.titleSmall),
              const SizedBox(height: 8),
            ],
            Row(
              children: [
                Icon(Icons.circle, size: 12, color: _stateColor),
                const SizedBox(width: 8),
                Text(_state.label, style: theme.textTheme.titleMedium),
              ],
            ),
            if (_stateError != null) ...[
              const SizedBox(height: 6),
              Text(
                _stateError!,
                style: TextStyle(color: theme.colorScheme.error),
              ),
            ],
            const SizedBox(height: 8),
            Text(
              '上行 ${_formatBytes(_txBytes)}（实时 ${_formatRate(_txRate)}） · '
              '下行 ${_formatBytes(_rxBytes)}（实时 ${_formatRate(_rxRate)}） · 活动流 $_activeStreams',
              style: compactStyle,
            ),
            if (_gatewayTx != null || _gatewayRx != null || _gatewayActive != null) ...[
              const SizedBox(height: 2),
              Text(
                '网关 上行 ${_formatBig(_gatewayTx)} · 下行 ${_formatBig(_gatewayRx)} · 活动流 ${_gatewayActive ?? '-'}',
                style: compactStyle,
              ),
            ],
            if (showLogin) ...[
              const Divider(height: 20),
              Wrap(
                alignment: WrapAlignment.spaceBetween,
                crossAxisAlignment: WrapCrossAlignment.center,
                runSpacing: 4,
                children: [
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(Icons.verified_user_outlined, size: 18),
                      const SizedBox(width: 8),
                      Text('登录状态', style: theme.textTheme.titleSmall),
                    ],
                  ),
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      _loginBadge(theme),
                      const SizedBox(width: 4),
                      TextButton(
                        style: TextButton.styleFrom(
                          visualDensity: VisualDensity.compact,
                        ),
                        onPressed: () => setState(() {
                          _page = _AppPage.login;
                          _menuExpanded = false;
                        }),
                        child: const Text('登录设置'),
                      ),
                    ],
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _sectionCard({
    required String title,
    required List<Widget> children,
    Widget? trailing,
  }) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(title, style: Theme.of(context).textTheme.titleMedium),
                ),
                ?trailing,
              ],
            ),
            const SizedBox(height: 12),
            ...children,
          ],
        ),
      ),
    );
  }

  Widget _tutorialPage(ThemeData theme) {
    const steps = <List<String>>[
      [
        '第一步：部署网关、设置对外端口并填写入口',
        '先在飞牛中部署隧道网关。1.0.4 网关的 18081 只绑定 NAS 本机用于首次设置/管理，'
            '请在 NAS 本机或通过 SSH 隧道打开管理页，设置设备密钥、对外网关端口（1024–65535，不能是 18081）'
            '与允许访问的目标/端口；设置后页面锁定，忘记密钥或端口只能卸载重装应用。'
            '随后在「网关连接」页手工填写对外网关入口（例如 ws://<NAS 地址>:<对外端口>；'
            '外网填写经 FN Connect/反向代理映射并终止 TLS 的 wss:// 入口），路径保持 /wisp/。'
            '1.0.4 不再提供 Docker 快捷访问 18081，登录后的自动发现可能不适用；'
            '容器名仍保持 fn-tunnel-gateway 以兼容旧版本。',
      ],
      [
        '第二步：填写登录页与设备令牌',
        '打开「FN Connect 登录」→「登录设置」，填写飞牛默认登录地址'
            '（也就是 FN 设置的地址），例如 https://5ddd.com/<FN ID>。'
            '打开「FN Connect 登录」→「设备令牌」填写访问密钥：首次部署后请在网关网页（首次安全设置页）设置或生成独立密钥，'
            '并把该密钥填入这里；旧的公开示例令牌已被网关拒绝，没有任何默认令牌。'
            '忘记密钥或修改密钥/端口只能卸载重装网关应用后重新首次设置。'
            '所有修改都会自动保存，无需再点保存按钮。',
      ],
      [
        '第三步：登录并在「网关连接」确认入口',
        '打开「FN Connect 登录」点击「打开飞牛登录页」完成飞牛账号登录。'
            '登录成功后请勿关闭网页：客户端会自动打开飞牛 Docker 中的 fn-tunnel-gateway 容器，'
            '尝试通过「快捷访问」获取网关入口地址并填入「网关连接」（旧版网关/已映射入口可用）。'
            '1.0.4 网关没有 18081 快捷访问，自动获取不适用；此时请点右上角「保存并返回」，'
            '然后在「网关连接」页手工填写首次设置页选择的对外网关端口入口。'
            '如果获取到的是 HTTPS 入口，会自动转换为 wss:// 后使用。'
            '随后客户端自动访问入口站点保存登录 Cookie，完成后自动关闭网页。'
            '返回客户端后会自动跳转到「状态」页面并连接网关，隧道状态显示 READY 即正常。'
            '若提示 403，请核对「网关连接」的入口地址、登录状态与设备令牌。',
      ],
      [
        '第四步：开启虚拟网卡与分流路由',
        '在「状态」页面填写需要走隧道的路由网段（例如 192.168.1.0/24），'
            '然后点击大号「虚拟网卡开关」。开关开启时会自动连接隧道网关并启动虚拟网卡，'
            '关闭时会自动断开网关并停止虚拟网卡，无需再单独点击连接按钮。'
            '首次启动会弹出系统 VPN 授权；当前仅转发 TCP。'
            '如果检测到设备与网关处于同一内网，会提示已经在内网，不能启动隧道服务。'
            '分流路由会自动保存，重启应用后仍会保留。',
      ],
    ];
    return _pageList([
      for (var i = 0; i < steps.length; i++) ...[
        if (i > 0) const SizedBox(height: 12),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(steps[i][0], style: const TextStyle(fontWeight: FontWeight.w600)),
                const SizedBox(height: 4),
                Text(steps[i][1], style: theme.textTheme.bodySmall),
              ],
            ),
          ),
        ),
      ],
    ]);
  }

  Widget _gatewayCard() {
    return _sectionCard(
      title: '网关参数',
      children: [
        TextField(
          controller: _entryUrl,
          onChanged: (_) => _onConfigChanged(),
          decoration: const InputDecoration(
            labelText: 'entryUrl',
            hintText: 'wss://gateway.example.com',
            border: OutlineInputBorder(),
          ),
          keyboardType: TextInputType.url,
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _path,
          onChanged: (_) => _onConfigChanged(),
          decoration: const InputDecoration(
            labelText: '路径',
            hintText: '/wisp/',
            border: OutlineInputBorder(),
          ),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _heartbeat,
          onChanged: (_) => _onConfigChanged(),
          decoration: const InputDecoration(
            labelText: '心跳间隔（秒）',
            border: OutlineInputBorder(),
          ),
          keyboardType: TextInputType.number,
        ),
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text('跳过 TLS 证书校验（仅本机调试）'),
          value: _insecure,
          onChanged: (value) {
            setState(() => _insecure = value);
            _onConfigChanged(immediate: true);
          },
        ),
      ],
    );
  }

  Widget _socks5Card() {
    return _sectionCard(
      title: '本地 SOCKS5 代理',
      children: [
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text('启用 SOCKS5 监听'),
          value: _socks5Enabled,
          onChanged: (value) {
            setState(() => _socks5Enabled = value);
            _onConfigChanged(immediate: true);
          },
        ),
        Row(
          children: [
            Expanded(
              flex: 2,
              child: TextField(
                controller: _socks5Host,
                onChanged: (_) => _onConfigChanged(),
                decoration: const InputDecoration(
                  labelText: '监听地址',
                  border: OutlineInputBorder(),
                ),
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: TextField(
                controller: _socks5Port,
                onChanged: (_) => _onConfigChanged(),
                decoration: const InputDecoration(
                  labelText: '端口',
                  border: OutlineInputBorder(),
                ),
                keyboardType: TextInputType.number,
              ),
            ),
          ],
        ),
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text('允许局域网访问 SOCKS5'),
          subtitle: const Text('无认证代理，默认只监听回环地址'),
          value: _socks5AllowLan,
          onChanged: (value) {
            setState(() => _socks5AllowLan = value);
            _onConfigChanged(immediate: true);
          },
        ),
      ],
    );
  }

  Widget _vpnCard(ThemeData theme) {
    final running = _vpnRunning;
    final String stateLabel = running ? '开' : '关';
    final String hint;
    if (!vpnSupported) {
      hint = '虚拟网卡仅在 Android 上可用';
    } else if (_vpnBusy) {
      hint = running ? '正在关闭隧道…' : '正在连接网关并开启隧道…';
    } else if (running) {
      hint = '运行中 · 点击关闭（同时断开网关）';
    } else {
      hint = '已关闭 · 点击开启（同时连接网关）';
    }
    final background =
        running ? Colors.green.shade600 : theme.colorScheme.primary;
    return _sectionCard(
      title: '虚拟网卡（TUN）',
      children: [
        SizedBox(
          width: double.infinity,
          child: FilledButton(
            key: const Key('vpnToggle'),
            style: FilledButton.styleFrom(
              backgroundColor: background,
              foregroundColor: Colors.white,
              disabledBackgroundColor: Colors.grey.shade500,
              disabledForegroundColor: Colors.white,
              minimumSize: const Size.fromHeight(96),
              padding: const EdgeInsets.symmetric(vertical: 14),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(12),
              ),
            ),
            onPressed:
                vpnSupported && !_vpnBusy ? () => unawaited(_toggleVpn()) : null,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  '虚拟网卡开关',
                  style: theme.textTheme.labelLarge?.copyWith(
                    color: Colors.white70,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  stateLabel,
                  key: const Key('vpnToggleState'),
                  style: const TextStyle(
                    fontSize: 30,
                    fontWeight: FontWeight.bold,
                    height: 1.1,
                    color: Colors.white,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  hint,
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: Colors.white70,
                  ),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _vpnRoutes,
          onChanged: (_) => _onConfigChanged(),
          decoration: const InputDecoration(
            labelText: '分流路由（CIDR，逗号分隔）',
            hintText: '192.168.1.0/24, fd00::/8',
            border: OutlineInputBorder(),
          ),
        ),
        const SizedBox(height: 8),
        Text(
          vpnSupported
              ? '开关会同时连接/断开隧道网关并启停虚拟网卡；需启用 SOCKS5，首次启动会弹出系统 VPN 授权。'
                  '当前仅转发 TCP，UDP（含 DNS）不生效。若检测到设备已在网关内网，将提示并禁止启动隧道服务。'
              : '虚拟网卡仅在 Android 上可用。',
          style: theme.textTheme.bodySmall,
        ),
      ],
    );
  }

  Widget _forwardsCard() {
    return _sectionCard(
      title: '端口映射',
      trailing: IconButton(
        tooltip: '添加映射',
        icon: const Icon(Icons.add),
        onPressed: () => _editForward(),
      ),
      children: [
        if (_forwards.isEmpty)
          const Text('暂无映射。添加后，本地监听端口会通过隧道转发到远端目标。'),
        for (var i = 0; i < _forwards.length; i++)
          ListTile(
            contentPadding: EdgeInsets.zero,
            leading: const Icon(Icons.swap_horiz),
            title: Text('${_forwards[i].listen} -> ${_forwards[i].target}'),
            trailing: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                IconButton(
                  tooltip: '编辑',
                  icon: const Icon(Icons.edit_outlined),
                  onPressed: () =>
                      _editForward(initial: _forwards[i], index: i),
                ),
                IconButton(
                  tooltip: '删除',
                  icon: const Icon(Icons.delete_outline),
                  onPressed: () => _removeForward(i),
                ),
              ],
            ),
          ),
      ],
    );
  }

  Widget _deviceTokenCard(ThemeData theme) {
    return _sectionCard(
      title: '设备令牌',
      children: [
        TextField(
          key: const Key('deviceTokenField'),
          controller: _token,
          onChanged: (_) => _onConfigChanged(),
          obscureText: !_showToken,
          decoration: InputDecoration(
            labelText: '设备令牌',
            hintText: 'device token',
            border: const OutlineInputBorder(),
            suffixIcon: IconButton(
              icon: Icon(_showToken ? Icons.visibility_off : Icons.visibility),
              onPressed: () => setState(() => _showToken = !_showToken),
            ),
          ),
        ),
        const SizedBox(height: 8),
        Text(
          '修改后自动保存并生效；请填写首次安全设置页显示/设置的独立访问密钥（至少 16 位，无默认值；旧公开示例令牌已被网关拒绝），与网关配置 authorization.devices[].token 保持一致。',
          style: theme.textTheme.bodySmall,
        ),
      ],
    );
  }

  Widget _loginCard(ThemeData theme) {
    final saved = _loginSaved;
    final statusText = _loginStatusText();
    return _sectionCard(
      title: '登录设置',
      children: [
        TextField(
          controller: _loginUrl,
          onChanged: (_) => _onConfigChanged(),
          decoration: const InputDecoration(
            labelText: '登录页地址',
            hintText: 'https://5ddd.com/<FN ID>',
            border: OutlineInputBorder(),
          ),
          keyboardType: TextInputType.url,
        ),
        const SizedBox(height: 8),
        Text(
          '填写飞牛 FN 设置的登录地址；修改后自动保存。',
          style: theme.textTheme.bodySmall,
        ),
        const SizedBox(height: 12),
        Text(statusText, style: theme.textTheme.bodySmall),
        const SizedBox(height: 8),
        Text(
          '登录成功后请勿关闭网页：客户端会自动打开飞牛 Docker 中的 fn-tunnel-gateway 容器'
          '（请勿修改容器名），获取网关地址并自动填入「网关连接」，保存登录状态后自动关闭网页。',
          style: theme.textTheme.bodySmall,
        ),
        const SizedBox(height: 12),
        Wrap(
          spacing: 12,
          runSpacing: 8,
          children: [
            OutlinedButton.icon(
              onPressed: _openLoginPage,
              icon: const Icon(Icons.login),
              label: const Text('打开飞牛登录页'),
            ),
            _loginBadge(theme),
            if (saved)
              TextButton.icon(
                onPressed: _clearLoginSession,
                icon: const Icon(Icons.logout),
                label: const Text('清除登录状态'),
              ),
          ],
        ),
      ],
    );
  }
}

class _ForwardDialog extends StatefulWidget {
  const _ForwardDialog({this.initial});

  final PortForwardConfig? initial;

  @override
  State<_ForwardDialog> createState() => _ForwardDialogState();
}

class _ForwardDialogState extends State<_ForwardDialog> {
  late final TextEditingController _listenHost = TextEditingController(
    text: widget.initial?.listen.host ?? '127.0.0.1',
  );
  late final TextEditingController _listenPort = TextEditingController(
    text: '${widget.initial?.listen.port ?? 8080}',
  );
  late final TextEditingController _targetHost = TextEditingController(
    text: widget.initial?.target.host ?? '192.168.1.10',
  );
  late final TextEditingController _targetPort = TextEditingController(
    text: '${widget.initial?.target.port ?? 80}',
  );
  String? _error;

  @override
  void dispose() {
    _listenHost.dispose();
    _listenPort.dispose();
    _targetHost.dispose();
    _targetPort.dispose();
    super.dispose();
  }

  void _submit() {
    try {
      final listen = HostPort(
        host: _listenHost.text.trim(),
        port: _parsePort(_listenPort.text, '监听端口'),
      );
      final target = HostPort(
        host: _targetHost.text.trim(),
        port: _parsePort(_targetPort.text, '目标端口'),
      );
      if (listen.host.isEmpty) throw const FormatException('监听地址不能为空');
      if (target.host.isEmpty) throw const FormatException('目标主机不能为空');
      Navigator.of(context).pop(
        PortForwardConfig(listen: listen, target: target),
      );
    } on FormatException catch (err) {
      setState(() => _error = err.message);
    }
  }

  int _parsePort(String value, String name) {
    final port = int.tryParse(value.trim());
    if (port == null || port < 1 || port > 65535) {
      throw FormatException('$name无效: "$value"');
    }
    return port;
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text(widget.initial == null ? '添加端口映射' : '编辑端口映射'),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              children: [
                Expanded(
                  flex: 2,
                  child: TextField(
                    controller: _listenHost,
                    decoration: const InputDecoration(labelText: '本地地址'),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: TextField(
                    controller: _listenPort,
                    decoration: const InputDecoration(labelText: '端口'),
                    keyboardType: TextInputType.number,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  flex: 2,
                  child: TextField(
                    controller: _targetHost,
                    decoration: const InputDecoration(labelText: '目标主机'),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: TextField(
                    controller: _targetPort,
                    decoration: const InputDecoration(labelText: '端口'),
                    keyboardType: TextInputType.number,
                  ),
                ),
              ],
            ),
            if (_error != null) ...[
              const SizedBox(height: 12),
              Text(
                _error!,
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ],
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
        FilledButton(onPressed: _submit, child: const Text('确定')),
      ],
    );
  }
}

class LoginWebViewPage extends StatefulWidget {
  const LoginWebViewPage({
    super.key,
    required this.url,
    required this.approvedOrigin,
    this.entryOrigin,
    required this.session,
    required this.onToken,
    this.onEntryUrl,
    this.onLanBlocked,
  });

  final String url;
  final String approvedOrigin;
  final String? entryOrigin;
  final LoginSession session;
  final ValueChanged<String> onToken;
  final ValueChanged<String>? onEntryUrl;
  final ValueChanged<String>? onLanBlocked;

  @override
  State<LoginWebViewPage> createState() => _LoginWebViewPageState();
}

class _LoginWebViewPageState extends State<LoginWebViewPage>
    with WidgetsBindingObserver {
  static const MethodChannel _cookieChannel =
      MethodChannel('fn_tunnel/cookies');
  static const String _bridgeScript = r'''
(function () {
  if (window.__fnTunnelBridge) return;
  function post(m) { try { window.fnTunnelBridge.postMessage(m); } catch (e) {} }
  window.__fnTunnelBridge = {
    postToken: function (t) { post('fn-tunnel-token:' + String(t || '')); },
    ready: function () { post('fn-tunnel-ready'); }
  };
  post('fn-tunnel-ready');
  try { document.dispatchEvent(new Event('fn-tunnel-bridge-ready')); } catch (e) {}
})();
''';

  // Runs on every page in the login WebView. Once the fnOS desktop appears it
  // opens Docker, loads the container list, hovers fn-tunnel-gateway's
  // "快捷访问" button, clicks the 18081 entry and captures window.open's URL.
  // The URL is only reported to Dart, which validates and derives entryUrl.
  static const String _autoDiscoveryScript = r'''
(function () {
  if (window.__fnTunnelAutoDiscovery) return;
  var state = {
    reportedLogin: false,
    reportedGateway: false,
    reportedTimeout: false,
    loginAt: 0,
    dockerClickedAt: 0,
    iframeNavAt: 0,
    hoverAt: 0,
    clickAt: 0,
    stage: 'waiting',
    lastStage: ''
  };
  window.__fnTunnelAutoDiscovery = state;
  function post(m) { try { window.fnTunnelBridge.postMessage(m); } catch (e) {} }
  function status(s) {
    if (state.lastStage === s) return;
    state.lastStage = s;
    state.stage = s;
    post('fn-tunnel-discovery-stage:' + s);
  }
  function synth(win, el, types) {
    if (!el || !win) return;
    var r = el.getBoundingClientRect();
    var x = r.left + r.width / 2;
    var y = r.top + r.height / 2;
    var base = {
      bubbles: true, cancelable: true, composed: true, view: win,
      clientX: x, clientY: y, screenX: x, screenY: y,
      button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true
    };
    for (var i = 0; i < types.length; i++) {
      var t = types[i];
      try {
        if (t.indexOf('pointer') === 0) {
          if (typeof win.PointerEvent === 'function') el.dispatchEvent(new win.PointerEvent(t, base));
        } else {
          el.dispatchEvent(new win.MouseEvent(t, base));
        }
      } catch (e) {}
    }
  }
  function findDockerIcon() {
    var items = document.querySelectorAll('[data-desktop-item-id]');
    var fallback = null;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var txt = (item.textContent || '').trim();
      if (txt === 'Docker') {
        return item.querySelector('[data-desktop-item-context-hotspot="true"]') || item;
      }
      if (!fallback && txt.indexOf('Docker') >= 0) fallback = item;
    }
    if (!fallback) return null;
    return fallback.querySelector('[data-desktop-item-context-hotspot="true"]') || fallback;
  }
  function getDockerFrame() {
    var frames = document.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      var src = frames[i].src || '';
      if (src.indexOf('/apps/docker/') >= 0) return frames[i];
    }
    for (var j = 0; j < frames.length; j++) {
      try {
        var p = frames[j].contentWindow && frames[j].contentWindow.location.pathname;
        if (p && p.indexOf('/apps/docker/') === 0) return frames[j];
      } catch (e) {}
    }
    return null;
  }
  function postGateway(url) {
    if (!url || state.reportedGateway) return;
    state.reportedGateway = true;
    status('gateway');
    post('fn-tunnel-gateway:' + String(url));
  }
  function forceHover(el) {
    for (var n = 0, cur = el; cur && n < 3; n++, cur = cur.parentElement) {
      if (cur.__fnTunnelHoverForced) continue;
      (function (node) {
        try {
          var orig = node.matches;
          node.matches = function (sel) {
            if (sel === ':hover') return true;
            return orig ? orig.call(this, sel) : false;
          };
          node.__fnTunnelHoverForced = true;
        } catch (e) {}
      })(cur);
    }
  }
  function pickItem(items) {
    for (var i = 0; i < items.length; i++) {
      var label = (items[i].textContent || '').trim();
      if (label.split(':')[0] === '18081') return items[i];
    }
    return items[0] || null;
  }
  function tick() {
    try {
      if (state.reportedGateway) return;
      if (state.reportedLogin && !state.reportedTimeout && Date.now() - state.loginAt > 60000) {
        state.reportedTimeout = true;
        status('timeout');
        post('fn-tunnel-discovery-failed:timeout');
      }
      var frame = getDockerFrame();
      if (!frame) {
        var icon = findDockerIcon();
        if (!icon) return;
        if (!state.reportedLogin) {
          state.reportedLogin = true;
          state.loginAt = Date.now();
          post('fn-tunnel-login-ok');
          status('opening-docker');
        }
        if (!state.dockerClickedAt || Date.now() - state.dockerClickedAt > 6000) {
          state.dockerClickedAt = Date.now();
          synth(window, icon, ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
        }
        return;
      }
      if (!state.reportedLogin) {
        state.reportedLogin = true;
        state.loginAt = Date.now();
        post('fn-tunnel-login-ok');
      }
      var d, w;
      try {
        d = frame.contentDocument;
        w = frame.contentWindow;
      } catch (e) { return; }
      if (!d || !w) return;
      var href = '';
      try { href = String(w.location.href || ''); } catch (e) {}
      if (state.stage === 'opening-docker' || state.stage === 'waiting') status('docker');
      if (href.indexOf('/apps/docker/container') < 0) {
        if (!state.iframeNavAt || Date.now() - state.iframeNavAt > 8000) {
          state.iframeNavAt = Date.now();
          var target = '/apps/docker/container';
          try {
            var o = w.location.origin;
            if (o && o !== 'null') target = o + target;
          } catch (e) {}
          try { frame.src = target; } catch (e) {}
        }
        return;
      }
      var titleEl = d.querySelector('[title="fn-tunnel-gateway"]');
      if (!titleEl) {
        status('finding-gateway');
        return;
      }
      var card = titleEl;
      var btn = null;
      for (var up = 0; up < 8 && card; up++) {
        if (card.querySelector) btn = card.querySelector('button[title="快捷访问"]');
        if (btn) break;
        card = card.parentElement;
      }
      if (!btn) {
        status('finding-gateway');
        return;
      }
      if (!w.__fnTunnelOpenPatched) {
        try {
          Object.defineProperty(w, 'open', {
            configurable: true,
            value: function (u) { postGateway(u); return null; }
          });
          w.__fnTunnelOpenPatched = true;
        } catch (e) {}
      }
      var items = d.querySelectorAll('li.semi-dropdown-item');
      var picked = items.length ? pickItem(items) : null;
      if (!picked) {
        state.clickAt = 0;
        if (!state.hoverAt || Date.now() - state.hoverAt > 2500) {
          state.hoverAt = Date.now();
          status('hovering');
          forceHover(btn);
          synth(w, btn, ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointermove', 'mousemove']);
        }
        return;
      }
      if (!state.clickAt || Date.now() - state.clickAt > 3000) {
        state.clickAt = Date.now();
        status('clicking');
        synth(w, picked, ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
      }
    } catch (e) {
      post('fn-tunnel-discovery-error:' + String(e && e.message ? e.message : e));
    }
  }
  state.timer = setInterval(tick, 500);
  tick();
})();
''';

  static const Map<String, String> _discoveryStageMessages = {
    'opening-docker': '登录成功：正在打开飞牛 Docker 应用，请勿关闭网页，完成后会自动关闭...',
    'docker': '登录成功：正在加载容器列表，请勿关闭网页，完成后会自动关闭...',
    'finding-gateway': '登录成功：正在查找 fn-tunnel-gateway 容器，请勿关闭网页，完成后会自动关闭...',
    'hovering': '登录成功：正在获取 fn-tunnel-gateway 的快捷访问地址，请勿关闭网页，完成后会自动关闭...',
    'clicking': '登录成功：正在读取网关地址，请勿关闭网页，完成后会自动关闭...',
  };

  late final WebViewController _controller;
  LoginSession _session = const LoginSession();
  final Set<String> _visitedOrigins = <String>{};
  final Map<String, String> _lastUrlByOrigin = <String, String>{};
  String? _currentOrigin;
  String? _reportedEntryUrl;
  bool _tokenReceived = false;
  bool _popping = false;
  Future<LoginSession>? _saveInFlight;
  bool _loginSuccessDetected = false;
  bool _discoveryTimedOut = false;
  bool _autoPopped = false;
  bool _lanBlocked = false;
  String _discoveryMessage = '';
  String? _discoveryEntry;
  String? _pendingEntryOrigin;
  Timer? _entryFallbackTimer;
  Future<LocalNetworkInfo>? _localNetworkFuture;
  final Set<String> _lanCheckedAuthorities = <String>{};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _session = widget.session;
    _localNetworkFuture = loadLocalNetworkInfo();
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..addJavaScriptChannel('fnTunnelBridge', onMessageReceived: _onBridgeMessage)
      ..setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (request) {
            _recordUrl(request.url);
            return NavigationDecision.navigate;
          },
          onPageStarted: _recordUrl,
          onPageFinished: (url) {
            _recordUrl(url);
            unawaited(_afterPageFinished(url));
          },
        ),
      );
    unawaited(_enableThirdPartyCookies());
    unawaited(_restoreCookiesAndLoad());
  }

  @override
  void dispose() {
    _entryFallbackTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.detached) {
      unawaited(_captureAllAndSave());
    }
  }

  Future<void> _enableThirdPartyCookies() async {
    try {
      if (WebViewPlatform.instance is! AndroidWebViewPlatform) return;
      final controller = _controller.platform;
      final manager = WebViewCookieManager().platform;
      if (controller is AndroidWebViewController &&
          manager is AndroidWebViewCookieManager) {
        await manager.setAcceptThirdPartyCookies(controller, true);
      }
    } on PlatformException {
      // Best effort: the top-level login origin still keeps its cookies.
    } on MissingPluginException {
      // Unit tests and non-Android platforms have no Android cookie manager.
    }
  }

  void _recordUrl(String raw) {
    if (_lanBlocked || _autoPopped) return;
    final origin = originOfUrl(raw);
    _currentOrigin = origin;
    if (origin == null) return;
    _visitedOrigins.add(origin);
    _lastUrlByOrigin[origin] = raw;
    unawaited(_guardLanUrl(raw));
    final onEntryUrl = widget.onEntryUrl;
    if (onEntryUrl != null) {
      final entry = entryUrlFromLoginVisit(
        raw,
        Uri.parse(widget.approvedOrigin).host,
      );
      if (entry != null && entry != _reportedEntryUrl) {
        _reportedEntryUrl = entry;
        onEntryUrl(entry);
      }
    }
  }

  Future<LocalNetworkInfo> _localNetwork() =>
      _localNetworkFuture ??= loadLocalNetworkInfo();

  Future<String?> _gatewayLanMessageForUrl(String rawUrl) async {
    final normalized = AppConfig.normalizeEntryUrl(rawUrl);
    final uri = Uri.tryParse(normalized);
    if (uri == null || uri.host.isEmpty) return null;
    final local = await _localNetwork();
    if (local.isEmpty) return null;
    final entryAddresses = await resolveGatewayEntryAddresses(normalized);
    final check = checkGatewayLan(
      entryUrl: normalized,
      localNetwork: local,
      entryAddresses: entryAddresses,
    );
    if (!check.inGatewayLan) return null;
    return gatewayLanMessage(check);
  }

  Future<void> _guardLanUrl(String raw) async {
    if (_lanBlocked || _autoPopped) return;
    final uri = Uri.tryParse(raw.trim());
    if (uri == null || uri.host.isEmpty) return;
    final scheme = uri.scheme.toLowerCase();
    if (scheme != 'http' && scheme != 'https') {
      return;
    }
    final host = uri.host.contains(':') ? '[${uri.host}]' : uri.host;
    final port = uri.hasPort ? ':${uri.port}' : '';
    final authority = '$scheme://$host$port';
    if (!_lanCheckedAuthorities.add(authority)) return;
    final normalized = '${scheme == 'https' ? 'wss' : 'ws'}://$host$port';
    final message = await _gatewayLanMessageForUrl(normalized);
    if (message == null || _lanBlocked || _autoPopped || !mounted) return;
    _blockLan('$message；当前设备与网关处于同一内网，不能登录飞牛账号');
  }

  void _blockLan(String message) {
    if (_lanBlocked) return;
    _lanBlocked = true;
    _autoPopped = true;
    _entryFallbackTimer?.cancel();
    _entryFallbackTimer = null;
    if (mounted) {
      setState(() {
        _discoveryEntry = null;
        _pendingEntryOrigin = null;
        _discoveryMessage = message;
      });
    }
    widget.onLanBlocked?.call(message);
    if (mounted) Navigator.of(context).pop();
  }

  String get _loginHost => Uri.parse(widget.approvedOrigin).host.toLowerCase();

  Future<LoginSession> _captureDomainCookie({
    bool applyToWebView = true,
    bool fallbackToStored = false,
    bool persist = true,
  }) async {
    final host = _loginHost;
    final probe = domainCookieProbeUrl(host);
    if (probe == null) return _session;
    final value = await _getCookies(probe);
    String? cookie;
    if (value != null && value.trim().isNotEmpty) {
      final merged = LoginSession.mergeQueriedCookies([value]);
      if (merged.isNotEmpty) cookie = merged;
    }
    if (cookie == null && fallbackToStored) {
      final stored = _session.domainCookieForHost(host);
      if (stored.isNotEmpty) cookie = stored;
    }
    if (cookie == null || cookie.isEmpty) return _session;
    final previousOrigins = _session.cookiesByOrigin.keys.toList();
    final next = _session.withDomainCookie(host, cookie);
    if (next.toJson().toString() != _session.toJson().toString()) {
      _session = next;
      if (persist) await _session.save();
    }
    if (applyToWebView) {
      await _applyDomainCookieToWebView(host, cookie, previousOrigins);
    }
    return _session;
  }

  Future<void> _applyDomainCookieToWebView(
    String host,
    String cookie,
    Iterable<String> extraOrigins,
  ) async {
    try {
      await _cookieChannel.invokeMethod<int>('setCookies', {
        'url': 'https://$host/',
        'cookie': cookie,
        'domain': '.$host',
      });
    } on PlatformException {
      // Best effort; the saved jar still carries the parent-domain cookie.
      return;
    } on MissingPluginException {
      // Unit tests and non-Android platforms have no cookie channel.
      return;
    }
    final names = LoginSession.cookieNames(cookie);
    if (names.isEmpty) return;
    final origins = <String>{
      ...extraOrigins,
      ..._session.cookiesByOrigin.keys,
      ..._visitedOrigins,
      widget.approvedOrigin,
      if (widget.entryOrigin != null) widget.entryOrigin!,
    };
    for (final origin in origins) {
      if (!_session.domainHostCoversOrigin(host, origin)) continue;
      try {
        await _cookieChannel.invokeMethod<int>('removeHostCookies', {
          'url': '$origin/',
          'names': names.toList(),
        });
      } on PlatformException {
        // Best effort: handshake headers already prefer the domain cookie.
      } on MissingPluginException {
        return;
      }
    }
  }

  Future<void> _restoreCookiesAndLoad() async {
    // Prefer a parent-domain cookie already present in the WebView (or fall
    // back to the saved one) and expire stale host-only duplicates first.
    await _captureDomainCookie(
      applyToWebView: true,
      fallbackToStored: true,
      persist: false,
    );
    for (final entry in _session.domainCookiesByHost.entries) {
      await _applyDomainCookieToWebView(
        entry.key,
        entry.value,
        _session.cookiesByOrigin.keys,
      );
    }
    for (final origin in _session.cookiesByOrigin.keys) {
      final cookie = _session.cookiesByOrigin[origin] ?? '';
      final normalized = originOfUrl(origin);
      if (normalized == null || normalized != origin) continue;
      try {
        await _cookieChannel.invokeMethod<int>('setCookies', {
          'url': '$origin/',
          'cookie': cookie,
        });
      } on PlatformException {
        // Cookie restore is best effort; login still works without it.
      } on MissingPluginException {
        // Unit tests and non-Android platforms have no cookie channel.
      }
    }
    if (!mounted) return;
    await _controller.loadRequest(Uri.parse(widget.url));
  }

  Future<void> _afterPageFinished(String url) async {
    await _captureDomainCookie();
    final origin = originOfUrl(url);
    if (origin != null) {
      await _captureOrigin(origin, url, flush: false);
    }
    if (!mounted) return;
    if (_pendingEntryOrigin != null && !_autoPopped) {
      await _finishAutoEntry();
      return;
    }
    try {
      if (origin == widget.approvedOrigin) {
        await _controller.runJavaScript(_bridgeScript);
      }
      await _controller.runJavaScript(_autoDiscoveryScript);
    } on PlatformException {
      // Bridge injection is optional: page login and cookie persistence still work.
    } on MissingPluginException {
      // Unit tests and non-Android platforms have no WebView plugin.
    }
  }

  Future<String?> _getCookies(String url) async {
    try {
      final value = await _cookieChannel.invokeMethod<String>(
        'getCookies',
        {'url': url},
      );
      return value ?? '';
    } on PlatformException {
      return null;
    } on MissingPluginException {
      return null;
    }
  }

  Future<void> _captureOrigin(
    String origin,
    String url, {
    bool flush = true,
  }) async {
    final queryUrls = <String>[];
    final trimmed = url.trim();
    if (trimmed.isNotEmpty) queryUrls.add(trimmed);
    final root = '$origin/';
    if (!queryUrls.contains(root)) queryUrls.add(root);
    final headers = <String>[];
    var succeeded = false;
    for (final queryUrl in queryUrls) {
      final value = await _getCookies(queryUrl);
      if (value == null) continue;
      succeeded = true;
      headers.add(value);
    }
    if (!succeeded) return;
    final cookie = LoginSession.mergeQueriedCookies(headers);
    if (cookie.isEmpty || cookie.length > maxCookieHeaderLength) return;
    final next = _session.withOriginCookie(origin, cookie);
    if (next.toJson().toString() == _session.toJson().toString()) return;
    _session = next;
    await _session.save();
    if (!flush) return;
    await _flushCookies();
  }

  Future<void> _flushCookies() async {
    try {
      await _cookieChannel.invokeMethod<void>('flushCookies');
    } on PlatformException {
      // Ignore: WebView also persists cookies on its own.
    } on MissingPluginException {
      // No native channel on this platform.
    }
  }

  Future<LoginSession> _captureAllAndSave() {
    final pending = _saveInFlight;
    if (pending != null) return pending;
    final future = _doCaptureAllAndSave();
    _saveInFlight = future;
    return future.whenComplete(() {
      if (identical(_saveInFlight, future)) _saveInFlight = null;
    });
  }

  Future<LoginSession> _doCaptureAllAndSave() async {
    final entryOrigin = widget.entryOrigin;
    await _captureDomainCookie(applyToWebView: false);
    final origins = <String>{
      ..._visitedOrigins,
      widget.approvedOrigin,
      ?entryOrigin,
    };
    for (final origin in origins) {
      final url = _lastUrlByOrigin[origin] ?? '$origin/';
      await _captureOrigin(origin, url, flush: false);
    }
    await _flushCookies();
    await _session.save();
    return _session;
  }

  void _onBridgeMessage(JavaScriptMessage message) {
    if (_currentOrigin == null) return;
    final text = message.message.trim();
    if (text == 'fn-tunnel-login-ok') {
      _onLoginSuccessDetected();
      return;
    }
    if (text.startsWith('fn-tunnel-discovery-stage:')) {
      _onDiscoveryStage(text.substring('fn-tunnel-discovery-stage:'.length));
      return;
    }
    if (text.startsWith('fn-tunnel-discovery-failed:')) {
      _onDiscoveryFailed();
      return;
    }
    if (text.startsWith('fn-tunnel-gateway:')) {
      unawaited(_handleGatewayOpen(
        text.substring('fn-tunnel-gateway:'.length).trim(),
      ));
      return;
    }
    if (text.startsWith('fn-tunnel-discovery-error:')) return;
    if (_currentOrigin != widget.approvedOrigin) return;
    if (!text.startsWith('fn-tunnel-token:')) return;
    final token = text.substring('fn-tunnel-token:'.length).trim();
    if (!isValidDeviceToken(token)) return;
    widget.onToken(token);
    if (mounted && !_tokenReceived) {
      setState(() => _tokenReceived = true);
    }
  }

  void _onLoginSuccessDetected() {
    if (_loginSuccessDetected || !mounted) return;
    _loginSuccessDetected = true;
    _discoveryTimedOut = false;
    unawaited(_captureDomainCookie());
    setState(() {
      _discoveryMessage = '登录成功，正在自动获取网关地址，请勿关闭网页，完成后会自动关闭网页。';
    });
  }

  void _onDiscoveryStage(String stage) {
    if (!mounted || _discoveryEntry != null || _discoveryTimedOut || _autoPopped) {
      return;
    }
    final message = _discoveryStageMessages[stage];
    if (message == null || message == _discoveryMessage) return;
    setState(() => _discoveryMessage = message);
  }

  void _onDiscoveryFailed() {
    if (!mounted || _discoveryEntry != null || _autoPopped) return;
    setState(() {
      _discoveryTimedOut = true;
      _discoveryMessage = '登录成功，但自动获取网关地址超时或未找到 fn-tunnel-gateway 容器。'
          '旧版网关可确认容器运行后，在网页中打开 fn-tunnel-gateway 并点击「快捷访问」中 18081 的地址；'
          '1.0.4 网关没有 18081 快捷访问，请点右上角「保存并返回」，并在客户端「网关连接」手工填写对外端口入口。';
    });
  }

  Future<void> _handleGatewayOpen(String raw) async {
    if (raw.isEmpty ||
        _discoveryEntry != null ||
        _pendingEntryOrigin != null ||
        _autoPopped) {
      return;
    }
    final loginHost = Uri.parse(widget.approvedOrigin).host;
    final loginPageHost = Uri.tryParse(widget.url)?.host ?? '';
    final entry = entryUrlFromGatewayOpen(
      raw,
      loginHost,
      loginPageHost: loginPageHost,
    );
    if (entry == null) {
      if (mounted) {
        setState(() {
          _discoveryMessage = '已获取到地址 $raw，但它不属于当前登录域名，无法自动设为隧道入口；'
              '请确认快捷访问地址，或在「网关连接」中手动填写对外网关端口/入口地址。';
        });
      }
      return;
    }
    final lanMessage = await _gatewayLanMessageForUrl(entry);
    if (!mounted || _lanBlocked || _autoPopped) return;
    if (lanMessage != null) {
      _blockLan('$lanMessage；当前设备与网关处于同一内网，不能登录飞牛账号');
      return;
    }
    _discoveryEntry = entry;
    _discoveryTimedOut = false;
    _reportedEntryUrl = entry;
    widget.onEntryUrl?.call(entry);
    final entryOrigin = tunnelOriginOfEntryUrl(entry);
    if (entryOrigin == null) {
      if (mounted) {
        setState(() => _discoveryMessage = '已获取网关地址 $entry，但无法推导入口站点。');
      }
      return;
    }
    _pendingEntryOrigin = entryOrigin;
    _visitedOrigins.add(entryOrigin);
    _lastUrlByOrigin[entryOrigin] = '$entryOrigin/';
    if (mounted) {
      setState(() {
        _discoveryMessage = '已自动获取网关地址：$entry，正在保存登录状态，完成后将自动关闭网页...';
      });
    }
    _entryFallbackTimer?.cancel();
    _entryFallbackTimer = Timer(const Duration(seconds: 12), () {
      if (!_autoPopped) unawaited(_finishAutoEntry());
    });
    try {
      await _captureDomainCookie();
      await _controller.loadRequest(Uri.parse('$entryOrigin/'));
    } catch (_) {
      await _finishAutoEntry();
    }
  }

  Future<void> _finishAutoEntry() async {
    if (_autoPopped) return;
    _autoPopped = true;
    _entryFallbackTimer?.cancel();
    _entryFallbackTimer = null;
    final origin = _pendingEntryOrigin;
    try {
      await _captureDomainCookie();
      if (origin != null) {
        final url = _lastUrlByOrigin[origin] ?? '$origin/';
        await _captureOrigin(origin, url, flush: false);
      }
    } catch (_) {
      // Still close the login page; the session save below retries capture.
    }
    if (mounted) {
      setState(() => _discoveryMessage = '网关地址与登录状态已保存，正在自动关闭网页...');
    }
    await _popWithResult();
  }

  Future<void> _popWithResult() async {
    if (_popping) return;
    _popping = true;
    LoginSession session = _session;
    try {
      try {
        session = await _captureAllAndSave();
      } on PlatformException {
        // Return what has been captured so far.
      } on MissingPluginException {
        // Return what has been captured so far.
      }
    } finally {
      _popping = false;
    }
    if (!mounted) return;
    Navigator.of(context).pop(session);
  }

  String get _loginBannerText {
    if (_discoveryMessage.isNotEmpty) {
      final tokenPrefix = _tokenReceived && !_loginSuccessDetected
          ? '已从登录页接收设备令牌，返回后将写入配置。\n'
          : '';
      return '$tokenPrefix$_discoveryMessage';
    }
    if (_tokenReceived) {
      return '已从登录页接收设备令牌，返回后将自动保存。登录成功后请勿关闭网页：'
          '客户端会尝试自动获取网关地址并保存登录状态，完成后自动关闭网页；也可随时点右上角「保存并返回」。';
    }
    return '登录成功后请勿关闭网页：客户端会尝试打开飞牛 Docker，查找名为 fn-tunnel-gateway 的容器并获取网关地址，'
        '同时保存登录 Cookie，完成后自动关闭网页。如果页面出现设备授权入口，提交的令牌会自动回填。'
        '若自动获取失败：1.0.4 网关请在「网关连接」手工填写对外端口入口；旧版网关请检查容器名是否仍为 fn-tunnel-gateway。';
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return PopScope<LoginSession>(
      canPop: false,
      onPopInvokedWithResult: (didPop, result) {
        if (didPop) return;
        if (_lanBlocked) return;
        unawaited(_popWithResult());
      },
      child: Scaffold(
        appBar: AppBar(
          title: const Text('FN Connect 登录'),
          actions: [
            TextButton(
              onPressed: () => unawaited(_popWithResult()),
              child: const Text('保存并返回'),
            ),
          ],
        ),
        body: Column(
          children: [
            Container(
              width: double.infinity,
              color: theme.colorScheme.secondaryContainer,
              padding: const EdgeInsets.all(12),
              child: Text(_loginBannerText),
            ),
            Expanded(child: WebViewWidget(controller: _controller)),
          ],
        ),
      ),
    );
  }
}
