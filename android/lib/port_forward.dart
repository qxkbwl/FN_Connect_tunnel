// Local TCP listener that maps every accepted connection to a remote target
// through the tunnel (e.g. 127.0.0.1:13389 -> 192.168.1.10:3389).
// Mirrors windows/src/portForward.js.

import 'dart:async';
import 'dart:io';

import 'config.dart';
import 'tunnel_client.dart';

class PortForwardServer {
  PortForwardServer._(this._server, this.config);

  final ServerSocket _server;
  final PortForwardConfig config;
  final Set<Socket> _connections = {};

  int get port => _server.port;
  InternetAddress get address => _server.address;

  static Future<PortForwardServer> start({
    required PortForwardConfig config,
    required TunnelClient client,
    TunnelLogFn? onLog,
  }) async {
    final server = await ServerSocket.bind(config.listen.host, config.listen.port);
    final forward = PortForwardServer._(server, config);
    server.listen((socket) {
      forward._connections.add(socket);
      unawaited(forward._handle(socket, client, onLog));
    });
    onLog?.call(
      'info',
      'forward.listening ${config.listen} -> ${config.target}',
    );
    return forward;
  }

  Future<void> _handle(
    Socket socket,
    TunnelClient client,
    TunnelLogFn? onLog,
  ) async {
    onLog?.call(
      'info',
      'forward.accept ${config.listen} -> ${config.target}',
    );
    ClientStream stream;
    try {
      stream = client.openStream(
        host: config.target.host,
        port: config.target.port,
      );
    } catch (err) {
      onLog?.call('warn', 'forward.open_failed: $err');
      socket.destroy();
      _connections.remove(socket);
      return;
    }
    try {
      await stream.openedFuture;
    } catch (err) {
      onLog?.call('warn', 'forward.open_error: $err');
      socket.destroy();
      _connections.remove(socket);
      return;
    }
    unawaited(stream.done.whenComplete(() {
      _connections.remove(socket);
    }));
    bridgeSocketToStream(socket, stream, onLog: onLog);
  }

  Future<void> close() async {
    await _server.close();
    for (final socket in _connections.toList()) {
      socket.destroy();
    }
    _connections.clear();
  }
}
