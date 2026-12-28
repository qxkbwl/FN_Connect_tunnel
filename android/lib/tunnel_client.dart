// WebSocket tunnel client: connection state machine, exponential backoff,
// heartbeat, stream multiplexing, per-stream sequence checks, credit flow
// control and FIN half-close. Mirrors windows/src/tunnelClient.js.

import 'dart:async';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/foundation.dart' show kDebugMode;

import 'error_text.dart';
import 'protocol.dart';

const int maxChunkBytes = 64 * 1024;
const int maxQueuedBytesPerStream = 256 * 1024;
const List<int> backoffStepsMs = [1000, 2000, 4000, 8000, 16000, 30000];

enum TunnelConnectionState {
  disconnected('未连接'),
  connecting('连接中'),
  ready('已连接'),
  backoff('重连中'),
  authRequired('需要授权'),
  error('连接异常');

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
  // Events are buffered by the controller until a bridge attaches. The
  // gateway's initial credit window covers that pre-listen gap; credit is
  // only returned when the consumer acks after accepting the bytes.
  final StreamController<Uint8List> _dataController =
      StreamController<Uint8List>();
  int _inboundCreditPending = 0;
  bool _inboundCreditScheduled = false;
  final StreamController<void> _finController = StreamController<void>();
  final StreamController<int> _creditController =
      StreamController<int>.broadcast();

