// Local SOCKS5 server (no-auth, CONNECT only). Mirrors windows/src/socks5.js.
// UDP ASSOCIATE is out of scope and answered with "command not supported".

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'config.dart' show isLoopbackHost;
import 'tunnel_client.dart';

/// SOCKS5 reply codes.
abstract final class Socks5Reply {
  static const int succeeded = 0x00;
  static const int generalFailure = 0x01;
  static const int notAllowed = 0x02;
  static const int networkUnreachable = 0x03;
  static const int hostUnreachable = 0x04;
  static const int connectionRefused = 0x05;
  static const int ttlExpired = 0x06;
  static const int commandNotSupported = 0x07;
  static const int addressTypeNotSupported = 0x08;
}

/// A parsed SOCKS5 request, or an error marker.
class Socks5Request {
  const Socks5Request({
    required this.cmd,
    required this.addressType,
    required this.host,
    required this.port,
    required this.consumed,
  }) : error = null;

  const Socks5Request.error(this.error)
      : cmd = 0,
        addressType = 0,
        host = '',
        port = 0,
        consumed = 0;

  final int cmd;
  final int addressType;
  final String host;
  final int port;

  /// Number of bytes consumed from the input buffer.
  final int consumed;
  final String? error;

  bool get hasError => error != null;
}

const int socks5CmdConnect = 0x01;
const int socks5CmdUdpAssociate = 0x03;
const int socks5AtypIpv4 = 0x01;
const int socks5AtypDomain = 0x03;
const int socks5AtypIpv6 = 0x04;

/// Parse the SOCKS5 CONNECT request target from a buffer.
/// Returns null when more bytes are required.
Socks5Request? parseRequest(Uint8List buf) {
  if (buf.length < 4) return null;
  final ver = buf[0];
  final cmd = buf[1];
  final atyp = buf[3];
  final bd = ByteData.sublistView(buf);
  if (ver != 5) return const Socks5Request.error('bad_version');
  switch (atyp) {
    case socks5AtypIpv4:
      if (buf.length < 4 + 4 + 2) return null;
      final host = '${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}';
      final port = bd.getUint16(8, Endian.big);
      return Socks5Request(
        cmd: cmd,
        addressType: atyp,
        host: host,
        port: port,
        consumed: 10,
      );
    case socks5AtypIpv6:
      if (buf.length < 4 + 16 + 2) return null;
      final parts = <String>[];
      for (var i = 0; i < 16; i += 2) {
        parts.add(bd.getUint16(4 + i, Endian.big).toRadixString(16));
      }
      final port = bd.getUint16(4 + 16, Endian.big);
      return Socks5Request(
        cmd: cmd,
        addressType: atyp,
        host: parts.join(':'),
        port: port,
        consumed: 4 + 16 + 2,
      );
    case socks5AtypDomain:
      if (buf.length < 5) return null;
      final len = buf[4];
      if (buf.length < 5 + len + 2) return null;
      final host = utf8.decode(buf.sublist(5, 5 + len), allowMalformed: true);
      final port = bd.getUint16(5 + len, Endian.big);
      return Socks5Request(
        cmd: cmd,
        addressType: atyp,
        host: host,
        port: port,
        consumed: 5 + len + 2,
      );
    default:
      return const Socks5Request.error('bad_atyp');
  }
}

/// Parse the SOCKS5 greeting. Returns null if more bytes are needed,
/// otherwise the number of methods and whether no-auth is offered.
class Socks5Greeting {
  const Socks5Greeting({required this.consumed, required this.offersNoAuth});

  final int consumed;
  final bool offersNoAuth;
}

Socks5Greeting? parseGreeting(Uint8List buf) {
  if (buf.length < 2) return null;
  final nMethods = buf[1];
  if (buf.length < 2 + nMethods) return null;
  var offersNoAuth = false;
  for (var i = 0; i < nMethods; i++) {
    if (buf[2 + i] == 0x00) offersNoAuth = true;
  }
  return Socks5Greeting(consumed: 2 + nMethods, offersNoAuth: offersNoAuth);
}

void _writeReply(
  Socket socket,
  int reply, {
  int addressType = socks5AtypIpv4,
  List<int> address = const [0, 0, 0, 0],
  int port = 0,
}) {
  final out = Uint8List(4 + address.length + 2);
  final bd = ByteData.sublistView(out);
  out[0] = 0x05;
  out[1] = reply;
  out[2] = 0x00;
  out[3] = addressType;
  out.setRange(4, 4 + address.length, address);
  bd.setUint16(4 + address.length, port, Endian.big);
  try {
    socket.add(out);
  } catch (_) {
    // socket gone
  }
}

class Socks5Server {
  Socks5Server._(this._server, this._client, this._onLog);

  final ServerSocket _server;
  final TunnelClient _client;
  final TunnelLogFn? _onLog;
  final Set<Socket> _connections = {};
  final Set<ClientStream> _streams = {};

  int get port => _server.port;
  InternetAddress get address => _server.address;

  static Future<Socks5Server> start({
    required TunnelClient client,
    String host = '127.0.0.1',
    int port = 1080,
    bool allowNonLoopback = false,
    TunnelLogFn? onLog,
  }) async {
    // A no-auth proxy must not be reachable from the LAN by accident.
    if (!isLoopbackHost(host) && !allowNonLoopback) {
      throw ArgumentError(
        'SOCKS5 监听地址 $host 不是回环地址；需显式允许局域网访问',
      );
    }
    final server = await ServerSocket.bind(host, port);
    final socks = Socks5Server._(server, client, onLog);
    server.listen(socks._handle);
    onLog?.call(
      'info',
      'socks5.listening $host:${server.port}'
      '${isLoopbackHost(host) ? '' : ' (LAN-exposed, no auth)'}',
    );
    return socks;
  }

