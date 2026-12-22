# FN Tunnel for Android

A Flutter Android client for the FN Connect tunnel. It connects out to the
gateway over WebSocket (the same wire protocol as the Windows and Linux
clients) and exposes a local SOCKS5 proxy plus optional TCP port forwards on
the phone.

## What it does

- Speaks the binary tunnel protocol from `docs/PROTOCOL.md`
  (`OPEN`, `OPEN_RESULT`, `DATA`, `CREDIT`, `FIN`, `CLOSE`, `STATE`, `METRICS`).
- Multiplexes many streams over one WebSocket connection.
- Applies credit-based flow control and per-stream sequence validation.
- Reconnects with exponential backoff and sends WebSocket heartbeats.
- Runs a local SOCKS5 proxy (no auth, `CONNECT` only) and TCP port forwards.

## Project layout

```
lib/
  protocol.dart       binary codec (byte-compatible with windows/src/protocol.js)
  tunnel_client.dart  WebSocket client, state machine, stream multiplexing
  socks5.dart         local SOCKS5 server
  port_forward.dart   local TCP listeners forwarded through the tunnel
  config.dart         configuration model + shared_preferences persistence
  main.dart           single-page UI (login placeholder, config, status, forwards)
test/
  protocol_test.dart  codec roundtrips and malformed frames
  socks5_test.dart    SOCKS5 greeting/request parsing
  config_test.dart    config parsing and normalization
  widget_test.dart    home page smoke test
  tunnel_e2e_test.dart  optional end-to-end test (needs node + gateway deps)
```

## Configuration

The form on the home page stores its values on the device with
`shared_preferences`:

- Gateway URL, e.g. `wss://gateway.example.com/` (a bare `ws(s)://host` gets
  the default `/wisp/` path appended).
- WebSocket path (default `/wisp/`).
- Device token (sent as the `token` query parameter).
- Local SOCKS5 listen host/port (default `127.0.0.1:1080`), enabled by default.
- Heartbeat interval in seconds (default 30).
- Optional TCP port forwards (listen address -> target address).
- "Allow insecure TLS" for self-signed gateways.

The login card opens `https://fnnas.com` in a WebView. The device token is
still entered manually: the FN Connect login flow is not wired up yet, because
the token exchange depends on the gateway deployment. The WebView is a
placeholder for that flow.

Cleartext traffic is enabled in the manifest so a local `ws://` gateway can be
used during development; use `wss://` outside a trusted network.

## Run

```powershell
cd android
flutter pub get
flutter run
```

## Build

```powershell
cd android
flutter build apk --debug
```

The APK is written to `build/app/outputs/flutter-apk/app-debug.apk`.

`android/gradle.properties` sets `kotlin.incremental=false` because on this
machine the pub cache lives on `D:` while the project is on `C:`, which makes
Kotlin's incremental cache fail with "this and base files have different
roots". Remove that line if your pub cache and project share a drive.

## Test

```powershell
cd android
flutter test
```

`test/tunnel_e2e_test.dart` starts the Node gateway from the sibling `linux/`
directory, then drives a SOCKS5 handshake through the tunnel to a local TCP
echo server. It is skipped when `node` or the gateway's `ws` dependency is not
available. To point it at an installed gateway dependency folder:

```powershell
$env:FN_TUNNEL_NODE_MODULES = 'C:\path\to\linux\node_modules'
flutter test test/tunnel_e2e_test.dart
```

## Limitations

- SOCKS5 supports `CONNECT` only; `UDP ASSOCIATE` and `BIND` are rejected.
- The WebView login is a placeholder; the token is entered by hand.
- Android backgrounding is not handled with a foreground service, so the
  tunnel runs while the app is in the foreground.
