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
- Optional virtual interface (Android `VpnService` + hev-socks5-tunnel):
  only whitelisted CIDRs are routed into the tunnel, the app's own traffic
  is excluded, and TCP connections are forwarded through the local SOCKS5.

## Project layout

```
lib/
  protocol.dart       binary codec (byte-compatible with windows/src/protocol.js)
  tunnel_client.dart  WebSocket client, state machine, stream multiplexing
  socks5.dart         local SOCKS5 server
  port_forward.dart   local TCP listeners forwarded through the tunnel
  vpn.dart            VpnService bridge + CIDR route parsing
  config.dart         configuration model + shared_preferences persistence
  main.dart           single-page UI (login placeholder, config, status, forwards)
android/app/src/main/kotlin/.../
  MainActivity.kt     Flutter host + VPN MethodChannel
  TunnelVpnService.kt VpnService that runs hev over the tun fd
android/app/libs/hev-socks5-tunnel.aar  prebuilt hev (MIT), all four ABIs
test/
  protocol_test.dart  codec roundtrips and malformed frames
  socks5_test.dart    SOCKS5 greeting/request parsing
  vpn_test.dart       CIDR route parsing for the virtual interface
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
- Virtual interface route whitelist (CIDR list, default `192.168.1.0/24`).
  Starting it requires a connected gateway and the SOCKS5 listener, and the
  first start shows Android's VPN consent dialog.

The login card opens the FN Connect entry
`https://5ddd.com/example-fn-id` in a WebView. The device
token is still entered manually: the FN Connect login flow is not wired up
yet, because the token exchange depends on the gateway deployment. The
WebView is a placeholder for that flow.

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
- The virtual interface therefore forwards TCP only; UDP (including DNS
  over UDP) does not work through it.
- The WebView login is a placeholder; the token is entered by hand.
- The tunnel runs while the app is in the foreground; the virtual interface
  uses a foreground `VpnService` notification while it is active.
- `minSdk` is 29 because the bundled hev AAR is built for Android 10+.
- The virtual interface is compiled and unit-tested here, but end-to-end
  verification needs a real Android device and a reachable gateway.
