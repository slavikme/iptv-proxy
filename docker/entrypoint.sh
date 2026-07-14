#!/bin/sh
set -e

# Default command is "serve". Any other args are passed to the CLI.
if [ "$#" -eq 0 ]; then
  set -- serve
fi

exec node /app/bin/iptv-proxy.js "$@"
