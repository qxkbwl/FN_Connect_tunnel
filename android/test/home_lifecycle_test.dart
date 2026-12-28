// HomePage teardown behavior: pending debounced saves must still reach
// SharedPreferences without touching disposed controllers, and disposing the
// page while the VPN flow is awaiting platform calls must not start the VPN
// afterwards or leave a started VPN running.

import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:fn_tunnel/config.dart';
import 'package:fn_tunnel/main.dart';

Future<void> _driveUntil(
  WidgetTester tester,
  bool Function() condition, {
  Duration timeout = const Duration(seconds: 5),
}) async {
  final deadline = DateTime.now().add(timeout);
  while (!condition()) {
    if (DateTime.now().isAfter(deadline)) {
      throw TimeoutException('condition not met within $timeout');
    }
    await tester.pump(const Duration(milliseconds: 10));
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 10)),
    );
  }
}

Future<void> _openStatus(WidgetTester tester) async {
  await tester.tap(find.byKey(const Key('menuToggle')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const Key('nav-status')));
  await tester.pumpAndSettle();
}

Future<int> _freePort() async {
  final socket = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
  final port = socket.port;
  await socket.close();
  return port;
}

Future<bool> _portIsFree(int port) async {
  try {
    final socket = await ServerSocket.bind(InternetAddress.loopbackIPv4, port);
    await socket.close();
    return true;
  } on SocketException {
    return false;
  }
}

Future<void> _waitUntilPortFree(int port) async {
  final deadline = DateTime.now().add(const Duration(seconds: 5));
  while (!await _portIsFree(port)) {
    if (DateTime.now().isAfter(deadline)) {
      throw TimeoutException('port $port was not released in time');
    }
    await Future<void>.delayed(const Duration(milliseconds: 10));
  }
}

class _FakeGateway {
  _FakeGateway(this._server);

  final HttpServer _server;
  final List<WebSocket> sockets = [];
  final List<Completer<void>> closed = [];
  final List<StreamSubscription<dynamic>> _subs = [];

  static Future<_FakeGateway> start() async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final gateway = _FakeGateway(server);
    server.listen((request) async {
      try {
        final ws = await WebSocketTransformer.upgrade(request);
        gateway.sockets.add(ws);
        final done = Completer<void>();
        gateway.closed.add(done);
        gateway._subs.add(ws.listen(
          (_) {},
          onError: (Object _) {},
          onDone: () {
            if (!done.isCompleted) done.complete();
          },
        ));
      } catch (_) {
        // Client went away before the upgrade completed.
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

void _mockNetwork() {
  const network = MethodChannel('fn_tunnel/network');
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(network, (call) async {
    if (call.method == 'localNetwork') {
      return <String, Object>{'addresses': <String>[]};
    }
    return null;
  });
  addTearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(network, null);
  });
}

void _mockVpn({
  required Future<Object?> Function() prepare,
  required Future<Object?> Function() start,
  required Future<Object?> Function() status,
  required Future<Object?> Function() stop,
  required List<String> calls,
}) {
  const vpn = MethodChannel('fn_tunnel/vpn');
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(vpn, (call) async {
    calls.add(call.method);
    switch (call.method) {
      case 'prepare':
        return prepare();
      case 'start':
        return start();
      case 'status':
        return status();
      case 'stop':
        return stop();
    }
    return null;
  });
  addTearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(vpn, null);
  });
}

