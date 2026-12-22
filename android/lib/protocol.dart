// Wire protocol shared with the Linux gateway and the Windows client.
// Keep byte-compatible with windows/src/protocol.js.
//
// Frame layout: [type:1][payload...], all multi-byte integers big-endian.
// See docs/PROTOCOL.md for the authoritative table.

import 'dart:convert';
import 'dart:typed_data';

class ProtocolError implements Exception {
  ProtocolError(this.message);

  final String message;

  @override
  String toString() => 'ProtocolError: $message';
}

/// Message type codes on the wire.
abstract final class MessageType {
  static const int open = 0x01;
  static const int openResult = 0x02;
  static const int data = 0x03;
  static const int credit = 0x04;
  static const int fin = 0x05;
  static const int close = 0x06;
  static const int state = 0x07;
  static const int metrics = 0x08;

  static const Map<int, String> names = {
    open: 'OPEN',
    openResult: 'OPEN_RESULT',
    data: 'DATA',
    credit: 'CREDIT',
    fin: 'FIN',
    close: 'CLOSE',
    state: 'STATE',
    metrics: 'METRICS',
  };
}

abstract final class Transport {
  static const int tcp = 0;
}

/// Gateway state codes carried by STATE frames.
abstract final class TunnelStateCode {
  static const int ready = 0;
  static const int authRequired = 1;
  static const int authDenied = 2;
  static const int backoff = 3;
  static const int error = 4;
}

sealed class TunnelMessage {
  const TunnelMessage();

  int get typeCode;

  String get typeName => MessageType.names[typeCode] ?? 'UNKNOWN';
}

final class OpenMessage extends TunnelMessage {
  const OpenMessage({
    required this.requestId,
    required this.transport,
    required this.port,
    required this.host,
  });

  final int requestId;
  final int transport;
  final int port;
  final String host;

  @override
  int get typeCode => MessageType.open;
}

final class OpenResultMessage extends TunnelMessage {
  const OpenResultMessage({
    required this.requestId,
    required this.ok,
    required this.reason,
  });

  final int requestId;
  final int ok;
  final String reason;

  bool get isOk => ok != 0;

  @override
  int get typeCode => MessageType.openResult;
}

final class DataMessage extends TunnelMessage {
  const DataMessage({
    required this.streamId,
    required this.seq,
    required this.bytes,
  });

  final int streamId;
  final int seq;
  final Uint8List bytes;

  @override
  int get typeCode => MessageType.data;
}

final class CreditMessage extends TunnelMessage {
  const CreditMessage({required this.streamId, required this.bytes});

  final int streamId;
  final int bytes;

  @override
  int get typeCode => MessageType.credit;
}

final class FinMessage extends TunnelMessage {
  const FinMessage({required this.streamId});

  final int streamId;

  @override
  int get typeCode => MessageType.fin;
}

final class CloseMessage extends TunnelMessage {
  const CloseMessage({required this.streamId, required this.reason});

  final int streamId;
  final String reason;

  @override
  int get typeCode => MessageType.close;
}

final class GatewayStateMessage extends TunnelMessage {
  const GatewayStateMessage({required this.stateCode, required this.err});

  final int stateCode;
  final String err;

  @override
  int get typeCode => MessageType.state;
}

final class MetricsMessage extends TunnelMessage {
  const MetricsMessage({
    required this.txBytes,
    required this.rxBytes,
    required this.activeStreams,
  });

  final BigInt txBytes;
  final BigInt rxBytes;
  final int activeStreams;

  @override
  int get typeCode => MessageType.metrics;
}

const int _uint32Max = 0xffffffff;
const int _uint16Max = 0xffff;
const int _uint8Max = 0xff;
final BigInt _uint64Max = (BigInt.one << 64) - BigInt.one;

void _assertUint(int value, int max, String name) {
  if (value < 0 || value > max) {
    throw ProtocolError('$name out of range: $value');
  }
}

/// Mirrors the JS helper: cap UTF-8 output to [maxBytes] without splitting a
/// multi-byte code point.
Uint8List _utf8Capped(String text, int maxBytes) {
  final buf = utf8.encode(text);
  if (buf.length <= maxBytes) return Uint8List.fromList(buf);
  var end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) == 0x80) {
    end -= 1;
  }
  return Uint8List.fromList(buf.sublist(0, end));
}

String _decodeUtf8(Uint8List bytes, int start, int end) {
  // Node's Buffer.toString('utf8') replaces malformed input instead of throwing.
  return utf8.decode(bytes.sublist(start, end), allowMalformed: true);
}

void _needLength(Uint8List buf, int min, String name) {
  if (buf.length < min) {
    throw ProtocolError('$name truncated: ${buf.length} < $min');
  }
}

