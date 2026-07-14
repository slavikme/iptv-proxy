#!/bin/sh
set -e

# Runtime identity (linuxserver-style). GUID is accepted as an alias for PGID.
PUID="${PUID:-1000}"
PGID="${PGID:-${GUID:-1000}}"

DATA_DIR="${IPTV_DATA_DIR:-/data}"
mkdir -p "$DATA_DIR"

# Default command is "serve". Any other args are passed to the CLI.
if [ "$#" -eq 0 ]; then
  set -- serve
fi

run_app() {
  exec node /app/bin/iptv-proxy.js "$@"
}

# If the image/container is already non-root (e.g. docker --user), do not try to change uid.
if [ "$(id -u)" -ne 0 ]; then
  run_app "$@"
fi

# Root: fix data ownership for the target user, then drop privileges.
chown -R "${PUID}:${PGID}" "$DATA_DIR" || true

exec su-exec "${PUID}:${PGID}" node /app/bin/iptv-proxy.js "$@"
