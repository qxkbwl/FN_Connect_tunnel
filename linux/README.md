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

## Layout

```
linux/
  src/
    server.js     HTTP entry, first-run security setup API + process wiring
    wsHandler.js  WebSocket upgrade, auth, streams, TCP bridging, backpressure
    protocol.js   message encode/decode
    acl.js        target allow-list and unsafe-address filtering
    config.js     config loading, token validation and defaults
    logger.js     structured JSON logging
  web/setup.html, web/setup.js  first-run security setup page (only before setup)
  web/index.html, web/index.js  locked status/landing page (no secret settings)
  config/config.example.json  tracked safe template; copy to config.json locally
  config/config.json          private runtime config (gitignored, not in image)
  test/            node:test unit/integration tests
  Dockerfile
  compose.yaml
```

## Configure and first-run security setup

The public repository does not include a usable `config/config.json`: that
file contains the private device key and ACL and is gitignored. Start from the
tracked template:

```sh
cp config/config.example.json config/config.json
```

The template ships with `authorization.devices=[]` and `policy.allowed_targets=[]`:
there is **no default token** and **no network target is allowed** until an
administrator completes first-run setup. Old public demo tokens are rejected by
the config loader; device tokens must be at least 16 characters.

Start the gateway and open `http://<NAS LAN IP>:18081/` in a browser. The
first-run setup page lets you:

1. set a private device key (>=16 chars; leave blank to auto-generate a random
   32-byte key, or click the generate button), or supply your own strong random
   key; public demo values are rejected;
2. explicitly list the allowed target ranges (IP/CIDR) and TCP/UDP ports
   (`80,443` or `all`; blank = deny that protocol). Leaving both blank denies
   all internal targets; `0.0.0.0/0` and `::/0` are rejected;
3. submit once. The key is shown only this once, is written to `config.json`
   (mode `0600`) together with the explicit allow-list and `setup.completed=true`,
   takes effect immediately without a restart, and the web page is **locked**
   (no key/ACL settings are shown again; later `POST /api/setup` returns
   `409 already_setup`).

The setup page also warns that gateway port `18081` must be opened/mapped only
through FN Connect / a controlled firewall path and must not be exposed
directly to the internet; do not open the port before first setup completes.
To change the key/ACL later, edit `config/config.json` as root over SSH and
restart the gateway (or back up and remove `config.json` to re-enter setup).

The template `listen` remains `0.0.0.0:18081` because Docker port mapping needs
the in-container listener; host exposure is controlled by Compose
(`${NAS_LAN_IP:-127.0.0.1}:18081`). For a standalone reverse-proxy deployment
you may set `listen` to `127.0.0.1:18081` to limit the listening address.

Key fields:

| Field | Meaning |
| --- | --- |
| `listen` | `"host:port"` (default `0.0.0.0:18081`) |
| `path` | WebSocket path (default `/wisp/`) |
| `authorization.required` | Require a device token on upgrade (empty devices = first-run setup required) |
| `authorization.devices[]` | `{ device_id, token }`; empty in the template; each token >= 16 chars, retired public demo token rejected |
| `policy.allowed_targets[]` | `{ ip | cidr, tcp_ports: [..] | "all", udp_ports: [..] | "all" }`; empty by default = deny every target (omitted ports = none) |
| `policy.allow_unsafe_targets` | Opt-in to loopback/link-local/metadata (default `false`) |
| `policy.allowed_origins[]` | Browser origins allowed on upgrade (empty = reject any `Origin`) |
| `policy.require_origin` | Reject upgrades without an `Origin` header |
| `policy.dial_timeout_sec` | TCP dial + DNS timeout |
| `policy.limits.*` | Stream/connection caps, queue bytes, heartbeat |
| `logging.level` | `debug`, `info`, `warn`, `error` |

Tokens are read from `?token=<deviceToken>` on the upgrade URL or from an
`Authorization: Bearer <token>` header. They are never logged. Existing configs
with valid private tokens (not the retired public value) keep working and are
treated as already initialized; those users see the locked status page instead
of first-run setup.

First-run state: `/readyz` returns `503 {"status":"setup_required"}`, `/` serves
the setup page and every WebSocket upgrade is rejected (no device tokens exist).
Once setup completes (or when an existing config already has valid private
tokens), `/readyz` returns `{"status":"ready"}` and `/` serves the locked status
page.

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

Endpoints:

- `GET /` - first-run setup page when uninitialized; locked status page otherwise
- `GET /setup.js`, `GET /index.js` - static page scripts (CSP `script-src 'self'`)
- `POST /api/setup` - one-time first-run setup (JSON: `token`, `targets`,
  `tcpPorts`, `udpPorts`); `409 already_setup` after completion
- `GET /healthz` - `{"status":"ok"}`
- `GET /readyz` - `{"status":"ready"}`; `503 {"status":"setup_required"}` before setup
- `GET /wisp/` - WebSocket upgrade (after auth, device authorization and origin checks)

## Test

```sh
cd linux
npm install
npm test        # node --test (51 tests)
```

## Docker

```sh
cd linux
cp config/config.example.json config/config.json
# make ./config writable by container node user (UID 1000), then:
NAS_LAN_IP=192.168.1.10 docker compose up -d --build
```

`compose.yaml` runs the container read-only with a tmpfs `/tmp`, `cap_drop: ALL`
and `no-new-privileges`. The host's `./config` is mounted read-write into
`/app/config` because first-run setup must persist the private key and
allow-list; make `./config` writable by the container `node` user (UID 1000).
The image contains only `config.example.json` and never a real key. No
privileged mode, Docker socket or host networking is used. After setup,
`config/config.json` is written with mode `0600`.

The Compose port mapping binds `${NAS_LAN_IP:-127.0.0.1}:18081`; do not expose
`18081` directly to the internet. After first setup, edit `config/config.json`
as root over SSH and restart the container to change keys/targets.

## Notes and limits

- TLS is expected to terminate at the FN Connect / reverse-proxy entry in
  front of this service; direct plaintext exposure to the internet is not
  supported.
- Do not expose port `18081` directly to the public internet. The setup page
  displays an explicit risk warning; keep the host port reachable only via
  FN Connect quick access / controlled firewall rules, and complete first-run
  setup before opening it.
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
