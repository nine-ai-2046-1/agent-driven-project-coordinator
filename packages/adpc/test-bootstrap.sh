#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
node "$ROOT/scripts/package.mjs" "$WORK/payload" "$(printf 'a%.0s' {1..40})"
tar -czf "$WORK/adpc.tar.gz" -C "$WORK" payload
sum="$(shasum -a 256 "$WORK/adpc.tar.gz" | awk '{print $1}')"
printf '%s  adpc.tar.gz\n' "$sum" > "$WORK/SHA256SUMS"
printf '{"schemaVersion":1,"version":"0.1.0","identity":"%s","artifact":"adpc.tar.gz","integrity":{"algorithm":"sha256","digest":"%s"}}\n' "$(printf 'a%.0s' {1..40})" "$sum" > "$WORK/release.json"
mkdir -p "$WORK/home"
HOME="$WORK/home" ADPC_ALLOW_LOCAL=1 ADPC_ARCHIVE_URL="file://$WORK/adpc.tar.gz" ADPC_CHECKSUM_URL="file://$WORK/SHA256SUMS" ADPC_RELEASE_MANIFEST_URL="file://$WORK/release.json" bash "$ROOT/../../install.sh"
[ -L "$WORK/home/.local/bin/adpc" ]
HOME="$WORK/home" "$WORK/home/.local/bin/adpc" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'
printf 'corrupt  adpc.tar.gz\n' > "$WORK/SHA256SUMS"
if HOME="$WORK/home" ADPC_ALLOW_LOCAL=1 ADPC_ARCHIVE_URL="file://$WORK/adpc.tar.gz" ADPC_CHECKSUM_URL="file://$WORK/SHA256SUMS" ADPC_RELEASE_MANIFEST_URL="file://$WORK/release.json" bash "$ROOT/../../install.sh" >/dev/null 2>&1; then
  echo 'checksum failure unexpectedly succeeded' >&2
  exit 1
fi
HOME="$WORK/home" "$WORK/home/.local/bin/adpc" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'
if HOME="$WORK/home" ADPC_REF=main bash "$ROOT/../../install.sh" >/dev/null 2>&1; then
  echo 'mutable ref unexpectedly succeeded' >&2
  exit 1
fi
