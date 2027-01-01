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
- Sends the bearer token and saved FN Connect login cookie in the WebSocket
  handshake headers.
- Reconnects with exponential backoff and sends WebSocket heartbeats; a 403
  handshake enters `AUTH_REQUIRED` without retrying or substituting a default
  token, and the UI prompts for re-login or a corrected device token.
- Runs a local SOCKS5 proxy (no auth, `CONNECT` only) and TCP port forwards.
- Optional virtual interface (Android `VpnService` + hev-socks5-tunnel):
  only whitelisted CIDRs are routed into the tunnel, the app's own traffic
  is excluded, and TCP connections are forwarded through the local SOCKS5.
- The virtual NIC switch is the single control: turning it on connects the
  tunnel gateway and starts the virtual interface; turning it off stops the
  virtual interface and disconnects the gateway. There are no separate
  connect/disconnect gateway buttons. The app does not auto-connect or
  auto-start the tunnel/virtual interface at launch; both are triggered by
  the switch, apart from the automatic connection attempt after a completed
  login (which is still subject to LAN detection).
- Refuses to start the tunnel when the gateway entry is on the same LAN
  subnet as the phone or a configured split route overlaps a local LAN
  subnet, showing the fixed message `已经在内网，不能启动隧道服务`
  (optionally with a parenthesized detail). The automatic connection after
  login is blocked by the same check and cannot bypass it.
- Five pages in a collapsible left sidebar, expanded or collapsed with the
  menu button in the top app bar, in order: status (状态), FN Connect login
  (FN Connect 登录), gateway connection (网关连接), proxy & forwards
  (代理与转发), and tutorial (新手教程). The sidebar starts collapsed and
  shows icons only until expanded.

## Project layout

```
lib/
  protocol.dart       binary codec (byte-compatible with windows/src/protocol.js)
  tunnel_client.dart  WebSocket client, state machine, stream multiplexing
  socks5.dart         local SOCKS5 server
  port_forward.dart   local TCP listeners forwarded through the tunnel
  vpn.dart            VpnService bridge + CIDR route parsing
  network.dart        local LAN probing and gateway-on-LAN detection
  config.dart         config model, URL normalization, per-origin cookie session
  main.dart           sidebar UI (status, FN Connect login, gateway connection,
                      proxy & forwards, tutorial)
android/app/src/main/kotlin/.../
  MainActivity.kt     Flutter host + VPN/cookie/network MethodChannels
  TunnelVpnService.kt VpnService that runs hev over the tun fd
android/app/libs/hev-socks5-tunnel.aar  prebuilt hev (MIT), all four ABIs
test/
  protocol_test.dart  codec roundtrips and malformed frames
  socks5_test.dart    SOCKS5 greeting/request parsing
  vpn_test.dart       CIDR route parsing for the virtual interface
  config_test.dart    config parsing, normalization and cookie session
  network_test.dart   CIDR helpers and gateway-on-LAN detection
  widget_test.dart    sidebar pages, defaults and saved-login state
  tunnel_client_flow_test.dart  headers, handshake and 403 behavior
  tunnel_e2e_test.dart  optional end-to-end test (needs node + gateway deps)
```

## Configuration

The settings pages store their values on the device with
`shared_preferences`:

- Gateway URL, e.g. `ws://192.168.1.10:18082/` (the external gateway port chosen
  in the gateway's first-run setup) or `wss://gateway.example.com/` through a
  TLS-terminating FN Connect/reverse-proxy mapping. The new-device default
  placeholder is the external port `18082`; gateway 1.0.10 no longer serves
  tunnels on management port `18081`. `http://` / `https://` input is
  normalized to `ws://` / `wss://`, trailing slashes are stripped, and a bare
  `ws(s)://host` gets the default `/wisp/` path appended.
- WebSocket path (default `/wisp/`).
- Device token (sent as `Authorization: Bearer <token>`). There is **no default
  token** and the retired public demo token is rejected by the gateway. For
  gateway 1.0.10, open its management page from the fnOS app entry ("打开", via
  the fnOS unified gateway and an admin login) or on the NAS / through an SSH
  tunnel (`http://127.0.0.1:18081/`) for the one-time setup; set/generate a private
  key (at least 16 characters), choose the external gateway port and explicit
  target ACL, then enter that key here. Setup locks the page; forgetting or
  changing the key/port requires uninstalling and reinstalling the fnOS app
  (uninstall clears `config.json`). Each gateway/device should use its own
  independent random token. On a 403 the app asks you to log in again or verify
  the token; it never falls back to any built-in or public token.
- Login page URL (default `https://5ddd.com/example-fn-id`, a placeholder —
  replace it with your own FN ID), shown in the "FN Connect 登录" page and
  opened by the login button.
- Local SOCKS5 listen host/port (default `127.0.0.1:1080`), enabled by default.
- Heartbeat interval in seconds (default 30).
- Optional TCP port forwards (listen address -> target address).
- "Allow insecure TLS" for self-signed gateways.
- Virtual interface route whitelist (CIDR list, default `192.168.1.0/24`).
  The virtual NIC switch on the "状态" page is the single control: turning it
  on connects the tunnel gateway and starts the virtual interface (requires
  the SOCKS5 listener; the first start shows Android's VPN consent dialog),
  and turning it off stops the virtual interface and disconnects the gateway.
  There are no separate connect/disconnect gateway buttons. All form edits,
  switches and route edits auto-save (text fields after a 400 ms debounce),
  and are restored on the next launch. There is no per-page save button;
  pages are switched from the collapsible left sidebar, expanded or
  collapsed with the menu button in the top app bar.

The "新手教程" page lists the four setup steps: deploy the gateway; for
gateway 1.0.10, set the device key, external gateway port (1024–65535, not
18081) and target ACL through the loopback management page on the NAS or via an
SSH tunnel, then enter that external-port entry manually on the "网关连接" page
and the key under "设备令牌"; enter the login page URL
(`https://5ddd.com/<FN ID>`), use the FN Connect login when needed for cookies
(the old Docker quick-access `18081` auto-discovery no longer applies to 1.0.10),
then turn on the virtual NIC switch with the desired route CIDRs (the switch
also connects the gateway) and grant the system VPN permission. The container
name still stays `fn-tunnel-gateway` for compatibility with older gateways.

The "FN Connect 登录" page opens the configured login page URL (default
placeholder `https://5ddd.com/example-fn-id`) in a WebView. A small message
bridge is injected only on the configured approved origin, accepting a device
token when the page calls `postToken()`. After login the page shows a
"请勿关闭网页" notice and, for older gateways, automatically opens the fnOS
Docker app (same-origin iframe), loads the container list, finds the container
whose name is exactly `fn-tunnel-gateway`, hovers its "快捷访问" button, clicks the
`18081` entry, and captures the URL passed to `window.open`. **Gateway 1.0.10
only binds 18081 to loopback for local management and no longer provides a
Docker quick-access entry (`service_port=0` is only the fnOS unified-gateway
app entry, not a tunnel port), so this automatic discovery cannot work against
1.0.10.** For 1.0.10, save/close the login page and enter the
external-port gateway URL manually on the "网关连接" page; the old flow remains
for older gateways or custom FN Connect mappings. When discovery captures a
valid URL, the app validates it, derives `entryUrl` (`wss://` for the FN
Connect host, `ws://` for a LAN host, so an HTTPS quick-access URL is converted
to `wss://`), saves it, then visits the entry origin to capture its login
cookie and closes the login page automatically.
Gateway discovery only updates `entryUrl`; the configured login page URL and
its approved origin remain unchanged. When the login page closes, the app
switches to the status page and attempts to connect once; that automatic
connection is still subject to LAN detection and shows
`已经在内网，不能启动隧道服务` instead of connecting when the gateway entry is
on the current LAN or a split route overlaps the local LAN.
If discovery times out or the container is not found, the page explains how to
open the quick-access entry manually (older gateways) or enter the external
port manually (1.0.10); the app still captures and closes once a valid URL is
observed. The app queries both the last visited URL and the origin
root for each visited origin plus the login origin and the tunnel entry origin,
merges the results by cookie name (more specific URL wins), and never
overwrites an existing saved jar when a query fails or returns nothing. Parent
domain cookies such as FN Connect's `entry-token` are captured through a
sibling probe host and persisted separately under `domainCookies`, then removed
from per-origin jars so stale host-only duplicates cannot be sent instead.
Cookies are persisted in `shared_preferences` (`fn_tunnel_login_v1`) when a
page finishes, when the app goes to the background, and when returning from the
login page, and are pushed back into the WebView's `CookieManager` via the
`fn_tunnel/cookies` MethodChannel, so the login session survives app restarts.
Third-party cookies are enabled for the Android WebView. The tunnel handshake
sends one bounded, de-duplicated cookie header with applicable parent-domain
cookies first, then the entry origin's cookies; cookies longer than 16384
characters or containing control characters are rejected. The status page shows
a compact login badge, and a 403 message distinguishes a missing cookie from a
missing entry-origin cookie and a token mismatch. Use the clear-login action to
drop the saved session.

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
- For older gateways / FN Connect mapped entries, the saved login cookie must
  come from a fresh FN Connect login that visits the tunnel entry origin. For
  gateway 1.0.10, automatic discovery through Docker quick-access `18081` is not
  available; enter the external-port entry manually on "网关连接" and verify the
  client flow against your actual TLS/mapping. Cookie files captured before the
  gateway entry changed can still be rejected at the FN Connect edge (HTML 403)
  instead of reaching the gateway.
- The tunnel runs while the app is in the foreground; the virtual interface
  uses a foreground `VpnService` notification while it is active.
- `minSdk` is 29 because the bundled hev AAR is built for Android 10+.
- The virtual interface is compiled and unit-tested here, but end-to-end
  verification needs a real Android device and a reachable gateway.