  final List<_PendingChunk> _sendQueue = [];
  int _queuedBytes = 0;
  Completer<void>? _drainCompleter;
  bool _finEmitted = false;
  bool _endRequested = false;
  bool _outFinSent = false;
  Timer? _openTimer;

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
    // Arm the drain future only when the queue is actually full, so a bridge
    // pausing on !canAccept waits for gateway credit instead of resuming on an
    // already-completed future. _pump completes it when the queue drops.
    if (!canAccept && _drainCompleter == null) {
      _drainCompleter = Completer<void>();
    }
  }

  /// Half-close: FIN follows every queued DATA frame so the gateway never
  /// sees the end of the stream before bytes still waiting for credit.
  void end() {
    if (closed || _endRequested) return;
    _endRequested = true;
    _pump();
  }

  void close([String reason = 'local_close']) {
    if (closed) return;
    _teardown(reason, notifyGateway: true);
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
    if (!closed &&
        _endRequested &&
        !_outFinSent &&
        _sendQueue.isEmpty) {
      _outFinSent = true;
      client._sendBytes(encodeFin(streamId: streamId));
    }
  }

  /// Consumer-driven inbound credit. Bytes are returned to the gateway only
  /// after the local consumer has accepted them, throttling this stream alone
  /// without pausing the whole WebSocket. Batched into a microtask so a burst
  /// of DATA frames produces one CREDIT frame.
  void ackInbound(int bytes) {
    if (closed || bytes <= 0) return;
    _inboundCreditPending += bytes;
    if (_inboundCreditScheduled) return;
    _inboundCreditScheduled = true;
    scheduleMicrotask(() {
      _inboundCreditScheduled = false;
      if (closed) {
        _inboundCreditPending = 0;
        return;
      }
      final n = _inboundCreditPending;
      _inboundCreditPending = 0;
      if (n > 0) {
        client._sendBytes(encodeCredit(streamId: streamId, bytes: n));
      }
    });
  }

  void _startOpenTimer() {
    final timeout = client.openTimeout;
    if (timeout <= Duration.zero) return;
    _openTimer?.cancel();
    _openTimer = Timer(timeout, _onOpenTimeout);
  }

  void _clearOpenTimer() {
    _openTimer?.cancel();
    _openTimer = null;
  }

  void _onOpenTimeout() {
    _openTimer = null;
    if (opened || closed) return;
    client._log(
      'warn',
      'stream.open_timeout $streamId -> $host:$port',
    );
    if (!_openCompleter.isCompleted) {
      _openCompleter.completeError(
        StreamOpenException('OPEN_TIMEOUT'),
      );
    }
    // Tell the gateway to cancel a pending dial and free the stream slot.
    _teardown('open_timeout', notifyGateway: true);
  }

  // ---- frames delivered from the gateway ----
  void _onOpenResult(OpenResultMessage msg) {
    _clearOpenTimer();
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
      // The gateway still holds window for these bytes; return the credit even
      // though the frame is discarded so the stream's window does not leak.
      ackInbound(bytes.length);
      return;
    }
    seqInExpected = (seqInExpected + 1) & 0xffffffff;
    // The controller buffers until a consumer listens. Credit is returned by
    // the consumer via ackInbound after it accepts the bytes, so a slow local
    // socket withholds this stream's window without pausing the WebSocket.
    _dataController.add(bytes);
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

  void _teardown(String reason, {bool notifyGateway = false}) {
    if (closed) return;
    _clearOpenTimer();
    _inboundCreditPending = 0;
    closed = true;
    _sendQueue.clear();
    _queuedBytes = 0;
    client.streams.remove(streamId);
    if (notifyGateway) {
      client._sendBytes(encodeClose(streamId: streamId, reason: reason));
    }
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
    this.cookie = '',
    this.insecure = false,
    this.connectTimeout = const Duration(seconds: 10),
    this.heartbeat = const Duration(seconds: 30),
    this.openTimeout = const Duration(seconds: 30),
    this.onStateChanged,
    this.onMetrics,
    this.onLog,
  })  : entryUrl = entryUrl.trim().replaceFirst(RegExp(r'/+$'), ''),
        path = _normalizePath(path);

  final String entryUrl;
  final String path;
  final String token;
  final String cookie;
  final bool insecure;
  final Duration connectTimeout;
  final Duration heartbeat;
  final Duration openTimeout;
  TunnelStateListener? onStateChanged;
  MetricsListener? onMetrics;
  TunnelLogFn? onLog;

  WebSocket? _ws;
  StreamSubscription<dynamic>? _wsSub;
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

  Map<String, dynamic> get _headers {
    final headers = <String, dynamic>{};
    if (token.isNotEmpty) headers['authorization'] = 'Bearer $token';
    final c = cookie.trim();
    if (c.isNotEmpty &&
        c.length <= 16384 &&
        !RegExp(r'[\u0000-\u001f\u007f]').hasMatch(c)) {
      headers['cookie'] = c;
    }
    return headers;
  }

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
    // A fresh connect replaces any socket/streams still attached from an
    // earlier attempt; otherwise the old WebSocket subscription and its
    // streams would be orphaned when _ws is overwritten in _attach.
    _closeCurrentSocket('reconnect');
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
      _log('warn', 'ws.connect_error: $err');
      if (err is WebSocketException && err.httpStatusCode == 403) {
        _setState(TunnelConnectionState.authRequired, httpErrorText(403));
      } else {
        _setState(TunnelConnectionState.backoff, connectionErrorText(err));
        _scheduleReconnect();
      }
      rethrow;
    }
  }

  Future<WebSocket> _openWebSocket() async {
    // Accepting any certificate is a debugging aid only: it is never allowed
    // in a release build, and the switch is not persisted across sessions.
    final allowInsecure = insecure && kDebugMode;
    if (insecure && !kDebugMode) {
      _log('warn', 'insecure TLS override ignored outside debug builds');
    }
    final HttpClient? customClient = allowInsecure
        ? (HttpClient()
            ..connectionTimeout = connectTimeout
            ..badCertificateCallback =
                (X509Certificate cert, String host, int port) => true)
        : null;
    final opening = WebSocket.connect(
      url,
      headers: _headers,
      customClient: customClient,
    );
    try {
      return await opening.timeout(connectTimeout);
    } on TimeoutException {
      // Future.timeout does not cancel the in-flight handshake. Close the
      // late WebSocket if it still completes instead of leaking its socket,
      // and abort the custom client's pending connection when present.
      unawaited(opening.then<void>(
        (lateWs) {
          try {
            unawaited(lateWs.close(1000, 'connect_timeout'));
          } catch (_) {
            // already closed
          }
        },
        onError: (Object _) {},
      ));
      customClient?.close(force: true);
      rethrow;
    } catch (_) {
      customClient?.close(force: true);
      rethrow;
    } finally {
      // WebSocket.connect detaches the upgraded socket from the HttpClient,
      // so closing the client only releases its idle connection resources.
      customClient?.close();
    }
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
    _wsSub = ws.listen(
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
    _log('info', 'gateway.state ${msg.stateCode} ${msg.err}');
    switch (msg.stateCode) {
      case TunnelStateCode.ready:
        _setState(TunnelConnectionState.ready);
      case TunnelStateCode.authRequired:
        _setState(
          TunnelConnectionState.authRequired,
          gatewayStateErrorText(msg.err, authRequired: true),
        );
      case TunnelStateCode.authDenied:
        _setState(
          TunnelConnectionState.authRequired,
          gatewayStateErrorText(msg.err, authDenied: true),
        );
      case TunnelStateCode.backoff:
        _setState(
          TunnelConnectionState.backoff,
          gatewayStateErrorText(
            msg.err,
            fallback: '网关要求稍后重试，正在自动重连',
          ),
        );
      default:
        _setState(
          TunnelConnectionState.error,
          gatewayStateErrorText(msg.err),
        );
    }
  }

  void _onWsDone(WebSocket ws) {
    if (!identical(_ws, ws)) return;
    _ws = null;
    _wsSub = null;
    _failAllStreams('ws_closed');
    final code = ws.closeCode;
    final reason = ws.closeReason;
    _log('info', 'ws.close $code ${reason ?? ''}');
    if (code == 1008 || code == 4403) {
      _setState(
        TunnelConnectionState.authRequired,
        wsClosedErrorText(code, reason),
      );
      return; // do not auto-retry on auth failure
    }
    if (_closedByUser) {
      _setState(TunnelConnectionState.disconnected);
      return;
    }
    _setState(TunnelConnectionState.backoff, wsClosedErrorText(code, reason));
    _scheduleReconnect();
  }

  void disconnect() {
    _closedByUser = true;
    _generation++;
    _clearReconnect();
    _closeCurrentSocket('user_disconnect');
    _setState(TunnelConnectionState.disconnected);
  }

  /// Detach the active WebSocket, cancel its subscription so its listener no
  /// longer retains this client, fail open streams and close the socket.
  void _closeCurrentSocket(String streamReason) {
    final ws = _ws;
    _ws = null;
    final sub = _wsSub;
    _wsSub = null;
    _failAllStreams(streamReason);
    if (sub != null) {
      unawaited(sub.cancel());
    }
    if (ws != null) {
      try {
        unawaited(
          ws.close(1000, streamReason).then<void>(
                (_) {},
                onError: (Object _) {},
              ),
        );
      } catch (_) {
        // already gone
      }
    }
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
    stream._startOpenTimer();
    _log('info', 'stream.open $id -> $host:$port');
    return stream;
  }
}

