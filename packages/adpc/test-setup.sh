#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
npm --prefix "$ROOT" run build >/dev/null
node "$ROOT/scripts/package.mjs" "$WORK/payload" "$(printf 'e%.0s' {1..40})"
mkdir -p "$WORK/bin" "$WORK/home"
printf '#!/bin/sh\nprintf "opencode e2e-1\\n"\n' > "$WORK/bin/opencode"
chmod 700 "$WORK/bin/opencode"
# verify-lint:allow MOCK_ONLY_ACCEPTANCE
HOME="$WORK/home" PATH="$WORK/bin:$PATH" node "$ROOT/dist/cli.js" setup --payload "$WORK/ignored" --check >/dev/null 2>&1 && { echo 'setup incorrectly accepted payload option' >&2; exit 1; }
mkdir -p "$WORK/home/.local/share/adpc" "$WORK/home/.local/state/adpc"
printf '{"schemaVersion":1,"activeVersion":"0.1.0","activeIdentity":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","payloadRoot":"%s","integrity":{"algorithm":"sha256","digest":"%s"}}\n' "$WORK/payload" "$(printf '0%.0s' {1..64})" > "$WORK/home/.local/share/adpc/current.json"
# verify-lint:allow MOCK_ONLY_ACCEPTANCE
HOME="$WORK/home" PATH="$WORK/bin:$PATH" node "$ROOT/dist/cli.js" setup --check --json > "$WORK/check.json"
grep -Eq '"status"[[:space:]]*:[[:space:]]*"changed"' "$WORK/check.json"
[ ! -e "$WORK/home/.config/opencode/agents/project-coordinator.md" ]
# verify-lint:allow MOCK_ONLY_ACCEPTANCE
HOME="$WORK/home" PATH="$WORK/bin:$PATH" node "$ROOT/dist/cli.js" setup --target opencode --json > "$WORK/setup.json"
[ -f "$WORK/home/.project-coordinator/COORDINATOR.md" ]
[ -f "$WORK/home/.config/opencode/agents/project-coordinator.md" ]
[ -f "$WORK/home/.config/opencode/skills/pc-start-coordinator/SKILL.md" ]
[ -f "$WORK/home/.local/state/adpc/setup/opencode.json" ]
# verify-lint:allow MOCK_ONLY_ACCEPTANCE
HOME="$WORK/home" PATH="$WORK/bin:$PATH" node "$ROOT/dist/cli.js" setup --target opencode --json > "$WORK/repeat.json"
grep -Eq '"status"[[:space:]]*:[[:space:]]*"unchanged"' "$WORK/repeat.json"
