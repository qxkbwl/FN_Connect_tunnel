// Resource release behavior for TunnelClient sockets and local servers:
// late WebSocket handshakes after a connect timeout, reconnects replacing the
// previous socket, and closing SOCKS5/forward servers while a stream is paused
// on backpressure must not leave sockets, subscriptions or streams behind.

import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:fn_tunnel/config.dart';
import 'package:fn_tunnel/port_forward.dart';
import 'package:fn_tunnel/protocol.dart';
import 'package:fn_tunnel/socks5.dart';
import 'package:fn_tunnel/tunnel_client.dart';

Future<void> _waitUntil(
  bool Function() condition, {
  Duration timeout = const Duration(seconds: 5),
}) async {
  final deadline = DateTime.now().add(timeout);
  while (!condition()) {
    if (DateTime.now().isAfter(deadline)) {
      throw TimeoutException('condition not met within $timeout');
    }
    await Future<void>.delayed(const Duration(milliseconds: 10));
  }
}

class _FakeGateway {
  _FakeGateway(this._server, {this.autoOpenResult = true});

  final HttpServer _server;
  final bool autoOpenResult;
  final List<WebSocket> sockets = [];
  final List<Completer<void>> closed = [];
  final List<StreamSubscription<dynamic>> _subs = [];

  static Future<_FakeGateway> start({bool autoOpenResult = true}) async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final gateway = _FakeGateway(server, autoOpenResult: autoOpenResult);
    server.listen((request) async {
      try {
        final ws = await WebSocketTransformer.upgrade(request);
        gateway.sockets.add(ws);
        final done = Completer<void>();
        gateway.closed.add(done);
        final sub = ws.listen(
          (data) {
            if (data is! List<int>) return;
            final bytes = data is Uint8List ? data : Uint8List.fromList(data);
            final msg = decodeMessage(bytes);
            if (gateway.autoOpenResult && msg is OpenMessage) {
              ws.add(encodeOpenResult(requestId: msg.requestId, ok: 1));
            }
          },
          onError: (Object _) {},
          onDone: () {
            if (!done.isCompleted) done.complete();
          },
        );
        gateway._subs.add(sub);
      } catch (_) {
        // The client may have gone away before the upgrade completed.
      }
    });
    return gateway;
  }

  int get port => _server.port;

  Future<void> close() async {
    for (final ws in sockets) {
      try {
        await ws.close();
      } catch (_) {}
    }
    for (final sub in _subs) {
      await sub.cancel();
    }
    await _server.close(force: true);
  }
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

TunnelClient _client(_FakeGateway gateway) => TunnelClient(
      entryUrl: 'ws://127.0.0.1:${gateway.port}',
      heartbeat: Duration.zero,
      openTimeout: const Duration(seconds: 5),
    );

void main() {
  test('connect timeout closes the late WebSocket instead of leaking it',
      () async {
    final lateClosed = Completer<void>();
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      await Future<void>.delayed(const Duration(milliseconds: 400));
      try {
        final ws = await WebSocketTransformer.upgrade(request);
        ws.listen(
          (_) {},
          onError: (Object _) {},
          onDone: () {
            if (!lateClosed.isCompleted) lateClosed.complete();
          },
        );
      } catch (_) {
        if (!lateClosed.isCompleted) lateClosed.complete();
      }
    });
    final client = TunnelClient(
      entryUrl: 'ws://127.0.0.1:${server.port}',
      heartbeat: Duration.zero,
      connectTimeout: const Duration(milliseconds: 100),
    );
    try {
      await expectLater(client.connect(), throwsA(isA<TimeoutException>()));
      client.disconnect();
      await lateClosed.future.timeout(const Duration(seconds: 3));
    } finally {
      client.disconnect();
      await server.close(force: true);
    }
  });

  test('reconnect replaces the old socket and fails its streams', () async {
    final gateway = await _FakeGateway.start();
    final client = _client(gateway);
    try {
      await client.connect();
      await _waitUntil(() => gateway.sockets.length == 1);
      final stream = client.openStream(host: '10.0.0.1', port: 80);
      await stream.openedFuture;
      await client.connect();
      await _waitUntil(() => gateway.sockets.length == 2);
      expect(
        await stream.done.timeout(const Duration(seconds: 2)),
        'reconnect',
      );
      expect(client.streams, isEmpty);
      expect(client.activeStreams, 0);
      await gateway.closed[0].future.timeout(const Duration(seconds: 2));
      expect(client.state, TunnelConnectionState.ready);
    } finally {
      client.disconnect();
      await gateway.close();
    }
  });

  test('Socks5Server.close releases a stream blocked by backpressure',
      () async {
    final gateway = await _FakeGateway.start();
    final client = _client(gateway);
    Socks5Server? socks;
    Socket? socket;
    _SocketReader? reader;
    try {
      await client.connect();
      socks = await Socks5Server.start(
        client: client,
        host: '127.0.0.1',
        port: 0,
      );
      socket = await Socket.connect(InternetAddress.loopbackIPv4, socks.port);
      reader = _SocketReader(socket);

      socket.add([0x05, 0x01, 0x00]);
      expect(await reader.read(2), [0x05, 0x00]);
      socket.add([
        0x05, 0x01, 0x00, 0x01, // CONNECT, IPv4
        10, 0, 0, 1,
        0x00, 0x50,
      ]);
      final reply = await reader.read(10);
      expect(reply[1], Socks5Reply.succeeded);

      // The fake gateway never grants credit, so after filling the per-stream
      // queue the handler suspends on stream.drained.
      for (var i = 0; i < 4; i++) {
        socket.add(Uint8List(64 * 1024));
      }
      await _waitUntil(() =>
          client.streams.isNotEmpty &&
          client.streams.values.first.queuedBytes >= maxQueuedBytesPerStream);
      expect(client.activeStreams, 1);

      await socks.close();
      expect(client.streams, isEmpty);
      expect(client.activeStreams, 0);
    } finally {
      await reader?.cancel();
      socket?.destroy();
      await socks?.close();
      client.disconnect();
      await gateway.close();
    }
  });

  test('PortForwardServer.close releases a bridge blocked by backpressure',
      () async {
    final gateway = await _FakeGateway.start();
    final client = _client(gateway);
    PortForwardServer? forward;
    Socket? socket;
    try {
      await client.connect();
      forward = await PortForwardServer.start(
        config: const PortForwardConfig(
          listen: HostPort(host: '127.0.0.1', port: 0),
          target: HostPort(host: '10.0.0.1', port: 80),
        ),
        client: client,
      );
      socket = await Socket.connect(
        InternetAddress.loopbackIPv4,
        forward.port,
      );
      await _waitUntil(
          () => client.streams.isNotEmpty && client.streams.values.first.opened);

      for (var i = 0; i < 4; i++) {
        socket.add(Uint8List(64 * 1024));
      }
      await _waitUntil(() =>
          client.streams.isNotEmpty &&
          client.streams.values.first.queuedBytes >= maxQueuedBytesPerStream);
      expect(client.activeStreams, 1);

      await forward.close();
      expect(client.streams, isEmpty);
      expect(client.activeStreams, 0);
    } finally {
      socket?.destroy();
      await forward?.close();
      client.disconnect();
      await gateway.close();
    }
  });
}
