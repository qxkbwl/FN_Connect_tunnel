import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:fn_tunnel/protocol.dart';

void main() {
  group('OPEN', () {
    test('roundtrip', () {
      final frame = encodeOpen(requestId: 0x01020304, port: 0x1234, host: 'example.com');
      final msg = decodeMessage(frame) as OpenMessage;
      expect(msg.requestId, 0x01020304);
      expect(msg.transport, Transport.tcp);
      expect(msg.port, 0x1234);
      expect(msg.host, 'example.com');
    });

    test('byte layout is big-endian', () {
      final frame = encodeOpen(requestId: 0x01020304, port: 0x0050, host: 'a');
      expect(frame, [
        0x01, // OPEN
        0x01, 0x02, 0x03, 0x04, // requestId
        0x00, // transport TCP
        0x00, 0x50, // port
        0x01, // host length
        0x61, // 'a'
      ]);
    });

    test('empty host roundtrip', () {
      final msg = decodeMessage(encodeOpen(requestId: 1, port: 1, host: '')) as OpenMessage;
      expect(msg.host, '');
    });

    test('host at 255-byte limit is accepted, 256 is rejected', () {
      final ok = 'x' * 255;
      expect((decodeMessage(encodeOpen(requestId: 7, port: 80, host: ok)) as OpenMessage).host, ok);
      expect(() => encodeOpen(requestId: 7, port: 80, host: 'x' * 256), throwsA(isA<ProtocolError>()));
    });

    test('out-of-range fields are rejected', () {
      expect(() => encodeOpen(requestId: -1, port: 80, host: 'a'), throwsA(isA<ProtocolError>()));
      expect(() => encodeOpen(requestId: 1, port: 70000, host: 'a'), throwsA(isA<ProtocolError>()));
    });

    test('trailing bytes are rejected', () {
      final frame = encodeOpen(requestId: 1, port: 80, host: 'a');
      final withExtra = Uint8List.fromList([...frame, 0x00]);
      expect(() => decodeMessage(withExtra), throwsA(isA<ProtocolError>()));
    });

    test('truncated host is rejected', () {
      final frame = encodeOpen(requestId: 1, port: 80, host: 'abc');
      expect(() => decodeMessage(frame.sublist(0, frame.length - 1)), throwsA(isA<ProtocolError>()));
    });
  });

  group('OPEN_RESULT', () {
    test('success roundtrip', () {
      final msg = decodeMessage(encodeOpenResult(requestId: 9, ok: 1)) as OpenResultMessage;
      expect(msg.requestId, 9);
      expect(msg.isOk, isTrue);
      expect(msg.reason, '');
    });

    test('failure roundtrip with reason', () {
      final msg = decodeMessage(
        encodeOpenResult(requestId: 9, ok: 0, reason: 'TARGET_DENIED'),
      ) as OpenResultMessage;
      expect(msg.isOk, isFalse);
      expect(msg.reason, 'TARGET_DENIED');
    });

    test('truncated reason is rejected', () {
      final frame = encodeOpenResult(requestId: 1, ok: 1, reason: 'hello');
      expect(() => decodeMessage(frame.sublist(0, frame.length - 1)), throwsA(isA<ProtocolError>()));
    });
  });

  group('DATA', () {
    test('roundtrip with payload', () {
      final msg = decodeMessage(
        encodeData(streamId: 7, seq: 3, bytes: Uint8List.fromList([1, 2, 3])),
      ) as DataMessage;
      expect(msg.streamId, 7);
      expect(msg.seq, 3);
      expect(msg.bytes, [1, 2, 3]);
    });

    test('zero-length payload roundtrip', () {
      final msg = decodeMessage(
        encodeData(streamId: 7, seq: 0, bytes: Uint8List(0)),
      ) as DataMessage;
      expect(msg.bytes, isEmpty);
    });

    group('uint32 boundaries', () {
      test('max streamId and seq', () {
        final msg = decodeMessage(
          encodeData(streamId: 0xffffffff, seq: 0xffffffff, bytes: Uint8List.fromList([9])),
        ) as DataMessage;
        expect(msg.streamId, 0xffffffff);
        expect(msg.seq, 0xffffffff);
      });
    });

    test('8-byte frame is truncated', () {
      expect(() => decodeMessage(Uint8List(8)), throwsA(isA<ProtocolError>()));
    });
  });

  group('CREDIT / FIN', () {
    test('credit roundtrip', () {
      final msg = decodeMessage(encodeCredit(streamId: 2, bytes: 262144)) as CreditMessage;
      expect(msg.streamId, 2);
      expect(msg.bytes, 262144);
    });

    test('fin roundtrip', () {
      final msg = decodeMessage(encodeFin(streamId: 2)) as FinMessage;
      expect(msg.streamId, 2);
    });

    test('credit with trailing bytes is rejected', () {
      final frame = Uint8List.fromList([...encodeCredit(streamId: 1, bytes: 1), 0]);
      expect(() => decodeMessage(frame), throwsA(isA<ProtocolError>()));
    });

    test('fin with trailing bytes is rejected', () {
      final frame = Uint8List.fromList([...encodeFin(streamId: 1), 0]);
      expect(() => decodeMessage(frame), throwsA(isA<ProtocolError>()));
    });
  });

  group('CLOSE / STATE', () {
    test('close roundtrip', () {
      final msg = decodeMessage(
        encodeClose(streamId: 4, reason: 'TARGET_CLOSED'),
      ) as CloseMessage;
      expect(msg.streamId, 4);
      expect(msg.reason, 'TARGET_CLOSED');
    });

    test('state roundtrip', () {
      final msg = decodeMessage(
        encodeState(stateCode: TunnelStateCode.authDenied, err: 'denied'),
      ) as GatewayStateMessage;
      expect(msg.stateCode, TunnelStateCode.authDenied);
      expect(msg.err, 'denied');
    });

    test('reason is capped at uint16 bytes', () {
      final frame = encodeClose(streamId: 1, reason: 'a' * 70000);
      final msg = decodeMessage(frame) as CloseMessage;
      expect(msg.reason.length, 65535);
    });

    test('utf8 capping does not split a multi-byte code point', () {
      final reason = '中' * 30000; // 90000 bytes
      final msg = decodeMessage(encodeClose(streamId: 1, reason: reason)) as CloseMessage;
      expect(utf8.encode(msg.reason).length, lessThanOrEqualTo(65535));
      expect(msg.reason.runes.every((r) => r == 0x4e2d), isTrue);
    });

    test('state truncated err is rejected', () {
      final frame = encodeState(stateCode: 1, err: 'abc');
      expect(() => decodeMessage(frame.sublist(0, frame.length - 1)), throwsA(isA<ProtocolError>()));
    });
  });

  group('METRICS', () {
    test('roundtrip with uint64 values above 2^53', () {
      final tx = BigInt.parse('12345678901234567890');
      final rx = (BigInt.one << 63) + BigInt.from(5);
      final msg = decodeMessage(
        encodeMetrics(txBytes: tx, rxBytes: rx, activeStreams: 3),
      ) as MetricsMessage;
      expect(msg.txBytes, tx);
      expect(msg.rxBytes, rx);
      expect(msg.activeStreams, 3);
    });

    test('defaults are zero', () {
      final msg = decodeMessage(encodeMetrics(activeStreams: 0)) as MetricsMessage;
      expect(msg.txBytes, BigInt.zero);
      expect(msg.rxBytes, BigInt.zero);
    });

    test('wrong length is rejected', () {
      final frame = encodeMetrics(activeStreams: 0);
      expect(() => decodeMessage(frame.sublist(0, 20)), throwsA(isA<ProtocolError>()));
      expect(
        () => decodeMessage(Uint8List.fromList([...frame, 0])),
        throwsA(isA<ProtocolError>()),
      );
    });

    test('uint64 out of range is rejected', () {
      expect(
        () => encodeMetrics(txBytes: BigInt.one << 64, activeStreams: 0),
        throwsA(isA<ProtocolError>()),
      );
    });
  });

  group('invalid frames', () {
    test('empty buffer', () {
      expect(() => decodeMessage(Uint8List(0)), throwsA(isA<ProtocolError>()));
    });

    test('unknown type', () {
      expect(() => decodeMessage(Uint8List.fromList([0x42])), throwsA(isA<ProtocolError>()));
    });

    test('type names are mapped', () {
      expect(MessageType.names[MessageType.open], 'OPEN');
      expect(MessageType.names[MessageType.metrics], 'METRICS');
    });
  });
}