Uint8List encodeOpen({
  required int requestId,
  int transport = Transport.tcp,
  required int port,
  required String host,
}) {
  _assertUint(requestId, _uint32Max, 'requestId');
  _assertUint(transport, _uint8Max, 'transport');
  _assertUint(port, _uint16Max, 'port');
  final hostBytes = utf8.encode(host);
  if (hostBytes.length > _uint8Max) {
    throw ProtocolError('host exceeds 255 bytes');
  }
  final buf = Uint8List(1 + 4 + 1 + 2 + 1 + hostBytes.length);
  final bd = ByteData.sublistView(buf);
  var o = 0;
  bd.setUint8(o, MessageType.open);
  o += 1;
  bd.setUint32(o, requestId, Endian.big);
  o += 4;
  bd.setUint8(o, transport);
  o += 1;
  bd.setUint16(o, port, Endian.big);
  o += 2;
  bd.setUint8(o, hostBytes.length);
  o += 1;
  buf.setRange(o, o + hostBytes.length, hostBytes);
  return buf;
}

Uint8List encodeOpenResult({
  required int requestId,
  required int ok,
  String reason = '',
}) {
  _assertUint(requestId, _uint32Max, 'requestId');
  _assertUint(ok, _uint8Max, 'ok');
  final reasonBytes = _utf8Capped(reason, _uint16Max);
  final buf = Uint8List(1 + 4 + 1 + 2 + reasonBytes.length);
  final bd = ByteData.sublistView(buf);
  var o = 0;
  bd.setUint8(o, MessageType.openResult);
  o += 1;
  bd.setUint32(o, requestId, Endian.big);
  o += 4;
  bd.setUint8(o, ok);
  o += 1;
  bd.setUint16(o, reasonBytes.length, Endian.big);
  o += 2;
  buf.setRange(o, o + reasonBytes.length, reasonBytes);
  return buf;
}

Uint8List encodeData({
  required int streamId,
  required int seq,
  required Uint8List bytes,
}) {
  _assertUint(streamId, _uint32Max, 'streamId');
  _assertUint(seq, _uint32Max, 'seq');
  final buf = Uint8List(1 + 4 + 4 + bytes.length);
  final bd = ByteData.sublistView(buf);
  var o = 0;
  bd.setUint8(o, MessageType.data);
  o += 1;
  bd.setUint32(o, streamId, Endian.big);
  o += 4;
  bd.setUint32(o, seq, Endian.big);
  o += 4;
  buf.setRange(o, o + bytes.length, bytes);
  return buf;
}

Uint8List encodeCredit({required int streamId, required int bytes}) {
  _assertUint(streamId, _uint32Max, 'streamId');
  _assertUint(bytes, _uint32Max, 'bytes');
  final buf = Uint8List(1 + 4 + 4);
  final bd = ByteData.sublistView(buf);
  bd.setUint8(0, MessageType.credit);
  bd.setUint32(1, streamId, Endian.big);
  bd.setUint32(5, bytes, Endian.big);
  return buf;
}

Uint8List encodeFin({required int streamId}) {
  _assertUint(streamId, _uint32Max, 'streamId');
  final buf = Uint8List(1 + 4);
  final bd = ByteData.sublistView(buf);
  bd.setUint8(0, MessageType.fin);
  bd.setUint32(1, streamId, Endian.big);
  return buf;
}

Uint8List encodeClose({required int streamId, String reason = ''}) {
  _assertUint(streamId, _uint32Max, 'streamId');
  final reasonBytes = _utf8Capped(reason, _uint16Max);
  final buf = Uint8List(1 + 4 + 2 + reasonBytes.length);
  final bd = ByteData.sublistView(buf);
  var o = 0;
  bd.setUint8(o, MessageType.close);
  o += 1;
  bd.setUint32(o, streamId, Endian.big);
  o += 4;
  bd.setUint16(o, reasonBytes.length, Endian.big);
  o += 2;
  buf.setRange(o, o + reasonBytes.length, reasonBytes);
  return buf;
}

Uint8List encodeState({required int stateCode, String err = ''}) {
  _assertUint(stateCode, _uint8Max, 'stateCode');
  final errBytes = _utf8Capped(err, _uint16Max);
  final buf = Uint8List(1 + 1 + 2 + errBytes.length);
  final bd = ByteData.sublistView(buf);
  var o = 0;
  bd.setUint8(o, MessageType.state);
  o += 1;
  bd.setUint8(o, stateCode);
  o += 1;
  bd.setUint16(o, errBytes.length, Endian.big);
  o += 2;
  buf.setRange(o, o + errBytes.length, errBytes);
  return buf;
}

void _writeUint64(ByteData bd, int offset, BigInt value) {
  if (value < BigInt.zero || value > _uint64Max) {
    throw ProtocolError('uint64 out of range: $value');
  }
  final hi = (value >> 32).toInt();
  final lo = (value & BigInt.from(_uint32Max)).toInt();
  bd.setUint32(offset, hi, Endian.big);
  bd.setUint32(offset + 4, lo, Endian.big);
}

