// WebSocket tunnel client: connection state machine, exponential backoff,
// heartbeat, stream multiplexing, per-stream sequence checks, credit flow
// control and FIN half-close. Mirrors windows/src/tunnelClient.js.

import 'dart:async';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/foundation.dart' show kDebugMode;

import 'protocol.dart';

const int maxChunkBytes = 64 * 1024;
const int maxQueuedBytesPerStream = 256 * 1024;
const List<int> backoffStepsMs = [1000, 2000, 4000, 8000, 16000, 30000];

enum TunnelConnectionState {
  disconnected('DISCONNECTED'),
  connecting('CONNECTING'),
  ready('READY'),
  backoff('BACKOFF'),
  authRequired('AUTH_REQUIRED'),
  error('ERROR');

  const TunnelConnectionState(this.label);

  final String label;
}

typedef TunnelStateListener = void Function(
    TunnelConnectionState state, String? error);
typedef TunnelLogFn = void Function(String level, String message);
typedef MetricsListener = void Function(MetricsMessage metrics);

class TunnelNotConnectedException implements Exception {
  const TunnelNotConnectedException();

  @override
  String toString() => 'tunnel not connected';
}

class StreamOpenException implements Exception {
  StreamOpenException(this.reason);

  final String reason;

  @override
  String toString() => 'stream open failed: $reason';
}

class StreamClosedException implements Exception {
  StreamClosedException(this.reason);

  final String reason;

  @override
  String toString() => 'stream closed: $reason';
}

class _PendingChunk {
  _PendingChunk(this.bytes);

  Uint8List bytes;
  int offset = 0;

  int get remaining => bytes.length - offset;
}

/// One logical tunnel stream (maps a local socket to a remote target).
class ClientStream {
  ClientStream({
    required this.client,
    required this.streamId,
    required this.host,
    required this.port,
  });

  final TunnelClient client;
  final int streamId;
  final String host;
  final int port;

  int seqOut = 0;
  int seqInExpected = 0;
  bool opened = false;
  bool closed = false;
  int creditOutstanding = 0;

  final Completer<void> _openCompleter = Completer<void>();
  final Completer<String> _doneCompleter = Completer<String>();
  late final StreamController<Uint8List> _dataController =
      StreamController<Uint8List>(
    onPause: () => _downstreamPaused = true,
    onResume: () {
      _downstreamPaused = false;
      _flushCredit();
    },
  );
  bool _downstreamPaused = false;
  int _pendingCredit = 0;
  final StreamController<void> _finController = StreamController<void>();
  final StreamController<int> _creditController =
      StreamController<int>.broadcast();

  final List<_PendingChunk> _sendQueue = [];
  int _queuedBytes = 0;
  Completer<void>? _drainCompleter;
  bool _finEmitted = false;

  /// Completes when the gateway confirms the stream, errors otherwise.
  Future<void> get openedFuture => _openCompleter.future;

  /// Completes with a reason when the stream is torn down.
  Future<String> get done => _doneCompleter.future;

  Stream<Uint8List> get data => _dataController.stream;
  Stream<void> get fin => _finController.stream;
  Stream<int> get credit => _creditController.stream;

  int get queuedBytes => _queuedBytes;

  bool get canAccept =>
      !closed && _queuedBytes < maxQueuedBytesPerStream;

  /// Completes when the send queue has drained below the cap.
  Future<void> get drained =>
      _drainCompleter?.future ?? Future<void>.value();

  void write(List<int> bytes) {
    if (closed || bytes.isEmpty) return;
    final chunk = bytes is Uint8List ? bytes : Uint8List.fromList(bytes);
    _sendQueue.add(_PendingChunk(chunk));
    _queuedBytes += chunk.length;
    _pump();
  }

  /// Half-close: tell the remote target we will send no more bytes.
  void end() {
    if (closed) return;
    client._sendBytes(encodeFin(streamId: streamId));
  }

  void close([String reason = 'local_close']) {
    if (closed) return;
    client._sendBytes(encodeClose(streamId: streamId, reason: reason));
    _teardown(reason);
  }

