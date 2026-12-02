#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT
npm --prefix "$ROOT" run build >/dev/null
node "$ROOT/scripts/package.mjs" "$WORK/payload" "$(printf '9%.0s' {1..40})"
printf 'setInterval(()=>{},1000); process.on("SIGTERM",()=>process.exit(0));\n' > "$WORK/payload/integrations/linear-watcher/dist/cli.js"
node -e 'const fs=require("fs"),c=require("crypto"),p=process.argv[1]; const m=JSON.parse(fs.readFileSync(p,"utf8")); m.files["integrations/linear-watcher/dist/cli.js"]=c.createHash("sha256").update(fs.readFileSync(require("path").join(require("path").dirname(p),"integrations/linear-watcher/dist/cli.js"))).digest("hex"); fs.writeFileSync(p,JSON.stringify(m,null,2)+"\n")' "$WORK/payload/payload.json"
tar -czf "$WORK/adpc.tar.gz" -C "$WORK" payload
sum="$(shasum -a 256 "$WORK/adpc.tar.gz" | awk '{print $1}')"
printf '%s  adpc.tar.gz\n' "$sum" > "$WORK/SHA256SUMS"
printf '{"schemaVersion":1,"version":"0.1.0","identity":"%s","artifact":"adpc.tar.gz","integrity":{"algorithm":"sha256","digest":"%s"}}\n' "$(printf '9%.0s' {1..40})" "$sum" > "$WORK/release.json"
mkdir -p "$WORK/home" "$WORK/p1/.linear" "$WORK/p2/.linear" "$WORK/bin"
printf '{}\n' > "$WORK/p1/.linear/auth.json"; cp "$WORK/p1/.linear/auth.json" "$WORK/p2/.linear/auth.json"
printf '{"version":1,"agents":[]}\n' > "$WORK/p1/agent-registry.json"; cp "$WORK/p1/agent-registry.json" "$WORK/p2/agent-registry.json"
HOME="$WORK/home" ADPC_ALLOW_LOCAL=1 ADPC_ARCHIVE_URL="file://$WORK/adpc.tar.gz" ADPC_CHECKSUM_URL="file://$WORK/SHA256SUMS" ADPC_RELEASE_MANIFEST_URL="file://$WORK/release.json" bash "$ROOT/../../install.sh" >/dev/null
ADPC="$WORK/home/.local/bin/adpc"
HOME="$WORK/home" "$ADPC" doctor --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'
printf '#!/bin/sh\nprintf "opencode full-e2e\\n"\n' > "$WORK/bin/opencode"; chmod 700 "$WORK/bin/opencode"
HOME="$WORK/home" PATH="$WORK/bin:$PATH" "$ADPC" setup --target opencode --json > "$WORK/setup1.json"
manifest_before="$(shasum -a 256 "$WORK/home/.local/state/adpc/setup/opencode.json" | awk '{print $1}')"
HOME="$WORK/home" PATH="$WORK/bin:$PATH" "$ADPC" setup --target opencode --json > "$WORK/setup2.json"
grep -Eq '"status"[[:space:]]*:[[:space:]]*"unchanged"' "$WORK/setup2.json"
[ "$manifest_before" = "$(shasum -a 256 "$WORK/home/.local/state/adpc/setup/opencode.json" | awk '{print $1}')" ]
for project in p1 p2; do
  canonical="$(cd "$WORK/$project" && pwd -P)"; mkdir -p "$WORK/$project/.project-coordinator";
  printf '{"schemaVersion":1,"harness":"opencode","sessionId":"ses_full_e2e_%s","canonicalCwd":"%s","createdAt":"2026-12-02T00:00:00.000Z","updatedAt":"2026-12-02T00:00:00.000Z","status":"inactive"}\n' "$project" "$canonical" > "$WORK/$project/.project-coordinator/adpc-session.json"
done
# Fake existing-session-aware OpenCode for centralized adapter E2E.
cat > "$WORK/bin/opencode" <<EOF
#!/usr/bin/env bash
if [[ "\$1" == session ]]; then cwd="\$(pwd -P)"; id="ses_full_e2e_\$(basename "\$cwd")"; printf '[{"id":"%s","directory":"%s"}]\\n' "\$id" "\$cwd"; exit 0; fi
[[ "\$1" == run && "\$2" == --session ]] || exit 2
EOF
chmod 700 "$WORK/bin/opencode"
(cd "$WORK/p1"; HOME="$WORK/home" PATH="$WORK/bin:$PATH" "$ADPC" pc-start-coordinator opencode --every 1s --json > "$WORK/start1.json")
(cd "$WORK/p1"; HOME="$WORK/home" PATH="$WORK/bin:$PATH" "$ADPC" watcher start --every 1s --json > "$WORK/duplicate.json")
(cd "$WORK/p2"; HOME="$WORK/home" PATH="$WORK/bin:$PATH" "$ADPC" pc-start-coordinator opencode --every 1s --json > "$WORK/start2.json")
HOME="$WORK/home" "$ADPC" watchers list --json > "$WORK/list.json"
[ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).watchers.length)' "$WORK/list.json")" = 2 ]
grep -q '+08:00' "$WORK/list.json"
(cd "$WORK/p1"; HOME="$WORK/home" PATH="$WORK/bin:$PATH" "$ADPC" pc-stop-coordinator opencode --force --json > "$WORK/stop1.json")
(cd "$WORK/p2"; HOME="$WORK/home" PATH="$WORK/bin:$PATH" "$ADPC" watcher restart --every 1s --force --json > "$WORK/restart2.json")
(cd "$WORK/p2"; HOME="$WORK/home" PATH="$WORK/bin:$PATH" "$ADPC" watcher stop --force --json > "$WORK/stop2.json")
cmp "$WORK/p1/agent-registry.json" <(printf '{"version":1,"agents":[]}\n'); cmp "$WORK/p2/agent-registry.json" <(printf '{"version":1,"agents":[]}\n')
node -e 'for (const f of process.argv.slice(1)) { const x=JSON.parse(require("fs").readFileSync(f)); if(x.ok===false) process.exit(1) }' "$WORK/start1.json" "$WORK/start2.json" "$WORK/list.json" "$WORK/stop1.json" "$WORK/restart2.json" "$WORK/stop2.json"
