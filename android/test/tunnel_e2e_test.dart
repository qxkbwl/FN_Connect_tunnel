// End-to-end test over the real Linux gateway, when node is available:
// SOCKS5 client -> Android tunnel client -> WebSocket gateway -> TCP echo.
//
// Pure Dart (no device needed). Skipped when node is not on PATH.

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:fn_tunnel/socks5.dart';
import 'package:fn_tunnel/tunnel_client.dart';

String? _nodeVersion() {
  try {
    final result = Process.runSync('node', ['--version']);
    if (result.exitCode == 0) return '${result.stdout}'.trim();
  } catch (_) {
    // node not installed
  }
  return null;
}

Future<int> _freePort() async {
  final socket = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
  final port = socket.port;
  await socket.close();
  return port;
}

Future<void> _waitFor(
  FutureOr<bool> Function() check, {
  Duration timeout = const Duration(seconds: 15),
}) async {
  final deadline = DateTime.now().add(timeout);
  while (DateTime.now().isBefore(deadline)) {
    if (await check()) return;
    await Future<void>.delayed(const Duration(milliseconds: 100));
  }
  throw TimeoutException('condition not met within $timeout');
}

String _gatewayScript() {
  final separator = Platform.pathSeparator;
  return '${Directory.current.parent.path}${separator}linux'
      '${separator}src${separator}server.js';
}

/// Directory that holds the gateway's `ws` dependency, or null.
///
/// The gateway is run straight from `linux/`, so its `node_modules` must be
/// installed (`npm install` in `linux/`). A worktree usually has none; set
/// FN_TUNNEL_NODE_MODULES to point at an existing install in that case.
String? _gatewayNodeModules() {
  final separator = Platform.pathSeparator;
  final candidates = <String>[
    if (Platform.environment['FN_TUNNEL_NODE_MODULES'] case final value?
        when value.isNotEmpty)
      value,
    '${Directory.current.parent.path}${separator}linux${separator}node_modules',
  ];
  for (final candidate in candidates) {
    if (Directory('$candidate${separator}ws').existsSync()) return candidate;
  }
  return null;
}

class _SocketReader {
  _SocketReader(Socket socket) {
    _sub = socket.listen(
      (chunk) {
        _buffer.addAll(chunk);
        _wake();
      },
      onDone: () {
        _done = true;
        _wake();
      },
      onError: (Object _) {
        _done = true;
        _wake();
      },
    );
  }

  final List<int> _buffer = [];
  bool _done = false;
  Completer<void>? _waiter;
  late final StreamSubscription<Uint8List> _sub;

  void _wake() {
    final waiter = _waiter;
    _waiter = null;
    if (waiter != null && !waiter.isCompleted) waiter.complete();
  }

  Future<List<int>> read(int count) async {
    while (_buffer.length < count && !_done) {
      _waiter ??= Completer<void>();
      await _waiter!.future;
    }
    if (_buffer.length < count) {
      throw StateError('socket closed before $count bytes arrived');
    }
    final out = _buffer.sublist(0, count);
    _buffer.removeRange(0, count);
    return out;
  }

  Future<void> cancel() => _sub.cancel();
}

void main() {
  final node = _nodeVersion();
  final nodeModules = _gatewayNodeModules();
  final skipReason = node == null
      ? 'node not found on PATH'
      : nodeModules == null
          ? 'gateway node_modules not installed (run npm install in linux/)'
          : false;

  test(
    'SOCKS5 -> WebSocket gateway -> TCP echo',
    () async {
      final tempDir = await Directory.systemTemp.createTemp('fn_tunnel_e2e_');
      Process? gateway;
      ServerSocket? echoServer;
      Socks5Server? socks;
      TunnelClient? client;
      Socket? socksSocket;
      _SocketReader? reader;
      final httpClient = HttpClient();
      final log = StringBuffer();

      try {
        // Local TCP echo target.
        echoServer = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
        final echoPort = echoServer.port;
        echoServer.listen((socket) {
          socket.listen(
            socket.add,
            onDone: socket.destroy,
            onError: (Object _) => socket.destroy(),
          );
        });

        // Gateway with a temporary config.
        // 1.0.4 uses two listeners: a loopback management port and the
        // externally selected tunnel port. Both must be free before launch.
        var managementPort = await _freePort();
        var externalPort = await _freePort();
        while (externalPort == managementPort) {
          externalPort = await _freePort();
        }
        const token = 'device-token-e2e';
        final configFile = File('${tempDir.path}/config.json');
        await configFile.writeAsString(jsonEncode({
          'listen': '127.0.0.1:$managementPort',
          'gateway': {'port': externalPort},
          'path': '/wisp/',
          'authorization': {
            'required': true,
            'devices': [
              {'device_id': 'e2e-android', 'token': token},
            ],
          },
          'policy': {
            'allowed_targets': [
              {
                'ip': '127.0.0.1',
                'tcp_ports': [echoPort],
              },
            ],
            'allow_unsafe_targets': true,
            'limits': {
              'metrics_interval_sec': 0,
              'heartbeat_interval_sec': 0,
            },
          },
          'logging': {'level': 'info'},
        }));

        gateway = await Process.start(
          'node',
          [_gatewayScript(), '--config', configFile.path],
          environment: {
            ...Platform.environment,
            'NODE_PATH': ?nodeModules,
          },
        );
        gateway.stdout.transform(utf8.decoder).listen(log.write);
        gateway.stderr.transform(utf8.decoder).listen(log.write);

        await _waitFor(() async {
          try {
            final request = await httpClient
                .getUrl(Uri.parse('http://127.0.0.1:$managementPort/healthz'));
            final response = await request.close();
            await response.drain<void>();
            return response.statusCode == 200;
          } catch (_) {
            return false;
          }
        }).catchError((Object err) {
          throw StateError('gateway did not start: $err\n$log');
        });

        // Tunnel client.
        final tunnel = TunnelClient(
          entryUrl: 'ws://127.0.0.1:$externalPort',
          path: '/wisp/',
          token: token,
        );
        client = tunnel;
        await tunnel.connect();
        expect(tunnel.state, TunnelConnectionState.ready);

        // Local SOCKS5 server on an ephemeral port.
        final socksServer = await Socks5Server.start(
          client: tunnel,
          host: '127.0.0.1',
          port: 0,
        );
        socks = socksServer;

        // Speak SOCKS5 by hand.
        final socket = await Socket.connect(
          InternetAddress.loopbackIPv4,
          socksServer.port,
        );
        socksSocket = socket;
        final socketReader = _SocketReader(socket);
        reader = socketReader;

        socket.add([0x05, 0x01, 0x00]); // no-auth
        expect(await socketReader.read(2), [0x05, 0x00]);

        socket.add([
          0x05, 0x01, 0x00, 0x01, // CONNECT, IPv4
          127, 0, 0, 1,
          (echoPort >> 8) & 0xff, echoPort & 0xff,
        ]);
        final reply = await socketReader.read(10);
        expect(reply[0], 0x05);
        expect(reply[1], Socks5Reply.succeeded, reason: 'SOCKS5 reply $reply');

        const payload = 'hello tunnel';
        socket.add(utf8.encode(payload));
        final echoed = await socketReader.read(utf8.encode(payload).length);
        expect(utf8.decode(echoed), payload);
      } finally {
        await reader?.cancel();
        socksSocket?.destroy();
        await socks?.close();
        client?.disconnect();
        await echoServer?.close();
        gateway?.kill();
        httpClient.close(force: true);
        await tempDir.delete(recursive: true);
      }
    },
    skip: skipReason,
  );
}