  void _pump() {
    while (!closed && _sendQueue.isNotEmpty && creditOutstanding > 0) {
      final chunk = _sendQueue.first;
      final n = math.min(
        math.min(chunk.remaining, creditOutstanding),
        maxChunkBytes,
      );
      if (n <= 0) break;
      final part = Uint8List.sublistView(chunk.bytes, chunk.offset, chunk.offset + n);
      client._sendBytes(
        encodeData(streamId: streamId, seq: seqOut, bytes: part),
      );
      client.txBytes += n;
      seqOut = (seqOut + 1) & 0xffffffff;
      creditOutstanding -= n;
      chunk.offset += n;
      _queuedBytes -= n;
      if (chunk.remaining == 0) _sendQueue.removeAt(0);
    }
    if (_queuedBytes < maxQueuedBytesPerStream && _drainCompleter != null) {
      _drainCompleter!.complete();
      _drainCompleter = null;
    }
  }

  // ---- frames delivered from the gateway ----
  void _onOpenResult(OpenResultMessage msg) {
    if (msg.isOk) {
      opened = true;
      if (!_openCompleter.isCompleted) _openCompleter.complete();
    } else {
      client._log('warn', 'stream.open_failed $streamId: ${msg.reason}');
      if (!_openCompleter.isCompleted) {
        _openCompleter.completeError(
          StreamOpenException(msg.reason.isEmpty ? 'OPEN_FAILED' : msg.reason),
        );
      }
      _teardown('open_failed');
    }
  }

  void _onData(int seq, Uint8List bytes) {
    if (closed) return;
    if (seq != seqInExpected) {
      client._log(
        'warn',
        'data.sequence_mismatch stream=$streamId expected=$seqInExpected received=$seq',
      );
      return;
    }
    seqInExpected = (seqInExpected + 1) & 0xffffffff;
    _dataController.add(bytes);
    // Return flow-control credit only once the consumer has taken the bytes.
    // While the downstream subscription is paused, credit is withheld, which
    // stops the gateway from sending more and bounds buffering per stream.
    _pendingCredit += bytes.length;
    _flushCredit();
  }

  void _flushCredit() {
    if (closed || _downstreamPaused || _pendingCredit == 0) return;
    final n = _pendingCredit;
    _pendingCredit = 0;
    client._sendBytes(encodeCredit(streamId: streamId, bytes: n));
  }

  void _onFin() {
    if (_finEmitted) return;
    _finEmitted = true;
    _finController.add(null);
    _finController.close();
  }

  void _onClose(String reason) {
    _teardown(reason.isEmpty ? 'remote_close' : reason);
  }

  void _onCredit(int bytes) {
    creditOutstanding += bytes;
    _creditController.add(bytes);
    _pump();
  }

  void _teardown(String reason) {
    if (closed) return;
    closed = true;
    client.streams.remove(streamId);
    if (!_openCompleter.isCompleted) {
      _openCompleter.completeError(StreamClosedException(reason));
    }
    if (!_doneCompleter.isCompleted) _doneCompleter.complete(reason);
    _dataController.close();
    if (!_finEmitted) {
      _finEmitted = true;
      _finController.close();
    }
    _creditController.close();
    _pendingCredit = 0;
    _sendQueue.clear();
    _queuedBytes = 0;
    if (_drainCompleter != null && !_drainCompleter!.isCompleted) {
      _drainCompleter!.complete();
    }
    _drainCompleter = null;
  }
}

class TunnelClient {
  TunnelClient({
    required String entryUrl,
    String path = '/wisp/',
    this.token = '',
    this.insecure = false,
    this.connectTimeout = const Duration(seconds: 10),
    this.heartbeat = const Duration(seconds: 30),
    this.onStateChanged,
    this.onMetrics,
    this.onLog,
  })  : entryUrl = entryUrl.trim().replaceFirst(RegExp(r'/+$'), ''),
        path = _normalizePath(path);

  final String entryUrl;
  final String path;
  final String token;
  final bool insecure;
  final Duration connectTimeout;
  final Duration heartbeat;
  TunnelStateListener? onStateChanged;
  MetricsListener? onMetrics;
  TunnelLogFn? onLog;

  WebSocket? _ws;
  TunnelConnectionState _state = TunnelConnectionState.disconnected;
  String? _stateError;
  final Map<int, ClientStream> streams = {};
  int _nextRequestId = 1;
  int _backoffIndex = 0;
  Timer? _reconnectTimer;
  int _generation = 0;
  bool _closedByUser = false;
  final math.Random _random = math.Random();

  int txBytes = 0;
  int rxBytes = 0;

  TunnelConnectionState get state => _state;
  String? get stateError => _stateError;
  bool get isReady => _state == TunnelConnectionState.ready && _ws != null;
  int get activeStreams => streams.length;

  String get url => '$entryUrl$path';

