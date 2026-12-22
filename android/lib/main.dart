// Single-page Android UI for the FN tunnel client. Deliberately uses plain
// setState instead of a state-management package: one screen, one owner.

import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter/foundation.dart' show kDebugMode;
import 'package:flutter/services.dart' show PlatformException;
import 'package:webview_flutter/webview_flutter.dart';

import 'config.dart';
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

class HomePage extends StatefulWidget {
  const HomePage({super.key});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  // Debug builds pre-fill the LAN test gateway; release builds never ship it.
  static const _devToken = 'test-token-please-change-123456';
  final _entryUrl = TextEditingController(text: 'ws://192.168.1.10:18081/');
  final _path = TextEditingController(text: '/wisp/');
  final _token = TextEditingController(text: kDebugMode ? _devToken : '');
  final _socks5Host = TextEditingController(text: '127.0.0.1');
  final _socks5Port = TextEditingController(text: '1080');
  final _vpnRoutes = TextEditingController(text: '192.168.1.0/24');
  final _heartbeat = TextEditingController(text: '30');

  bool _socks5Enabled = true;
  bool _socks5AllowLan = false;
  bool _vpnRunning = false;
  bool _insecure = false;
  bool _showToken = false;
  List<PortForwardConfig> _forwards = const [];

  TunnelClient? _client;
  Socks5Server? _socks5;
  final VpnController _vpn = VpnController();
  final List<PortForwardServer> _forwardServers = [];
  Timer? _statsTimer;

  TunnelConnectionState _state = TunnelConnectionState.disconnected;
  String? _stateError;
  int _txBytes = 0;
  int _rxBytes = 0;
  int _activeStreams = 0;
  BigInt? _gatewayTx;
  BigInt? _gatewayRx;
  int? _gatewayActive;

  @override
  void initState() {
    super.initState();
    unawaited(_loadConfig());
  }

  Future<void> _loadConfig() async {
    final config = await AppConfig.load();
    if (!mounted) return;
    setState(() {
      _entryUrl.text = config.entryUrl;
      _path.text = config.path;
      if (config.deviceToken.isNotEmpty || !kDebugMode) {
        _token.text = config.deviceToken;
      }
      _socks5Host.text = config.socks5Host;
      _socks5Port.text = '${config.socks5Port}';
      _socks5Enabled = config.socks5Enabled;
      _socks5AllowLan = config.socks5AllowLan;
      _insecure = config.insecure;
      _heartbeat.text = '${config.heartbeatSeconds}';
      _forwards = config.portForwards;
    });
  }

  @override
  void dispose() {
    _statsTimer?.cancel();
    unawaited(_stopVpn(notify: false));
    unawaited(_stopServers());
    _client?.disconnect();
    _entryUrl.dispose();
    _path.dispose();
    _token.dispose();
    _socks5Host.dispose();
    _socks5Port.dispose();
    _vpnRoutes.dispose();
    _heartbeat.dispose();
    super.dispose();
  }

  AppConfig _readForm() {
    return AppConfig(
      entryUrl: _entryUrl.text.trim(),
      path: _path.text.trim(),
      deviceToken: _token.text.trim(),
      insecure: _insecure,
      socks5Enabled: _socks5Enabled,
      socks5Host: _socks5Host.text.trim(),
      socks5Port: int.tryParse(_socks5Port.text.trim()) ?? 0,
      socks5AllowLan: _socks5AllowLan,
      heartbeatSeconds: int.tryParse(_heartbeat.text.trim()) ?? 30,
      portForwards: _forwards,
    );
  }