BigInt _readUint64(ByteData bd, int offset) {
  final hi = bd.getUint32(offset, Endian.big);
  final lo = bd.getUint32(offset + 4, Endian.big);
  return (BigInt.from(hi) << 32) | BigInt.from(lo);
}

Uint8List encodeMetrics({
  BigInt? txBytes,
  BigInt? rxBytes,
  required int activeStreams,
}) {
  _assertUint(activeStreams, _uint32Max, 'activeStreams');
  final buf = Uint8List(1 + 8 + 8 + 4);
  final bd = ByteData.sublistView(buf);
  bd.setUint8(0, MessageType.metrics);
  _writeUint64(bd, 1, txBytes ?? BigInt.zero);
  _writeUint64(bd, 9, rxBytes ?? BigInt.zero);
  bd.setUint32(17, activeStreams, Endian.big);
  return buf;
}

TunnelMessage decodeMessage(Uint8List buf) {
  _needLength(buf, 1, 'message');
  final bd = ByteData.sublistView(buf);
  final typeCode = bd.getUint8(0);
  switch (typeCode) {
    case MessageType.open:
      _needLength(buf, 9, 'OPEN');
      final requestId = bd.getUint32(1, Endian.big);
      final transport = bd.getUint8(5);
      final port = bd.getUint16(6, Endian.big);
      final hostLen = bd.getUint8(8);
      _needLength(buf, 9 + hostLen, 'OPEN host');
      if (buf.length != 9 + hostLen) {
        throw ProtocolError('OPEN has trailing bytes');
      }
      return OpenMessage(
        requestId: requestId,
        transport: transport,
        port: port,
        host: _decodeUtf8(buf, 9, 9 + hostLen),
      );
    case MessageType.openResult:
      _needLength(buf, 8, 'OPEN_RESULT');
      final requestId = bd.getUint32(1, Endian.big);
      final ok = bd.getUint8(5);
      final reasonLen = bd.getUint16(6, Endian.big);
      _needLength(buf, 8 + reasonLen, 'OPEN_RESULT reason');
      if (buf.length != 8 + reasonLen) {
        throw ProtocolError('OPEN_RESULT has trailing bytes');
      }
      return OpenResultMessage(
        requestId: requestId,
        ok: ok,
        reason: _decodeUtf8(buf, 8, 8 + reasonLen),
      );
    case MessageType.data:
      _needLength(buf, 9, 'DATA');
      return DataMessage(
        streamId: bd.getUint32(1, Endian.big),
        seq: bd.getUint32(5, Endian.big),
        bytes: Uint8List.sublistView(buf, 9),
      );
    case MessageType.credit:
      _needLength(buf, 9, 'CREDIT');
      if (buf.length != 9) {
        throw ProtocolError('CREDIT has trailing bytes');
      }
      return CreditMessage(
        streamId: bd.getUint32(1, Endian.big),
        bytes: bd.getUint32(5, Endian.big),
      );
    case MessageType.fin:
      _needLength(buf, 5, 'FIN');
      if (buf.length != 5) {
        throw ProtocolError('FIN has trailing bytes');
      }
      return FinMessage(streamId: bd.getUint32(1, Endian.big));
    case MessageType.close:
      _needLength(buf, 7, 'CLOSE');
      final streamId = bd.getUint32(1, Endian.big);
      final reasonLen = bd.getUint16(5, Endian.big);
      _needLength(buf, 7 + reasonLen, 'CLOSE reason');
      if (buf.length != 7 + reasonLen) {
        throw ProtocolError('CLOSE has trailing bytes');
      }
      return CloseMessage(
        streamId: streamId,
        reason: _decodeUtf8(buf, 7, 7 + reasonLen),
      );
    case MessageType.state:
      _needLength(buf, 4, 'STATE');
      final stateCode = bd.getUint8(1);
      final errLen = bd.getUint16(2, Endian.big);
      _needLength(buf, 4 + errLen, 'STATE err');
      if (buf.length != 4 + errLen) {
        throw ProtocolError('STATE has trailing bytes');
      }
      return GatewayStateMessage(
        stateCode: stateCode,
        err: _decodeUtf8(buf, 4, 4 + errLen),
      );
    case MessageType.metrics:
      _needLength(buf, 21, 'METRICS');
      if (buf.length != 21) {
        throw ProtocolError('METRICS has trailing bytes');
      }
      return MetricsMessage(
        txBytes: _readUint64(bd, 1),
        rxBytes: _readUint64(bd, 9),
        activeStreams: bd.getUint32(17, Endian.big),
      );
    default:
      throw ProtocolError('unknown message type 0x${typeCode.toRadixString(16)}');
  }
}
