// Flow-control / lifecycle behavior of TunnelClient's ClientStream, exercised
// against an in-process fake WebSocket gateway (no node required).

import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:fn_tunnel/protocol.dart';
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
  _FakeGateway(this._server);

  final HttpServer _server;
  final List<TunnelMessage> received = [];
  final Completer<WebSocket> _wsReady = Completer<WebSocket>();
  WebSocket? _ws;
  HttpHeaders? lastHeaders;

  static Future<_FakeGateway> start() async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final gateway = _FakeGateway(server);
    server.listen((request) async {
      gateway.lastHeaders = request.headers;
      final ws = await WebSocketTransformer.upgrade(request);
      gateway._ws = ws;
      if (!gateway._wsReady.isCompleted) gateway._wsReady.complete(ws);
      ws.listen((data) {
        if (data is! List<int>) return;
        final bytes = data is Uint8List ? data : Uint8List.fromList(data);
        gateway.received.add(decodeMessage(bytes));
      });
    });
    return gateway;
  }

  int get port => _server.port;

  Future<WebSocket> get ws => _wsReady.future;

  void send(Uint8List frame) => _ws!.add(frame);

  Future<void> close() async {
    await _ws?.close();
    await _server.close(force: true);
  }
}

TunnelClient _client(
  _FakeGateway gateway, {
  Duration? openTimeout,
  String token = '',
  String cookie = '',
}) =>
    TunnelClient(
      entryUrl: 'ws://127.0.0.1:${gateway.port}',
      token: token,
      cookie: cookie,
      heartbeat: Duration.zero,
      openTimeout: openTimeout ?? const Duration(seconds: 30),
    );