  Map<String, dynamic> get _headers =>
      token.isNotEmpty ? {'authorization': 'Bearer $token'} : const {};

  static String _normalizePath(String p) {
    var s = p.trim();
    if (s.isEmpty) s = '/wisp/';
    if (!s.startsWith('/')) s = '/$s';
    if (!s.endsWith('/')) s = '$s/';
    return s;
  }

  void _log(String level, String message) => onLog?.call(level, message);

  void _setState(TunnelConnectionState state, [String? error]) {
    if (_state == state && _stateError == error) return;
    _state = state;
    _stateError = error;
    onStateChanged?.call(state, error);
  }

  Future<void> connect() async {
    _closedByUser = false;
    _clearReconnect();
    _setState(TunnelConnectionState.connecting);
    final generation = ++_generation;
    try {
      final ws = await _openWebSocket();
      if (generation != _generation || _closedByUser) {
        unawaited(ws.close());
        return;
      }
      _attach(ws);
    } catch (err) {
      if (generation != _generation || _closedByUser) return;
      _setState(TunnelConnectionState.backoff, '$err');
      _scheduleReconnect();
      rethrow;
    }
  }

  Future<WebSocket> _openWebSocket() {
    // Accepting any certificate is a debugging aid only: it is never allowed
    // in a release build, and the switch is not persisted across sessions.
    final allowInsecure = insecure && kDebugMode;
    if (insecure && !kDebugMode) {
      _log('warn', 'insecure TLS override ignored outside debug builds');
    }
    final opening = allowInsecure
        ? () {
            final httpClient = HttpClient()
              ..connectionTimeout = connectTimeout
              ..badCertificateCallback =
                  (X509Certificate cert, String host, int port) => true;
            return WebSocket.connect(url, headers: _headers, customClient: httpClient);
          }()
        : WebSocket.connect(url, headers: _headers);
    return opening.timeout(connectTimeout);
  }

  void _attach(WebSocket ws) {
    _ws = ws;
    _backoffIndex = 0;
    if (heartbeat > Duration.zero) ws.pingInterval = heartbeat;
    _log('info', 'ws.open');
    // Announce READY like the Windows client; a gateway STATE frame can
    // override this.
    _sendBytes(encodeState(stateCode: TunnelStateCode.ready));
    _setState(TunnelConnectionState.ready);
    ws.listen(
      _onFrameData,
      onError: (Object err, StackTrace st) {
        _log('warn', 'ws.error: $err');
      },
      onDone: () => _onWsDone(ws),
    );
  }

  void _onFrameData(Object? data) {
    if (data is! List<int>) return; // text frames are ignored
    final bytes = data is Uint8List ? data : Uint8List.fromList(data);
    try {
      _onMessage(decodeMessage(bytes));
    } catch (err) {
      _log('warn', 'frame.decode_error: $err');
    }
  }

  void _onMessage(TunnelMessage msg) {
    switch (msg) {
      case GatewayStateMessage m:
        _onGatewayState(m);
      case OpenResultMessage m:
        streams[m.requestId]?._onOpenResult(m);
      case DataMessage m:
        rxBytes += m.bytes.length;
        streams[m.streamId]?._onData(m.seq, m.bytes);
      case FinMessage m:
        streams[m.streamId]?._onFin();
      case CloseMessage m:
        streams[m.streamId]?._onClose(m.reason);
      case CreditMessage m:
        streams[m.streamId]?._onCredit(m.bytes);
      case MetricsMessage m:
        onMetrics?.call(m);
      default:
        break;
    }
  }

  void _onGatewayState(GatewayStateMessage msg) {
    switch (msg.stateCode) {
      case TunnelStateCode.ready:
        _setState(TunnelConnectionState.ready);
      case TunnelStateCode.authRequired:
        _setState(TunnelConnectionState.authRequired, msg.err);
      case TunnelStateCode.authDenied:
        _setState(
          TunnelConnectionState.authRequired,
          msg.err.isEmpty ? 'denied' : msg.err,
        );
      case TunnelStateCode.backoff:
        _setState(TunnelConnectionState.backoff, msg.err);
      default:
        _setState(TunnelConnectionState.error, msg.err);
    }
  }