void main() {
  testWidgets('pending debounced save persists on dispose without controller use',
      (tester) async {
    SharedPreferences.setMockInitialValues({});
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('menuToggle')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('nav-overview')));
    await tester.pumpAndSettle();

    final entryField = find.byWidgetPredicate(
      (widget) =>
          widget is TextField &&
          widget.controller?.text == 'ws://192.168.1.10:18081',
    );
    expect(entryField, findsOneWidget);
    await tester.enterText(entryField, 'wss://disposed-save.example.com');
    await tester.pump(const Duration(milliseconds: 100));

    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(milliseconds: 600));
    await tester.runAsync(() => Future<void>.delayed(Duration.zero));

    expect(tester.takeException(), isNull);
    final prefs = await SharedPreferences.getInstance();
    final saved = prefs.getString(AppConfig.prefsKey);
    expect(saved, isNotNull);
    expect(saved, contains('disposed-save.example.com'));
  });

  testWidgets('dispose while VPN consent is pending does not start the VPN',
      (tester) async {
    final gateway = (await tester.runAsync(_FakeGateway.start))!;
    final socksPort = (await tester.runAsync(_freePort))!;
    final vpnCalls = <String>[];
    final prepareCompleter = Completer<bool>();
    var prepareInvoked = false;
    _mockNetwork();
    _mockVpn(
      prepare: () {
        prepareInvoked = true;
        return prepareCompleter.future;
      },
      start: () async => fail('VPN start must not run after dispose'),
      status: () async => {'running': false},
      stop: () async => null,
      calls: vpnCalls,
    );
    SharedPreferences.setMockInitialValues({
      AppConfig.prefsKey: '{"entryUrl":"ws://127.0.0.1:${gateway.port}/",'
          '"heartbeatSeconds":0,'
          '"socks5":{"enabled":true,"host":"127.0.0.1","port":$socksPort},'
          '"vpnRoutes":["10.0.0.0/24"]}',
    });
    try {
      await tester.pumpWidget(const FnTunnelApp());
      await tester.pumpAndSettle();
      await _openStatus(tester);

      await tester.ensureVisible(find.byKey(const Key('vpnToggle')));
      await tester.tap(find.byKey(const Key('vpnToggle')));
      await tester.pump();
      await _driveUntil(tester, () => prepareInvoked);

      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 6));
      await _driveUntil(
        tester,
        () => gateway.closed.isNotEmpty && gateway.closed.first.isCompleted,
      );
      await tester.runAsync(() => _waitUntilPortFree(socksPort));

      prepareCompleter.complete(true);
      for (var i = 0; i < 5; i++) {
        await tester.pump(const Duration(milliseconds: 10));
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 10)),
        );
      }

      expect(vpnCalls.where((call) => call == 'start'), isEmpty);
      await tester.runAsync(() => _waitUntilPortFree(socksPort));
      expect(tester.takeException(), isNull);
    } finally {
      await tester.runAsync(gateway.close);
    }
  });

  testWidgets('dispose while VPN start is pending stops the VPN afterwards',
      (tester) async {
    final gateway = (await tester.runAsync(_FakeGateway.start))!;
    final socksPort = (await tester.runAsync(_freePort))!;
    final vpnCalls = <String>[];
    final startCompleter = Completer<void>();
    var startInvoked = false;
    _mockNetwork();
    _mockVpn(
      prepare: () async => true,
      start: () {
        startInvoked = true;
        return startCompleter.future;
      },
      status: () async => {'running': true},
      stop: () async => null,
      calls: vpnCalls,
    );
    SharedPreferences.setMockInitialValues({
      AppConfig.prefsKey: '{"entryUrl":"ws://127.0.0.1:${gateway.port}/",'
          '"heartbeatSeconds":0,'
          '"socks5":{"enabled":true,"host":"127.0.0.1","port":$socksPort},'
          '"vpnRoutes":["10.0.0.0/24"]}',
    });
    try {
      await tester.pumpWidget(const FnTunnelApp());
      await tester.pumpAndSettle();
      await _openStatus(tester);

      await tester.ensureVisible(find.byKey(const Key('vpnToggle')));
      await tester.tap(find.byKey(const Key('vpnToggle')));
      await tester.pump();
      await _driveUntil(tester, () => startInvoked);

      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 6));
      startCompleter.complete();
      await _driveUntil(tester, () => vpnCalls.contains('stop'));

      expect(vpnCalls.where((call) => call == 'stop'), isNotEmpty);
      expect(vpnCalls.where((call) => call == 'status'), isEmpty);
      await tester.runAsync(() => _waitUntilPortFree(socksPort));
      expect(tester.takeException(), isNull);
    } finally {
      await tester.runAsync(gateway.close);
    }
  });
}
