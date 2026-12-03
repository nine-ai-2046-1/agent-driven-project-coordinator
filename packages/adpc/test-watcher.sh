#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
PIDS=()
cleanup() { for pid in "${PIDS[@]:-}"; do kill "$pid" 2>/dev/null || true; done; rm -rf "$WORK"; }
trap cleanup EXIT
npm --prefix "$ROOT" run build >/dev/null
node "$ROOT/scripts/package.mjs" "$WORK/payload" "$(printf 'f%.0s' {1..40})"
mkdir -p "$WORK/bin" "$WORK/home" "$WORK/project-a/.linear" "$WORK/project-b/.linear"
printf '{}\n' > "$WORK/project-a/.linear/auth.json"; printf '{}\n' > "$WORK/project-b/.linear/auth.json"
printf '{"version":1,"workspace":"%s","agents":[]}\n' "$WORK/project-a" > "$WORK/project-a/agent-registry.json"
printf '{"version":1,"workspace":"%s","agents":[]}\n' "$WORK/project-b" > "$WORK/project-b/agent-registry.json"
mkdir -p "$WORK/home/.local/share/adpc" "$WORK/home/.local/state/adpc"
printf '{"schemaVersion":1,"activeVersion":"0.1.0","activeIdentity":"ffffffffffffffffffffffffffffffffffffffff","payloadRoot":"%s","integrity":{"algorithm":"sha256","digest":"%s"}}\n' "$WORK/payload" "$(printf '0%.0s' {1..64})" > "$WORK/home/.local/share/adpc/current.json"
# Run the real packaged watcher engine against an offline linear stub so auth/poll loops stay alive without network.
# verify-lint:allow MOCK_ONLY_ACCEPTANCE
cat > "$WORK/bin/linear" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "auth" ]; then printf '{"ok":true,"data":{"authenticated":true}}\n'; exit 0; fi
if [ "$1" = "me" ]; then printf '{"id":"u_bot","name":"test-bot"}\n'; exit 0; fi
if [ "$1" = "issue" ] && [ "$2" = "list" ]; then printf '{"issues":[],"pageInfo":{"hasNextPage":false}}\n'; exit 0; fi
printf '{"ok":true,"data":{}}\n'
EOF
chmod 700 "$WORK/bin/linear"
# verify-lint:allow MOCK_ONLY_ACCEPTANCE
run_adpc() { HOME="$WORK/home" PATH="$WORK/bin:$PATH" node "$ROOT/dist/cli.js" "$@"; }
cd "$WORK/project-a"; run_adpc watcher start --every 1s --json > "$WORK/a1.json"; run_adpc watcher start --every 1s --json > "$WORK/a2.json"
grep -Eq '"changed"[[:space:]]*:[[:space:]]*true' "$WORK/a1.json"
grep -Eq '"changed"[[:space:]]*:[[:space:]]*false' "$WORK/a2.json"
cd "$WORK/project-b"; run_adpc watcher start --every 1s --json > "$WORK/b1.json"
run_adpc watchers list --json > "$WORK/list.json"
[ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).watchers.length)' "$WORK/list.json")" = 2 ]
cd "$WORK/project-a"; run_adpc watcher stop --grace 2000 --force --json > "$WORK/stop.json"
cd "$WORK/project-b"; run_adpc watcher stop --grace 2000 --force --json >/dev/null
cmp "$WORK/project-a/agent-registry.json" <(printf '{"version":1,"workspace":"%s","agents":[]}\n' "$WORK/project-a")
cmp "$WORK/project-b/agent-registry.json" <(printf '{"version":1,"workspace":"%s","agents":[]}\n' "$WORK/project-b")
