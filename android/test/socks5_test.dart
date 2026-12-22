import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:fn_tunnel/socks5.dart';

Uint8List bytes(List<int> values) => Uint8List.fromList(values);

void main() {
  group('parseGreeting', () {
    test('incomplete greeting returns null', () {
      expect(parseGreeting(bytes([0x05])), isNull);
      expect(parseGreeting(bytes([0x05, 0x02, 0x00])), isNull);
    });

    test('detects no-auth method', () {
      final g = parseGreeting(bytes([0x05, 0x02, 0x00, 0x02]))!;
      expect(g.consumed, 4);
      expect(g.offersNoAuth, isTrue);
    });

    test('reports when no-auth is not offered', () {
      final g = parseGreeting(bytes([0x05, 0x01, 0x02]))!;
      expect(g.consumed, 3);
      expect(g.offersNoAuth, isFalse);
    });
  });

  group('parseRequest', () {
    test('incomplete request returns null', () {
      expect(parseRequest(bytes([])), isNull);
      expect(parseRequest(bytes([0x05, 0x01, 0x00])), isNull);
    });

    test('IPv4 CONNECT', () {
      final req = parseRequest(bytes([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x1f, 0x90]))!;
      expect(req.hasError, isFalse);
      expect(req.cmd, socks5CmdConnect);
      expect(req.addressType, socks5AtypIpv4);
      expect(req.host, '127.0.0.1');
      expect(req.port, 8080);
      expect(req.consumed, 10);
    });

    test('domain CONNECT', () {
      final name = 'example.com';
      final req = parseRequest(bytes([
        0x05, 0x01, 0x00, 0x03, name.length, ...name.codeUnits, 0x00, 0x50,
      ]))!;
      expect(req.host, name);
      expect(req.port, 80);
      expect(req.consumed, 5 + name.length + 2);
    });

    test('IPv6 CONNECT', () {
      final addr = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
      final req = parseRequest(bytes([0x05, 0x01, 0x00, 0x04, ...addr, 0x00, 0x16]))!;
      expect(req.addressType, socks5AtypIpv6);
      expect(req.host, '0:0:0:0:0:0:0:1');
      expect(req.port, 22);
      expect(req.consumed, 22);
    });

    test('UDP ASSOCIATE is parsed so the server can reject it', () {
      final req = parseRequest(bytes([0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))!;
      expect(req.cmd, socks5CmdUdpAssociate);
      expect(req.hasError, isFalse);
    });

    test('BIND command is parsed so the server can reject it', () {
      final req = parseRequest(bytes([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))!;
      expect(req.cmd, 0x02);
    });

    test('truncated domain body returns null', () {
      expect(parseRequest(bytes([0x05, 0x01, 0x00, 0x03, 0x05, 0x61])), isNull);
    });

    test('bad version reports an error', () {
      final req = parseRequest(bytes([0x04, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))!;
      expect(req.hasError, isTrue);
      expect(req.error, 'bad_version');
    });

    test('bad address type reports an error', () {
      final req = parseRequest(bytes([0x05, 0x01, 0x00, 0x02]))!;
      expect(req.hasError, isTrue);
      expect(req.error, 'bad_atyp');
    });
  });
}