  void _snack(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  Future<void> _saveConfig() async {
    final config = _readForm();
    final error = config.validate();
    if (error != null) {
      _snack(error);
      return;
    }
    await config.save();
    _snack('配置已保存');
  }

  bool get _isActive =>
      _client != null &&
      (_state == TunnelConnectionState.connecting ||
          _state == TunnelConnectionState.ready ||
          _state == TunnelConnectionState.backoff);

  Future<void> _toggleConnection() async {
    if (_isActive) {
      await _disconnect();
    } else {
      await _connect();
    }
  }

  Future<void> _connect() async {
    final config = _readForm();
    final error = config.validate();
    if (error != null) {
      _snack(error);
      return;
    }
    await config.save();
    await _stopVpn();
    await _stopServers();

    final client = TunnelClient(
      entryUrl: config.normalizedEntryUrl,
      path: config.normalizedPath,
      token: config.deviceToken,
      insecure: config.insecure,
      heartbeat: Duration(seconds: config.heartbeatSeconds),
      onStateChanged: (state, err) {
        if (!mounted) return;
        setState(() {
          _state = state;
          _stateError = err;
          _txBytes = _client?.txBytes ?? 0;
          _rxBytes = _client?.rxBytes ?? 0;
        });
      },
      onMetrics: (metrics) {
        if (!mounted) return;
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
    });

    if (config.socks5Enabled) {
      try {
        _socks5 = await Socks5Server.start(
          client: client,
          host: config.socks5Host,
          port: config.socks5Port,
          allowNonLoopback: config.socks5AllowLan,
          onLog: (level, message) => debugPrint('[$level] $message'),
        );
      } catch (err) {
        _snack('SOCKS5 启动失败: $err');
      }
    }

    for (final forward in config.portForwards) {
      try {
        _forwardServers.add(await PortForwardServer.start(
          config: forward,
          client: client,
          onLog: (level, message) => debugPrint('[$level] $message'),
        ));
      } catch (err) {
        _snack('端口映射 ${forward.listen} 启动失败: $err');
      }
    }

    _statsTimer?.cancel();
    _statsTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted || _client == null) return;
      setState(() {
        _txBytes = _client!.txBytes;
        _rxBytes = _client!.rxBytes;
        _activeStreams = _client!.activeStreams;
      });
    });

    try {
      await client.connect();
    } catch (err) {
      if (mounted) _snack('连接失败: $err');
    }
  }

  Future<void> _disconnect() async {
    _statsTimer?.cancel();
    _statsTimer = null;
    _client?.disconnect();
    _client = null;
    await _stopVpn();
    await _stopServers();
    if (!mounted) return;
    setState(() {
      _state = TunnelConnectionState.disconnected;
      _stateError = null;
      _activeStreams = 0;
    });
  }

  Future<void> _stopServers() async {
    final socks = _socks5;
    _socks5 = null;
    if (socks != null) await socks.close();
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
    if (_vpnRunning) {
      await _stopVpn();
      return;
    }
    if (!vpnSupported) {
      _snack('虚拟网卡仅 Android 支持');
      return;
    }
    if (_state != TunnelConnectionState.ready) {
      _snack('请先连接网关');
      return;
    }
    if (_socks5 == null) {
      _snack('请先启用 SOCKS5 监听');
      return;
    }
    final config = _readForm();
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
    if (!await _vpn.prepare()) {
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
      _snack('虚拟网卡启动失败: ${err.message ?? err.code}');
      return;
    }
    await Future<void>.delayed(const Duration(milliseconds: 500));
    VpnStatus status;
    try {
      status = await _vpn.status();
    } catch (_) {
      status = const VpnStatus(running: false);
    }
    if (!mounted) return;
    setState(() => _vpnRunning = status.running);
    if (!status.running) {
      _snack('虚拟网卡启动失败（检查系统授权与 SOCKS5 端口）');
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
  }

  void _removeForward(int index) {
    setState(() {
      final next = _forwards.toList()..removeAt(index);
      _forwards = next;
    });
  }

  void _openLoginPage() {
    Navigator.of(context).push(
      MaterialPageRoute<void>(builder: (_) => const LoginWebViewPage()),
    );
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
    if (value < 1024) return '$value B';
    if (value < 1024 * 1024) return '${(value / 1024).toStringAsFixed(1)} KiB';
    return '${(value / (1024 * 1024)).toStringAsFixed(2)} MiB';
  }

  String _formatBig(BigInt? value) =>
      value == null ? '-' : _formatBytes(value.toInt());

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(
        title: const Text('FN Tunnel'),
        actions: [
          IconButton(
            tooltip: '保存配置',
            onPressed: _saveConfig,
            icon: const Icon(Icons.save_outlined),
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(12),
        children: [
          _statusCard(theme),
          const SizedBox(height: 12),
          _gatewayCard(),
          const SizedBox(height: 12),
          _socks5Card(),
          const SizedBox(height: 12),
          _vpnCard(theme),
          const SizedBox(height: 12),
          _forwardsCard(),
          const SizedBox(height: 12),
          _loginCard(theme),
          const SizedBox(height: 24),
        ],
      ),
    );
  }

  Widget _statusCard(ThemeData theme) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(Icons.circle, size: 14, color: _stateColor),
                const SizedBox(width: 8),
                Text(_state.label, style: theme.textTheme.titleMedium),
                const Spacer(),
                FilledButton.icon(
                  onPressed: _toggleConnection,
                  icon: Icon(_isActive ? Icons.stop : Icons.play_arrow),
                  label: Text(_isActive ? '断开' : '连接'),
                ),
              ],
            ),
            if (_stateError != null) ...[
              const SizedBox(height: 8),
              Text(
                _stateError!,
                style: TextStyle(color: theme.colorScheme.error),
              ),
            ],
            const SizedBox(height: 12),
            Wrap(
              spacing: 16,
              runSpacing: 8,
              children: [
                _stat('上行', _formatBytes(_txBytes)),
                _stat('下行', _formatBytes(_rxBytes)),
                _stat('活动流', '$_activeStreams'),
                _stat('网关上行', _formatBig(_gatewayTx)),
                _stat('网关下行', _formatBig(_gatewayRx)),
                _stat('网关活动流', _gatewayActive?.toString() ?? '-'),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _stat(String label, String value) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: const TextStyle(fontSize: 11, color: Colors.grey)),
        Text(value, style: const TextStyle(fontWeight: FontWeight.w600)),
      ],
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

  Widget _gatewayCard() {
    return _sectionCard(
      title: '网关连接',
      children: [
        TextField(
          controller: _entryUrl,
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
          decoration: const InputDecoration(
            labelText: '路径',
            hintText: '/wisp/',
            border: OutlineInputBorder(),
          ),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _token,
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
        const SizedBox(height: 12),
        TextField(
          controller: _heartbeat,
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
          onChanged: (value) => setState(() => _insecure = value),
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
          onChanged: (value) => setState(() => _socks5Enabled = value),
        ),
        Row(
          children: [
            Expanded(
              flex: 2,
              child: TextField(
                controller: _socks5Host,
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
          onChanged: (value) => setState(() => _socks5AllowLan = value),
        ),
      ],
    );
  }

  Widget _vpnCard(ThemeData theme) {
    return _sectionCard(
      title: '虚拟网卡（TUN）',
      trailing: Switch(
        value: _vpnRunning,
        onChanged: vpnSupported ? (_) => unawaited(_toggleVpn()) : null,
      ),
      children: [
        TextField(
          controller: _vpnRoutes,
          decoration: const InputDecoration(
            labelText: '分流路由（CIDR，逗号分隔）',
            hintText: '192.168.1.0/24, fd00::/8',
            border: OutlineInputBorder(),
          ),
        ),
        const SizedBox(height: 8),
        Text(
          vpnSupported
              ? '仅白名单网段进入虚拟网卡；需先连接网关并启用 SOCKS5。'
                  '首次启动会弹出系统 VPN 授权。当前仅转发 TCP，UDP（含 DNS）不生效。'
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

  Widget _loginCard(ThemeData theme) {
    return _sectionCard(
      title: 'FN Connect 登录',
      children: [
        Text(
          '这是占位的登录流程：打开飞牛登录页完成网页登录，登录成功后仍需手动把设备令牌填入上面的「设备令牌」。'
          '真实的 FN Connect 授权接口尚未确定，后续会替换为自动获取令牌。',
          style: theme.textTheme.bodySmall,
        ),
        const SizedBox(height: 12),
        OutlinedButton.icon(
          onPressed: _openLoginPage,
          icon: const Icon(Icons.login),
          label: const Text('打开登录页面'),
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

/// Placeholder FN Connect login. The real authorization flow is still to be
/// defined; for now the user logs in on the FN Connect page and copies the
/// device token into the configuration form.
class LoginWebViewPage extends StatefulWidget {
  const LoginWebViewPage({super.key});

  @override
  State<LoginWebViewPage> createState() => _LoginWebViewPageState();
}

class _LoginWebViewPageState extends State<LoginWebViewPage> {
  late final WebViewController _controller;

  @override
  void initState() {
    super.initState();
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..loadRequest(Uri.parse('https://5ddd.com/example-fn-id'));
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('FN Connect 登录（占位）')),
      body: Column(
        children: [
          Container(
            width: double.infinity,
            color: Theme.of(context).colorScheme.secondaryContainer,
            padding: const EdgeInsets.all(12),
            child: const Text(
              '占位流程：在此完成飞牛登录后，把设备令牌复制到配置页。'
              '真实 FN Connect 授权接口待定，届时会自动回填令牌。',
            ),
          ),
          Expanded(child: WebViewWidget(controller: _controller)),
        ],
      ),
    );
  }
}
