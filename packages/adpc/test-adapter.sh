#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/home/.local/share/adpc" "$WORK/home/.local/state/adpc"
printf '{"schemaVersion":1,"activeVersion":"0.1.0","activeIdentity":"1234567890123456789012345678901234567890","payloadRoot":"%s","integrity":{"algorithm":"sha256","digest":"%s"}}\n' "$WORK" "$(printf '0%.0s' {1..64})" > "$WORK/home/.local/share/adpc/current.json"
set +e
HOME="$WORK/home" node "$ROOT/dist/cli.js" pc-start-coordinator cursor >"$WORK/out" 2>&1
code=$?
set -e
[ "$code" = 3 ]
grep -q 'UNSUPPORTED_CAPABILITY' "$WORK/out"
[ ! -e "$WORK/home/agent-registry.json" ]
