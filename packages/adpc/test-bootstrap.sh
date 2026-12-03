#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$ROOT/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# 1. Default local-checkout install with NO ADPC_* environment overrides
mkdir -p "$WORK/home-default"
HOME="$WORK/home-default" bash "$REPO_ROOT/install.sh" >/dev/null
[ -L "$WORK/home-default/.local/bin/adpc" ]
ver="$(HOME="$WORK/home-default" "$WORK/home-default/.local/bin/adpc" version)"
[ -n "$ver" ]
HOME="$WORK/home-default" "$WORK/home-default/.local/bin/adpc" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'
HOME="$WORK/home-default" "$WORK/home-default/.local/bin/adpc" setup --check --json | grep -Eq '"check"[[:space:]]*:[[:space:]]*true'
payload_root="$(node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(x.payloadRoot)' "$WORK/home-default/.local/share/adpc/current.json")"
[ -f "$payload_root/integrations/linear-watcher/dist/cli.js" ]

# 2. Release archive install + checksum failure rollback/preservation
npm --prefix "$ROOT" run build >/dev/null
npm --prefix "$REPO_ROOT/integrations/linear-watcher" run build >/dev/null
node "$ROOT/scripts/package.mjs" "$WORK/payload" "$(printf 'a%.0s' {1..40})"
tar -czf "$WORK/adpc.tar.gz" -C "$WORK" payload
sum="$(shasum -a 256 "$WORK/adpc.tar.gz" | awk '{print $1}')"
printf '%s  adpc.tar.gz\n' "$sum" > "$WORK/SHA256SUMS"
printf '{"schemaVersion":1,"version":"0.1.0","identity":"%s","artifact":"adpc.tar.gz","integrity":{"algorithm":"sha256","digest":"%s"}}\n' "$(printf 'a%.0s' {1..40})" "$sum" > "$WORK/release.json"
mkdir -p "$WORK/home"
HOME="$WORK/home" ADPC_ALLOW_LOCAL=1 ADPC_ARCHIVE_URL="file://$WORK/adpc.tar.gz" ADPC_CHECKSUM_URL="file://$WORK/SHA256SUMS" ADPC_RELEASE_MANIFEST_URL="file://$WORK/release.json" bash "$REPO_ROOT/install.sh" >/dev/null
[ -L "$WORK/home/.local/bin/adpc" ]
HOME="$WORK/home" "$WORK/home/.local/bin/adpc" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'

printf 'corrupt  adpc.tar.gz\n' > "$WORK/SHA256SUMS"
if HOME="$WORK/home" ADPC_ALLOW_LOCAL=1 ADPC_ARCHIVE_URL="file://$WORK/adpc.tar.gz" ADPC_CHECKSUM_URL="file://$WORK/SHA256SUMS" ADPC_RELEASE_MANIFEST_URL="file://$WORK/release.json" bash "$REPO_ROOT/install.sh" >/dev/null 2>&1; then
  echo 'checksum failure unexpectedly succeeded' >&2
  exit 1
fi
HOME="$WORK/home" "$WORK/home/.local/bin/adpc" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'

# 3. Falsification: reject recursive output inside source dist (must exit 6)
set +e
node "$ROOT/scripts/package.mjs" "$ROOT/dist/payload-bad" "$(printf 'b%.0s' {1..40})" >/dev/null 2>&1
rc=$?
set -e
[ "$rc" -eq 6 ]

# 4. Falsification: missing watcher runtime must fail packaging with exit 6
mkdir -p "$WORK/broken-repo"
tar -C "$REPO_ROOT" --exclude='.git' --exclude='node_modules' --exclude='projects' --exclude='.project-coordinator' -cf - . | tar -C "$WORK/broken-repo" -xf -
rm -f "$WORK/broken-repo/integrations/linear-watcher/dist/cli.js"
set +e
node "$WORK/broken-repo/packages/adpc/scripts/package.mjs" "$WORK/broken-payload" "$(printf 'c%.0s' {1..40})" >/dev/null 2>&1
rc_missing=$?
set -e
[ "$rc_missing" -eq 6 ]
[ ! -e "$WORK/broken-payload/payload.json" ]
