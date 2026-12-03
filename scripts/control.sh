#!/bin/sh
set -eu
base="/Library/Application Support/RingONVIF"
if [ "${1:-}" = auth ]; then
  exec "$base/current/runtime/bin/node" "$base/current/dist/ring/ring-auth-cli.js"
fi
exec "$base/current/runtime/bin/node" "$base/current/dist/index.js" --state "$base/state" "$@"