/// Bridge a local TCP socket to a tunnel stream with half-close support and
/// per-direction backpressure. Inbound credit is returned only after the
/// local socket accepts the bytes, holding just this stream's window; the
/// whole WebSocket and other streams keep flowing.
void bridgeSocketToStream(
  Socket socket,
  ClientStream stream, {
  TunnelLogFn? onLog,
}) {
  StreamSubscription<Uint8List>? socketSub;
  StreamSubscription<Uint8List>? dataSub;
  StreamSubscription<void>? finSub;
  var terminated = false;

  void log(String level, String message) => onLog?.call(level, message);

  // Local terminal close: the app FIN'd/reset its socket or stopped reading.
  // In Dart socket.done only means the write sink closed (it completes as soon
  // as we half-close on a remote FIN), so the read side ending is the signal
  // that the local connection is truly gone. Release the gateway stream right
  // away instead of letting it push the rest until an idle/half-close timeout
  // (the "network stuck after cancelling a download" bug). close() is
  // idempotent, so the normal remote-FIN path is just a harmless confirmation.
  void terminateLocal(String reason) {
    if (terminated) return;
    terminated = true;
    stream.close(reason);
    try {
      socket.destroy();
    } catch (_) {}
    unawaited(dataSub?.cancel() ?? Future<void>.value());
    unawaited(finSub?.cancel() ?? Future<void>.value());
    unawaited(socketSub?.cancel() ?? Future<void>.value());
  }

  socketSub = socket.listen(
    (chunk) {
      stream.write(chunk);
      if (!stream.canAccept) {
        // The tunnel queue is full: stop reading the local socket until
        // gateway credit drains the queue, instead of buffering without bound.
        socketSub?.pause();
        unawaited(stream.drained.then((_) {
          try {
            socketSub?.resume();
          } catch (_) {
            // socket already gone
          }
        }));
      }
    },
    onDone: () => terminateLocal('socket_closed'),
    onError: (Object err) {
      log('warn', 'socket.error: $err');
      terminateLocal('socket_error');
    },
    cancelOnError: true,
  );

  dataSub = stream.data.listen(
    (bytes) {
      try {
        socket.add(bytes);
      } catch (_) {
        // Local peer is gone; release the gateway stream instead of swallowing.
        terminateLocal('socket_closed');
        return;
      }
      stream.ackInbound(bytes.length);
    },
    onError: (Object err) {
      log('warn', 'stream.data_error: $err');
    },
  );

  finSub = stream.fin.listen((_) {
    // Remote response finished: half-close our write side so the local app
    // reads EOF. Do not close/destroy here — the app may still be draining
    // buffered data; terminateLocal fires once the app itself closes.
    try {
      unawaited(socket.close());
    } catch (_) {
      terminateLocal('socket_closed');
    }
  });

  unawaited(stream.done.then((reason) {
    log('debug', 'stream.bridge_closed: $reason');
    if (terminated) return;
    terminated = true;
    try {
      socket.destroy();
    } catch (_) {}
    unawaited(dataSub?.cancel() ?? Future<void>.value());
    unawaited(finSub?.cancel() ?? Future<void>.value());
    unawaited(socketSub?.cancel() ?? Future<void>.value());
  }));
}
