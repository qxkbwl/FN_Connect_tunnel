# FN Tunnel Gateway (Linux server)

Node.js gateway for the FN Connect HTTPS/WS tunnel. It is the passive side of
the tunnel: it accepts an authenticated WebSocket from a Windows or Android
client, checks the target against a per-device ACL, dials the LAN TCP service
and multiplexes many streams over the single WebSocket.

The wire protocol is specified in [`../docs/PROTOCOL.md`](../docs/PROTOCOL.md)
(binary frames, big-endian integers). Keep both ends byte-compatible.

## Requirements

- Node.js >= 20 (the container uses `node:20-alpine`)
- One runtime dependency: [`ws`](https://www.npmjs.com/package/ws) 8.x

## Layout

```
linux/
  src/
    server.js     HTTP entry + process wiring
    wsHandler.js  WebSocket upgrade, auth, streams, TCP bridging, backpressure
    protocol.js   message encode/decode
    acl.js        target allow-list and unsafe-address filtering
    config.js     config loading and defaults
    logger.js     structured JSON logging
  web/index.html  static landing page (no internal topology)
  config/config.example.json  tracked template; copy to config.json locally
  config/config.json          private runtime config (gitignored, not in image)
  test/            node:test unit tests
  Dockerfile
  compose.yaml
```

## Configure

The public repository does not include a usable `config/config.json`: that
file contains private device tokens and is gitignored. Start from the tracked
template and create one unique token per client device:

```sh
cp config/config.example.json config/config.json
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Edit `config/config.json` to replace both placeholder tokens, set distinct
`device_id` values for Windows and Android, and narrow `allowed_targets` to the
LAN ranges and ports you actually need. Do not reuse example placeholders or a
shared public token in production.

Key fields:

| Field | Meaning |
| --- | --- |
| `listen` | `"host:port"` (default `0.0.0.0:18081`) |
| `path` | WebSocket path (default `/wisp/`) |
| `authorization.required` | Require a device token on upgrade |
| `authorization.devices[]` | `{ device_id, token }`; one token per device |
| `policy.allowed_targets[]` | `{ ip | cidr, tcp_ports: [..] | "all", udp_ports: [..] | "all" }`; default deny (omitted ports = none) |
| `policy.allow_unsafe_targets` | Opt-in to loopback/link-local/metadata (default `false`) |
| `policy.allowed_origins[]` | Browser origins allowed on upgrade (empty = reject any `Origin`) |
| `policy.require_origin` | Reject upgrades without an `Origin` header |
| `policy.dial_timeout_sec` | TCP dial + DNS timeout |
| `policy.limits.*` | Stream/connection caps, queue bytes, heartbeat |
| `logging.level` | `debug`, `info`, `warn`, `error` |

Tokens are read from `?token=<deviceToken>` on the upgrade URL or from an
`Authorization: Bearer <token>` header. They are never logged.

### Access control

- Default deny: a target must match an allow-list entry by address range and
  TCP port.
- Loopback, link-local, cloud metadata (`169.254.169.254`), multicast,
  broadcast, unspecified and reserved addresses are rejected even if listed,
  unless `allow_unsafe_targets` is explicitly enabled.
- Hostnames are resolved once, every resolved address is checked, and the
  gateway dials the validated IP (not the name) to avoid DNS rebinding.

For a local smoke test you can allow loopback explicitly:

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

- `GET /` - static landing page
- `GET /healthz` - `{"status":"ok"}`
- `GET /readyz` - `{"status":"ready"}`
- `GET /wisp/` - WebSocket upgrade (after auth, device authorization and origin checks)

## Test

```sh
cd linux
npm install
npm test        # node --test
```

## Docker

```sh
cd linux
cp config/config.example.json config/config.json
# Edit config/config.json first, then use your NAS LAN IP:
NAS_LAN_IP=192.168.1.10 docker compose up -d --build
```

`compose.yaml` runs the container read-only with a tmpfs `/tmp`, `cap_drop: ALL`
and `no-new-privileges`. The host's `./config/config.json` is mounted read-only
into `/app/config`; the image contains only `config.example.json` and never a
real token. No privileged mode, Docker socket or host networking is used.

## Notes and limits

- TLS is expected to terminate at the FN Connect / reverse-proxy entry in
  front of this service; direct plaintext exposure to the internet is not
  supported.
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