  Future<void> close() async {
    await _server.close();
    // Close tunnel streams owned by accepted connections too: a handler may
    // be awaiting stream credit (backpressure) and would otherwise stay
    // suspended with the stream registered on the old client after close().
    for (final stream in _streams.toList()) {
      stream.close('server_closed');
    }
    _streams.clear();
    for (final socket in _connections.toList()) {
      socket.destroy();
    }
    _connections.clear();
  }

  Future<void> _handle(Socket socket) async {
    _connections.add(socket);
    final log = _onLog;
    var handedToBridge = false;
    ClientStream? activeStream;
    final iterator = StreamIterator<Uint8List>(socket);
    final pending = <int>[];

    Future<bool> fill() async {
      if (await iterator.moveNext()) {
        pending.addAll(iterator.current);
        return true;
      }
      return false;
    }

    try {
      // ---- greeting ----
      Socks5Greeting? parsedGreeting;
      while (parsedGreeting == null) {
        parsedGreeting = parseGreeting(Uint8List.fromList(pending));
        if (parsedGreeting == null && !await fill()) return;
      }
      final greeting = parsedGreeting;
      if (!greeting.offersNoAuth) {
        socket.add(const [0x05, 0xff]);
        await socket.flush();
        return;
      }
      socket.add(const [0x05, 0x00]);
      await socket.flush();
      pending.removeRange(0, greeting.consumed);

      // ---- request ----
      Socks5Request? parsedRequest;
      while (parsedRequest == null) {
        parsedRequest = parseRequest(Uint8List.fromList(pending));
        if (parsedRequest == null && !await fill()) return;
      }
      final request = parsedRequest;
      if (request.hasError) {
        _writeReply(socket, Socks5Reply.generalFailure);
        return;
      }
      pending.removeRange(0, request.consumed);
      if (request.cmd != socks5CmdConnect) {
        // Includes UDP ASSOCIATE (P2 / out of scope).
        _writeReply(socket, Socks5Reply.commandNotSupported);
        return;
      }

      log?.call('info', 'socks5.connect ${request.host}:${request.port}');
      ClientStream stream;
      try {
        stream = _client.openStream(host: request.host, port: request.port);
      } catch (err) {
        log?.call('warn', 'socks5.open_failed: $err');
        _writeReply(socket, Socks5Reply.generalFailure);
        return;
      }
      activeStream = stream;
      _streams.add(stream);
      unawaited(stream.done.whenComplete(() {
        _streams.remove(stream);
      }));

      try {
        await stream.openedFuture;
      } catch (_) {
        _writeReply(socket, Socks5Reply.hostUnreachable);
        return;
      }
      _writeReply(socket, Socks5Reply.succeeded);
      await socket.flush();

      // ---- bridging ----
      handedToBridge = true;
      var terminated = false;
      final dataSub = stream.data.listen(
        (bytes) {
          try {
            socket.add(bytes);
          } catch (_) {
            // Local peer is gone; release the gateway stream right away.
            if (!terminated) {
              terminated = true;
              stream.close('socket_closed');
              socket.destroy();
            }
            return;
          }
          stream.ackInbound(bytes.length);
        },
        onError: (Object err) {
          log?.call('warn', 'socks5.stream_data_error: $err');
        },
      );
      final finSub = stream.fin.listen((_) {
        // Remote response finished: half-close our write side so the local app
        // reads EOF and then closes; that ends the iterator below. Do not
        // close/destroy here — the app may still be draining buffered data.
        try {
          unawaited(socket.close());
        } catch (_) {
          if (!terminated) {
            terminated = true;
            stream.close('socket_closed');
            socket.destroy();
          }
        }
      });
      unawaited(stream.done.then((reason) {
        log?.call('debug', 'socks5.bridge_closed: $reason');
        terminated = true;
        socket.destroy();
        _connections.remove(socket);
        unawaited(dataSub.cancel());
        unawaited(finSub.cancel());
      }));

      // Any bytes the client pipelined right after the request.
      if (pending.isNotEmpty) {
        stream.write(Uint8List.fromList(pending));
        pending.clear();
      }
      while (await iterator.moveNext()) {
        stream.write(iterator.current);
        if (!stream.canAccept) {
          // The tunnel stream drains as credit arrives; pause reading.
          await stream.drained;
        }
      }
      // Local read side ended (app FIN'd/closed the socket). That is the real
      // terminal signal in Dart — socket.done only tracks our write sink and
      // completes as soon as we half-close on a remote FIN, which would cut off
      // an in-flight response. Sending CLOSE here releases the gateway stream
      // immediately (the slow recovery after cancelling a download); it is
      // idempotent, so a graceful remote-FIN finish is just a confirmation.
      if (!terminated) {
        terminated = true;
        stream.close('socket_closed');
      }
    } catch (err) {
      log?.call('warn', 'socks5.socket_error: $err');
      activeStream?.close('socket_error');
      socket.destroy();
    } finally {
      if (!handedToBridge) {
        _connections.remove(socket);
        await iterator.cancel();
        socket.destroy();
      }
    }
  }
}
