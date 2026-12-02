#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -f "${ROOT}/dist/cli.js" ]; then
  echo "linear-watcher is not built; run npm --prefix '${ROOT}' run build" >&2
  exit 2
fi
exec node "${ROOT}/dist/cli.js" "$@"
