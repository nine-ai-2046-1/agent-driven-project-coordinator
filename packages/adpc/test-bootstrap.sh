#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$ROOT/../.." && pwd)"
WORK="$(mktemp -d)"
WT_DIR=""
cleanup() {
  if [ -n "$WT_DIR" ] && [ -d "$WT_DIR" ]; then
    git -C "$REPO_ROOT" worktree remove --force "$WT_DIR" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse --verify HEAD)"

# 1. Default local-checkout install with NO ADPC_* environment overrides
echo "[1/6] default clean-HOME install"
mkdir -p "$WORK/home-default"
HOME="$WORK/home-default" bash "$REPO_ROOT/install.sh"
[ -L "$WORK/home-default/.local/bin/adpc" ]
ver="$(HOME="$WORK/home-default" "$WORK/home-default/.local/bin/adpc" version)"
echo "adpc version=$ver"
[ -n "$ver" ]
HOME="$WORK/home-default" "$WORK/home-default/.local/bin/adpc" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'
HOME="$WORK/home-default" "$WORK/home-default/.local/bin/adpc" setup --check --json | grep -Eq '"check"[[:space:]]*:[[:space:]]*true'
payload_root="$(node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(x.payloadRoot)' "$WORK/home-default/.local/share/adpc/current.json")"
[ -f "$payload_root/integrations/linear-watcher/dist/cli.js" ]

# 2. Explicit ADPC_REF=<HEAD_SHA> inside local checkout
echo "[2/6] explicit ADPC_REF=$HEAD_SHA"
mkdir -p "$WORK/home-ref"
HOME="$WORK/home-ref" ADPC_REF="$HEAD_SHA" bash "$REPO_ROOT/install.sh" >/dev/null
HOME="$WORK/home-ref" "$WORK/home-ref/.local/bin/adpc" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'

# 3. Detached git worktree install (.git is a file, not a directory)
echo "[3/6] detached git worktree install"
WT_DIR="$WORK/wt"
git -C "$REPO_ROOT" worktree add --detach "$WT_DIR" HEAD >/dev/null 2>&1
mkdir -p "$WORK/home-wt"
HOME="$WORK/home-wt" bash "$WT_DIR/install.sh" >/dev/null
HOME="$WORK/home-wt" "$WORK/home-wt/.local/bin/adpc" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'

# 4. Release archive install, upgrade, uninstall (preserving workspace state), and checksum failure
echo "[4/6] release archive, upgrade, checksum fail, uninstall"
npm --prefix "$ROOT" ci --no-audit --no-fund >/dev/null 2>&1 || true
npm --prefix "$ROOT" run build >/dev/null
npm --prefix "$REPO_ROOT/integrations/linear-watcher" ci --no-audit --no-fund >/dev/null 2>&1 || true
npm --prefix "$REPO_ROOT/integrations/linear-watcher" run build >/dev/null
node "$ROOT/scripts/package.mjs" "$WORK/payload" "$(printf 'a%.0s' {1..40})"
tar -czf "$WORK/adpc.tar.gz" -C "$WORK" payload
sum="$(shasum -a 256 "$WORK/adpc.tar.gz" | awk '{print $1}')"
printf '%s  adpc.tar.gz\n' "$sum" > "$WORK/SHA256SUMS"
printf '{"schemaVersion":1,"version":"0.1.0","identity":"%s","artifact":"adpc.tar.gz","integrity":{"algorithm":"sha256","digest":"%s"}}\n' "$(printf 'a%.0s' {1..40})" "$sum" > "$WORK/release.json"
mkdir -p "$WORK/home" "$WORK/ws/projects/p1" "$WORK/ws/.project-coordinator"
printf '{"version":1,"agents":[]}\n' > "$WORK/ws/agent-registry.json"
HOME="$WORK/home" ADPC_ALLOW_LOCAL=1 ADPC_ARCHIVE_URL="file://$WORK/adpc.tar.gz" ADPC_CHECKSUM_URL="file://$WORK/SHA256SUMS" ADPC_RELEASE_MANIFEST_URL="file://$WORK/release.json" bash "$REPO_ROOT/install.sh" >/dev/null

# Upgrade to new identity
node "$ROOT/scripts/package.mjs" "$WORK/payload-v2" "$(printf 'e%.0s' {1..40})"
before_id="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).activeIdentity)' "$WORK/home/.local/share/adpc/current.json")"
HOME="$WORK/home" "$WORK/home/.local/bin/adpc" upgrade --payload "$WORK/payload-v2" --source release >/dev/null
after_id="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).activeIdentity)' "$WORK/home/.local/share/adpc/current.json")"
[ "$before_id" != "$after_id" ]
HOME="$WORK/home" "$WORK/home/.local/bin/adpc" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'

# Checksum corruption preserves active installation
printf 'corrupt  adpc.tar.gz\n' > "$WORK/SHA256SUMS"
if HOME="$WORK/home" ADPC_ALLOW_LOCAL=1 ADPC_ARCHIVE_URL="file://$WORK/adpc.tar.gz" ADPC_CHECKSUM_URL="file://$WORK/SHA256SUMS" ADPC_RELEASE_MANIFEST_URL="file://$WORK/release.json" bash "$REPO_ROOT/install.sh" >/dev/null 2>&1; then
  echo 'checksum failure unexpectedly succeeded' >&2
  exit 1
fi
HOME="$WORK/home" "$WORK/home/.local/bin/adpc" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'

# Uninstall preserves workspace state
(cd "$WORK/ws" && HOME="$WORK/home" "$WORK/home/.local/bin/adpc" uninstall >/dev/null)
[ ! -e "$WORK/home/.local/bin/adpc" ]
[ -d "$WORK/ws/projects/p1" ]
[ -d "$WORK/ws/.project-coordinator" ]
[ -f "$WORK/ws/agent-registry.json" ]

# 5. Falsification: reject recursive output inside source dist even via /tmp symlink (must exit 6)
echo "[5/6] falsification: /tmp symlink recursive dist output"
ln -sfn "$ROOT" "$WORK/root-symlink"
set +e
node "$ROOT/scripts/package.mjs" "$WORK/root-symlink/dist/payload-bad" "$(printf 'b%.0s' {1..40})" >/dev/null 2>&1
rc=$?
set -e
[ "$rc" -eq 6 ]

# 6. Falsification: missing watcher runtime must fail packaging with exit 6
echo "[6/6] falsification: missing watcher runtime"
mkdir -p "$WORK/broken-repo"
tar -C "$REPO_ROOT" --exclude='.git' --exclude='node_modules' --exclude='projects' --exclude='.project-coordinator' -cf - . | tar -C "$WORK/broken-repo" -xf -
rm -f "$WORK/broken-repo/integrations/linear-watcher/dist/cli.js"
set +e
node "$WORK/broken-repo/packages/adpc/scripts/package.mjs" "$WORK/broken-payload" "$(printf 'c%.0s' {1..40})" >/dev/null 2>&1
rc_missing=$?
set -e
[ "$rc_missing" -eq 6 ]
[ ! -e "$WORK/broken-payload/payload.json" ]
echo "test-bootstrap.sh PASS (rc_symlink=$rc rc_missing=$rc_missing)"
