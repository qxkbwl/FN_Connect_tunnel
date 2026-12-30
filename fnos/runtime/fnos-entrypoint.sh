#!/bin/sh
# Container entrypoint for the fnOS app. Mounted read-only at /app and run as
# the fnOS package user; the only writable path is the config share.
set -eu

# Defaults are the paths inside the gateway container. FN_APP_DIR and
# FN_CONFIG_DIR exist only so the entrypoint can be smoke-tested on a host.
APP_DIR="${FN_APP_DIR:-/app}"
CONFIG_DIR="${FN_CONFIG_DIR:-$APP_DIR/config}"
CONFIG_FILE="$CONFIG_DIR/config.json"
DEFAULT_CONFIG="$APP_DIR/defaults/config.example.json"

if [ ! -d "$CONFIG_DIR" ]; then
  echo "FN Tunnel Gateway: config directory $CONFIG_DIR is not mounted." >&2
  exit 1
fi

if [ ! -f "$CONFIG_FILE" ]; then
  if [ ! -r "$DEFAULT_CONFIG" ]; then
    echo "FN Tunnel Gateway: missing default config template $DEFAULT_CONFIG." >&2
    exit 1
  fi
  echo "FN Tunnel Gateway: creating $CONFIG_FILE from the bundled template (public demo token; replace it before production use)." >&2
  cp "$DEFAULT_CONFIG" "$CONFIG_FILE"
fi

if [ ! -r "$CONFIG_FILE" ]; then
  echo "FN Tunnel Gateway: cannot read $CONFIG_FILE; check the config share ownership and permissions." >&2
  exit 1
fi

# Fail fast with a readable message instead of a restart loop on broken JSON.
if ! node -e "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'))" "$CONFIG_FILE"; then
  echo "FN Tunnel Gateway: $CONFIG_FILE is not valid JSON; fix it in the config share and restart the app." >&2
  exit 1
fi

exec node "$APP_DIR/src/server.js" --config "$CONFIG_FILE"