  void _onWsDone(WebSocket ws) {
    if (!identical(_ws, ws)) return;
    _ws = null;
    _failAllStreams('ws_closed');
    final code = ws.closeCode;
    final reason = ws.closeReason;
    if (code == 1008 || code == 4403) {
      _setState(
        TunnelConnectionState.authRequired,
        (reason == null || reason.isEmpty) ? 'auth required' : reason,
      );
      return; // do not auto-retry on auth failure
    }
    if (_closedByUser) {
      _setState(TunnelConnectionState.disconnected);
      return;
    }
    _setState(TunnelConnectionState.backoff, 'ws closed: $code');
    _scheduleReconnect();
  }

  void disconnect() {
    _closedByUser = true;
    _generation++;
    _clearReconnect();
    _failAllStreams('user_disconnect');
    final ws = _ws;
    _ws = null;
    if (ws != null) {
      try {
        unawaited(ws.close(1000, 'user disconnect'));
      } catch (_) {
        // already gone
      }
    }
    _setState(TunnelConnectionState.disconnected);
  }

  void _scheduleReconnect() {
    _clearReconnect();
    final base = backoffStepsMs[
        math.min(_backoffIndex, backoffStepsMs.length - 1)];
    _backoffIndex += 1;
    final jitter = _random.nextInt(math.min(1000, base));
    final delay = Duration(milliseconds: base + jitter);
    _log('info', 'ws.reconnect_scheduled ${delay.inMilliseconds}ms');
    _reconnectTimer = Timer(delay, () {
      _reconnectTimer = null;
      unawaited(connect().catchError((Object _) {}));
    });
  }

  void _clearReconnect() {
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
  }

  void _sendBytes(Uint8List frame) {
    final ws = _ws;
    if (ws == null) return;
    try {
      ws.add(frame);
    } catch (err) {
      _log('warn', 'ws.send_error: $err');
    }
  }

  void _failAllStreams(String reason) {
    final pending = streams.values.toList(growable: false);
    streams.clear();
    for (final stream in pending) {
      stream._teardown(reason);
    }
  }

  /// Open a stream to a remote target. Listen to [ClientStream.openedFuture],
  /// [ClientStream.data], [ClientStream.fin] and [ClientStream.done].
  ClientStream openStream({required String host, required int port}) {
    if (_ws == null) throw const TunnelNotConnectedException();
    var id = _nextRequestId;
    while (streams.containsKey(id) || id == 0) {
      id = (id + 1) & 0xffffffff;
    }
    _nextRequestId = (id + 1) & 0xffffffff;
    final stream = ClientStream(
      client: this,
      streamId: id,
      host: host,
      port: port,
    );
    streams[id] = stream;
    _sendBytes(
      encodeOpen(requestId: id, transport: Transport.tcp, port: port, host: host),
    );
    _log('info', 'stream.open $id -> $host:$port');
    return stream;
  }
}

/// Bridge a local TCP socket to a tunnel stream with half-close support.
void bridgeSocketToStream(
  Socket socket,
  ClientStream stream, {
  TunnelLogFn? onLog,
}) {
  var streamEnded = false;
  StreamSubscription<Uint8List>? socketSub;
  StreamSubscription<Uint8List>? dataSub;
  StreamSubscription<void>? finSub;

  void log(String level, String message) => onLog?.call(level, message);

  socketSub = socket.listen(
    (chunk) {
      stream.write(chunk);
      if (!stream.canAccept) {
        socketSub?.pause();
        stream.drained.then((_) {
          try {
            socketSub?.resume();
          } catch (_) {
            // socket already gone
          }
        });
      }
    },
    onDone: () {
      stream.end(); // half-close toward the remote target
    },
    onError: (Object err) {
      log('warn', 'socket.error: $err');
      stream.close('socket_error');
      socket.destroy();
    },
    cancelOnError: true,
  );

  dataSub = stream.data.listen(
    (bytes) {
      try {
        socket.add(bytes);
      } catch (_) {
        // peer gone
      }
    },
    onError: (Object err) {
      log('warn', 'stream.data_error: $err');
    },
  );

  finSub = stream.fin.listen((_) {
    streamEnded = true;
    try {
      unawaited(socket.close()); // half-close: stop sending, keep receiving
    } catch (_) {
      socket.destroy();
    }
  });

  unawaited(stream.done.then((reason) {
    log('debug', 'stream.bridge_closed: $reason');
    socket.destroy();
    unawaited(dataSub?.cancel() ?? Future<void>.value());
    unawaited(finSub?.cancel() ?? Future<void>.value());
    unawaited(socketSub?.cancel() ?? Future<void>.value());
  }));

  unawaited(socket.done.catchError((Object _) {}).whenComplete(() {
    if (!streamEnded) stream.close('socket_closed');
  }));
}