void main() {
  test('handshake carries bearer token and login cookie', () async {
    final gateway = await _FakeGateway.start();
    final client = _client(
      gateway,
      token: 'device-token-1',
      cookie: 'entry-token=abc; os-access-code=def',
    );
    try {
      await client.connect();
      expect(gateway.lastHeaders?.value('authorization'), 'Bearer device-token-1');
      expect(
        gateway.lastHeaders?.value('cookie'),
        'entry-token=abc; os-access-code=def',
      );
    } finally {
      client.disconnect();
      await gateway.close();
    }
  });

  test('403 handshake enters authRequired and does not retry', () async {
    var hits = 0;
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      hits++;
      request.response.statusCode = HttpStatus.forbidden;
      request.response.write('unauthorized\n');
      await request.response.close();
    });
    final client = TunnelClient(
      entryUrl: 'ws://127.0.0.1:${server.port}',
      token: 'stale-token',
      heartbeat: Duration.zero,
    );
    try {
      await expectLater(
        client.connect(),
        throwsA(isA<WebSocketException>().having(
          (e) => e.httpStatusCode,
          'httpStatusCode',
          HttpStatus.forbidden,
        )),
      );
      expect(client.state, TunnelConnectionState.authRequired);
      expect(client.stateError, contains('403'));
      await Future<void>.delayed(const Duration(milliseconds: 2200));
      expect(client.state, TunnelConnectionState.authRequired);
      expect(hits, 1);
    } finally {
      client.disconnect();
      await server.close(force: true);
    }
  });

  test('open timeout sends CLOSE(streamId=requestId) and fails openedFuture',
      () async {
    final gateway = await _FakeGateway.start();
    final client = _client(gateway,
        openTimeout: const Duration(milliseconds: 250));
    try {
      await client.connect();
      final stream = client.openStream(host: '127.0.0.1', port: 12345);
      await expectLater(
        stream.openedFuture,
        throwsA(isA<StreamOpenException>().having(
          (e) => e.reason,
          'reason',
          'OPEN_TIMEOUT',
        )),
      );
      await _waitUntil(() =>
          gateway.received.whereType<CloseMessage>().isNotEmpty);
      final open =
          gateway.received.whereType<OpenMessage>().single;
      final close =
          gateway.received.whereType<CloseMessage>().single;
      expect(close.streamId, open.requestId);
      expect(close.reason, 'open_timeout');
      expect(client.streams.containsKey(open.requestId), isFalse);
    } finally {
      client.disconnect();
      await gateway.close();
    }
  });

  test('FIN is sent only after queued DATA drains under credit', () async {
    final gateway = await _FakeGateway.start();
    final client = _client(gateway);
    try {
      await client.connect();
      final stream = client.openStream(host: '127.0.0.1', port: 80);
      await _waitUntil(() => gateway.received.whereType<OpenMessage>().isNotEmpty);
      final open = gateway.received.whereType<OpenMessage>().single;
      gateway.send(encodeOpenResult(
        requestId: open.requestId,
        ok: 1,
      ));
      gateway.send(encodeCredit(streamId: open.requestId, bytes: 4));
      await stream.openedFuture;

      stream.write(Uint8List.fromList([1, 2, 3, 4, 5, 6, 7, 8]));
      stream.end();
      await _waitUntil(() => gateway.received.whereType<DataMessage>().isNotEmpty);

      // Only the first 4 bytes fit the window; FIN must wait behind the rest.
      expect(gateway.received.whereType<DataMessage>().single.bytes,
          [1, 2, 3, 4]);
      await Future<void>.delayed(const Duration(milliseconds: 100));
      expect(gateway.received.whereType<FinMessage>(), isEmpty);

      gateway.send(encodeCredit(streamId: open.requestId, bytes: 4));
      await _waitUntil(() =>
          gateway.received.whereType<FinMessage>().isNotEmpty);
      final data = gateway.received.whereType<DataMessage>().toList();
      expect(data.length, 2);
      expect(data[1].bytes, [5, 6, 7, 8]);
      final fin = gateway.received.whereType<FinMessage>().single;
      expect(fin.streamId, open.requestId);
      // FIN must come after the second DATA frame on the wire.
      final finIndex = gateway.received.indexOf(fin);
      final lastDataIndex = gateway.received.indexOf(data[1]);
      expect(lastDataIndex, lessThan(finIndex));
    } finally {
      client.disconnect();
      await gateway.close();
    }
  });

  test('inbound credit is returned by the consumer, not before', () async {
    final gateway = await _FakeGateway.start();
    final client = _client(gateway);
    try {
      await client.connect();
      final stream = client.openStream(host: '127.0.0.1', port: 80);
      await _waitUntil(() => gateway.received.whereType<OpenMessage>().isNotEmpty);
      final open = gateway.received.whereType<OpenMessage>().single;
      gateway.send(encodeOpenResult(requestId: open.requestId, ok: 1));
      gateway.send(encodeData(
        streamId: open.requestId,
        seq: 0,
        bytes: Uint8List.fromList([9, 8, 7, 6, 5]),
      ));
      await stream.openedFuture;
      await Future<void>.delayed(const Duration(milliseconds: 100));
      // Buffered in the controller, but nothing has consumed it yet.
      expect(gateway.received.whereType<CreditMessage>(), isEmpty);

      final delivered = Completer<Uint8List>();
      stream.data.listen((bytes) {
        stream.ackInbound(bytes.length);
        if (!delivered.isCompleted) delivered.complete(bytes);
      });
      expect(await delivered.future, [9, 8, 7, 6, 5]);
      await _waitUntil(() =>
          gateway.received.whereType<CreditMessage>().isNotEmpty);
      final credit = gateway.received.whereType<CreditMessage>().single;
      expect(credit.streamId, open.requestId);
      expect(credit.bytes, 5);
    } finally {
      client.disconnect();
      await gateway.close();
    }
  });

  test('local close sends CLOSE immediately and fails openedFuture', () async {
    final gateway = await _FakeGateway.start();
    final client = _client(gateway);
    try {
      await client.connect();
      final stream = client.openStream(host: '127.0.0.1', port: 80);
      await _waitUntil(() => gateway.received.whereType<OpenMessage>().isNotEmpty);
      final open = gateway.received.whereType<OpenMessage>().single;

      stream.close('socket_closed');
      await expectLater(
        stream.openedFuture,
        throwsA(isA<StreamClosedException>()),
      );
      await _waitUntil(() =>
          gateway.received.whereType<CloseMessage>().isNotEmpty);
      final close = gateway.received.whereType<CloseMessage>().single;
      expect(close.streamId, open.requestId);
      expect(close.reason, 'socket_closed');
    } finally {
      client.disconnect();
      await gateway.close();
    }
  });
}
