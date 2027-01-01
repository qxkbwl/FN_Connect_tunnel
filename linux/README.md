# FN Tunnel Gateway (Linux server)

Node.js gateway for the FN Connect HTTPS/WS tunnel. It is the passive side of
the tunnel: it accepts an authenticated WebSocket from a Windows or Android
client, checks the target against an explicit per-device ACL, dials the LAN
service and multiplexes many streams over the single WebSocket.

The wire protocol is specified in [`../docs/PROTOCOL.md`](../docs/PROTOCOL.md)
(binary frames, big-endian integers). Keep both ends byte-compatible.

## Requirements

- Node.js >= 20 (the container uses `node:20-alpine`)
- One runtime dependency: [`ws`](https://www.npmjs.com/package/ws) 8.x
- Two host listeners: `127.0.0.1:18081` (management/HTTP) and a free
  externally reachable port chosen during first-run setup (1024–65535,
  for example `18082`)

## Layout

```
linux/
  src/
    server.js     dual listener: loopback management HTTP + external tunnel WS
    wsHandler.js  WebSocket upgrade, auth, streams, TCP bridging, backpressure
    protocol.js   message encode/decode
    acl.js        target allow-list and unsafe-address filtering
    config.js     config loading, token validation and defaults
    logger.js     structured JSON logging
  web/setup.html, web/setup.js  first-run setup page (served on loopback only)
  web/index.html, web/index.js  locked local status page (no secret settings)
  config/config.example.json  tracked safe template; copy to config.json locally
  config/config.json          private runtime config (gitignored, not in image)
  test/            node:test unit/integration tests
  Dockerfile
  compose.yaml
```

## Two-listener architecture

The gateway deliberately runs two independent HTTP servers:

| Listener | Bind address | Purpose |
| --- | --- | --- |
| Management | `127.0.0.1:18081` (fixed) | First-run setup page/API and local status (`/`, `/readyz`, `/healthz`). Loopback only; **never serves tunnel WebSockets** (upgrades return 404). |
| External gateway | `0.0.0.0:<gateway.port>` (chosen in first-run setup) | Only `/wisp/` WebSocket upgrades for Windows/Android clients. Other HTTP paths return 404; it exposes no setup API, page or health endpoint. |

`18081` is therefore not a tunnel endpoint and is not reachable from other
LAN hosts. The externally reachable port is selected exactly once in the setup
page; it can never reuse the local management port. The setup page values are:

1. a private device key (>=16 chars; leave blank to auto-generate a random
   32-byte key, or click the generate button); public demo values are rejected;
2. the **external gateway port** (1024–65535, must be free, must not be
   `18081` and must differ from the management port);
3. explicitly allowed target ranges (IP/CIDR) and TCP/UDP ports (`80,443` or
   `all`; blank = deny that protocol). Leaving both blank denies all internal
   targets; `0.0.0.0/0` and `::/0` are rejected.

After a successful submit the key is shown only once, is written to
`config.json` (mode `0600`) together with the explicit allow-list,
`gateway.port` and `setup.completed=true`, the external listener binds
immediately, and the web page is **locked** (later `POST /api/setup` returns
`409 already_setup`). Invalid input or an occupied external port leaves the
config untouched, so another port can be tried.

For the fnOS app, forgetting or changing the key/external port is supported
only by **uninstalling and reinstalling the app** (its uninstall hook removes
`config.json` so installation returns to the setup page). For a standalone
`linux/` deployment, stop the gateway and remove `config/config.json` (back it
up first) to return to first-run setup.

### Reaching the loopback management page

On the NAS/server itself open `http://127.0.0.1:18081/` directly. From another
computer use an SSH tunnel. Standard `ssh -L` works when sshd permits
forwarding:

```sh
ssh -L 18081:127.0.0.1:18081 <user>@<nas-host>
# then open http://127.0.0.1:18081/
```

fnOS ships `/etc/ssh/sshd_config.d/trim_sshd.conf` with
`AllowTcpForwarding no`, so `ssh -L` is rejected there. The tracked helper
[`tools/ssh-management-tunnel.mjs`](../tools/ssh-management-tunnel.mjs) keeps
`18081` loopback-only while tunnelling through an SSH exec channel
(`ssh -T <target> "nc 127.0.0.1 18081"`); it does not change sshd settings:

```sh
node tools/ssh-management-tunnel.mjs --ssh my-nas --local-port 18081
# then open http://127.0.0.1:18081/ while the helper keeps running
```

`my-nas` is any SSH config alias or `user@host` destination. The local
listener is bound to `127.0.0.1` only. Key-based SSH authentication
is recommended because a browser may open more than one SSH session. On the
fnOS target `nc` is available by default; on another Linux host either use
standard `ssh -L` if allowed or make sure netcat is installed.

The 16 KiB request body limit and JSON/origin checks apply to
`POST /api/setup`. Only a loopback/SSH-tunnelled administrator can open the
setup page, and the page itself explains the SSH command with the actual
configured management address.

## Configure and first-run security setup

The public repository does not include a usable `config/config.json`: that
file contains the private device key and ACL and is gitignored. Start from the
tracked template:

```sh
cp config/config.example.json config/config.json
```

The template ships with `listen: "127.0.0.1:18081"`, `gateway.port: 0`,
`authorization.devices=[]` and `policy.allowed_targets=[]`: there is **no
default token**, **no external listener** and **no network target allowed**
until an administrator completes first-run setup. Old public demo tokens are
rejected by the config loader; device tokens must be at least 16 characters.

Start the gateway and reach the loopback management page as described above
(directly on the host or through an SSH tunnel). Complete the setup form once.
Do not open the external port before setup finishes; choose a strong key, an
unused external port, and only the target ranges/ports you really need.

### Key fields

| Field | Meaning |
| --- | --- |
| `listen` | `"host:port"` for the local management HTTP server; default `127.0.0.1:18081`. Non-loopback values in old configs are migrated to `127.0.0.1`. |
| `gateway.port` | External tunnel port (`0` = not set/first-run setup required; otherwise 1024–65535, must differ from `listen.port`). Bound on `0.0.0.0` once set. |
| `path` | WebSocket path (default `/wisp/`) on the external listener |
| `authorization.required` | Require a device token on upgrade |
| `authorization.devices[]` | `{ device_id, token }`; empty in the template; each token >= 16 chars, retired public demo token rejected |
| `policy.allowed_targets[]` | `{ ip | cidr, tcp_ports: [..] | "all", udp_ports: [..] | "all" }`; empty by default = deny every target (omitted ports = none) |
| `policy.allow_unsafe_targets` | Opt-in to loopback/link-local/metadata (default `false`) |
| `policy.allowed_origins[]` | Browser origins allowed on upgrade (empty = reject any `Origin`) |
| `policy.require_origin` | Reject upgrades without an `Origin` header |
| `policy.dial_timeout_sec` | TCP dial + DNS timeout |
| `policy.limits.*` | Stream/connection caps, queue bytes, heartbeat |
| `logging.level` | `debug`, `info`, `warn`, `error` |

Tokens are read from `?token=<deviceToken>` on the upgrade URL or from an
`Authorization: Bearer <token>` header. They are never logged.

### State and upgrade behavior

- First-run state: `/readyz` returns `503 {"status":"setup_required"}`, `/`
  serves the setup page, the external listener is not bound at all and every
  WebSocket upgrade is rejected. A config with devices but no `gateway.port`
  (for example from 1.0.3) is also treated as first-run setup so the external
  port can be chosen; completing setup replaces the device token/ACL with the
  values from the form.
- After setup: `/readyz` returns `{"status":"ready"}` only when the external
  listener is actually listening; otherwise it returns
  `503 {"status":"gateway_unavailable"}`. `/` serves the locked local status
  page showing the chosen external port.
- Existing configs that already contain a valid private device token, an
  external port and allowed targets load as already initialized. Old configs
  whose `listen` was `0.0.0.0:18081` are migrated to `127.0.0.1:18081`; the old
  public combined listener is no longer used.

### Access control

- Default deny: the template allow-list is empty, so no target is allowed until
  an administrator explicitly configures a range and TCP/UDP port.
- Loopback, link-local, cloud metadata (`169.254.169.254`), multicast,
  broadcast, unspecified and reserved addresses are rejected even if listed,
  unless `allow_unsafe_targets` is explicitly enabled.
- Hostnames are resolved once, every resolved address is checked, and the
  gateway dials the validated IP (not the name) to avoid DNS rebinding.

For a local smoke test you can explicitly allow loopback in a private config:

```json
{
  "policy": {
    "allow_unsafe_targets": true,
    "allowed_targets": [{ "ip": "127.0.0.1", "tcp_ports": [19090] }]
  }
}
```

## Run

```sh
cd linux
npm install
node src/server.js --config config/config.json
```

Management endpoints (loopback `listen` only):

- `GET /` - first-run setup page when uninitialized; locked status page otherwise
- `GET /setup.js`, `GET /index.js` - static page scripts (CSP `script-src 'self'`)
- `POST /api/setup` - one-time first-run setup (JSON: `token`, `gatewayPort`,
  `targets`, `tcpPorts`, `udpPorts`); `409 already_setup` after completion
- `GET /healthz` - `{"status":"ok"}`
- `GET /readyz` - `{"status":"ready"}`; `503 {"status":"setup_required"}` or
  `503 {"status":"gateway_unavailable"}` as described above
- WebSocket upgrades on the management port are always rejected with 404.

External gateway listener (`0.0.0.0:<gateway.port>`, only after setup):

- `GET /wisp/` - WebSocket upgrade (after auth, device authorization and origin checks)
- any other request - `404 not found` (no management page, setup API or health endpoint).

For the fnOS application, the same management UI/API can also be exposed on a
Unix domain socket for fnOS's authenticated **unified gateway** by setting
`FN_GATEWAY_SOCKET=/target/app.sock` and `FN_GATEWAY_PREFIX=/app/fn-tunnel-gateway`. The
gateway then listens on that socket (mode 660, replacing only a stale socket)
and accepts the `/app/fn-tunnel-gateway/...` prefix (or requests with the prefix already
stripped); `/app/fn-tunnel-gateway` without the trailing slash redirects 308 to
`/app/fn-tunnel-gateway/`. Pages use relative asset/API URLs so they work both at `/` on
the loopback port and behind the unified-gateway prefix. fnOS handles NAS login
and its app entry is restricted to administrators; TCP port `18081` stays
loopback-only. The fnOS compose mounts `${TRIM_APPDEST}` at `/target:rw` solely
for `app.sock` and re-mounts packaged subdirectories read-only.

## Test

```sh
cd linux
npm install
npm test        # node --test (54 tests)
```

Additional management-tunnel helper tests run from the repository root:

```sh
node --test tests/ssh-management-tunnel.test.mjs
```

## Docker

```sh
cd linux
cp config/config.example.json config/config.json
# make ./config writable by the container node user (UID 1000), then:
docker compose up -d --build
```

`compose.yaml` uses `network_mode: host` because the two-listener design cannot
be expressed with fixed published ports: management must bind only to the
host's `127.0.0.1:18081`, while the external port is chosen at first-run setup
and must bind directly on the host. Host mode does not create a Compose bridge
or subnet and does not publish a fixed service port. The container still runs
read-only with a tmpfs `/tmp`, `cap_drop: ALL`, `no-new-privileges` and a
non-root user (no privileged mode, no Docker socket).

The host's `./config` is mounted read-write into `/app/config` because first-run
setup must persist the private key, external port and allow-list; make
`./config` writable by the container `node` user (UID 1000). The image contains
only `config.example.json` and never a real key. After setup,
`config/config.json` is written with mode `0600`. Ensure ports `18081`
(loopback) and your chosen external port are free on the host, and open/map
only the external port for clients.

For a standalone `linux/` deployment, reset by stopping the container and
removing `config/config.json` (back it up first) before restarting; the setup
page is then served again. For the fnOS app, uninstall/reinstall is the
supported reset.

## Notes and limits

- TLS is expected to terminate at the FN Connect / reverse-proxy entry in
  front of this service; direct plaintext exposure of the external gateway
  port to the internet is not supported. The external gateway listener itself
  speaks plain HTTP/WS and must be placed behind TLS termination if exposed
  beyond a trusted LAN.
- Do not expose management port `18081` directly; it is loopback-only and only
  meant for local/SSH-tunnelled administration. Use the setup page through the
  SSH helper or on the NAS itself.
- The external gateway port is reachable from any interface on the host; it is
  protected by device-token authentication and the explicit ACL, but should
  also be restricted to trusted networks or FN Connect/reverse-proxy mappings.
  Do not open the external port before first-run setup completes.
- UDP is supported as associations (`OPEN` with `transport=1`): every datagram
  carries a SOCKS5-style address header and is checked against `udp_ports`
  per target. Replies are accepted only from a source the client sent to, so
  the gateway never becomes an open relay. An unknown transport gets
  `TRANSPORT_UNSUPPORTED`.
- `CREDIT` is a per-stream byte window in both directions (initial window
  `limits.stream_queue_bytes`; the gateway grants client→gateway credit on
  stream start, and the client returns credit only after its local consumer
  accepts the bytes). DATA beyond the window is held, not sent; UDP datagrams
  are never split. Control frames and other streams are not blocked when one
  stream is paused. Sending side queues are bounded per stream and per device.
- Heartbeat pings every `heartbeat_interval_sec`; one missed pong round is
  tolerated, and a second consecutive missing pong terminates the socket.
- A client `CLOSE` with `streamId = requestId` cancels a pending `OPEN`
  (gateway aborts dialing and releases the pending slot, e.g. `open_timeout`).
- Each WebSocket connection is independent. Reconnecting does not resume an
  earlier stream.
