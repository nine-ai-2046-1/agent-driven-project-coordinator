#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$ROOT/../.." && pwd)"
FIXTURE="$REPO_ROOT/test/fixtures/transcripts/linear/0.1.0/project-get-P-NIN-24.stdout.json"
[ -f "$FIXTURE" ] || { echo "missing golden fixture: $FIXTURE" >&2; exit 8; }

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
npm --prefix "$ROOT" run build >/dev/null
npm --prefix "$REPO_ROOT/integrations/linear-watcher" run build >/dev/null
mkdir -p "$WORK/bin" "$WORK/home/.local/share/adpc/versions" "$WORK/project/.linear"
node "$ROOT/scripts/package.mjs" "$WORK/home/.local/share/adpc/versions/test" test-commit
printf '{"schemaVersion":1,"activeVersion":"0.1.0","activeIdentity":"test-commit","payloadRoot":"%s","integrity":{"algorithm":"sha256","digest":"%s"}}\n' "$WORK/home/.local/share/adpc/versions/test" "$(printf '0%.0s' {1..64})" > "$WORK/home/.local/share/adpc/current.json"
printf '{}\n' > "$WORK/project/.linear/auth.json"
# verify-lint:allow MOCK_ONLY_ACCEPTANCE
cat > "$WORK/bin/linear" <<EOF
#!/usr/bin/env bash
if [[ "\$1" == auth ]]; then printf '{"ok":true,"data":{"authenticated":true}}\n'; exit 0; fi
if [[ "\$1" == me ]]; then printf '{"id":"u_bot","name":"test-bot"}\n'; exit 0; fi
if [[ "\$1" == project && "\$2" == get ]]; then
  case "\$3" in 24|P-NIN-24) cat "$FIXTURE"; exit 0;; *) exit 4;; esac
fi
exit 2
EOF
chmod 700 "$WORK/bin/linear"
# verify-lint:allow MOCK_ONLY_ACCEPTANCE
run() { HOME="$WORK/home" XDG_CONFIG_HOME="$WORK/home/.config" PATH="$WORK/bin:$PATH" node "$ROOT/dist/cli.js" "$@"; }
(cd "$WORK/project"; run setup --agent-monitor 24 --json > "$WORK/setup-short.json")
node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1])); if(x.agentMonitor.projectId!=="P-NIN-24"||x.agentMonitor.providerProjectId!=="c4edb311-f863-4ac9-a1d6-09af2cd916f1") process.exit(1)' "$WORK/setup-short.json"
before="$(shasum -a 256 "$WORK/home/.config/adpc/config.json" | awk '{print $1}')"
if (cd "$WORK/project"; run setup --agent-monitor 999 --json >/dev/null 2>&1); then echo 'invalid monitor unexpectedly succeeded' >&2; exit 1; fi
[ "$before" = "$(shasum -a 256 "$WORK/home/.config/adpc/config.json" | awk '{print $1}')" ]
(cd "$WORK/project"; run setup --agent-monitor P-NIN-24 --json > "$WORK/setup-full.json")
node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1])); if(x.agentMonitor.providerProjectId!=="c4edb311-f863-4ac9-a1d6-09af2cd916f1") process.exit(1)' "$WORK/setup-full.json"
