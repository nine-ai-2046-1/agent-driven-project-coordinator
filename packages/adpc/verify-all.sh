#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
set +e
node "$ROOT/packages/adpc/scripts/verify-lint.mjs" --self-test
rc_self=$?
set -e
[ "$rc_self" -eq 0 ] || { echo "verify-lint self-test crashed ($rc_self)" >&2; exit 8; }
node "$ROOT/packages/adpc/scripts/verify-lint.mjs"
npm --prefix "$ROOT/packages/adpc" run check
npm --prefix "$ROOT/packages/adpc" audit
npm --prefix "$ROOT/integrations/linear-watcher" run check
npm --prefix "$ROOT/integrations/linear-watcher" audit
for script in test-bootstrap.sh test-setup.sh test-monitor.sh test-watcher.sh test-adapter.sh test-full-e2e.sh; do bash "$ROOT/packages/adpc/$script"; done
(cd "$ROOT" && openspec validate --all --strict)
(cd "$ROOT" && bash -n install.sh && bash -n packages/adpc/test-*.sh)
(cd "$ROOT" && ! git grep -nE '^(<{7}|={7}|>{7})( |$)' -- ':!*.lock' ':!packages/adpc/verify-all.sh')
(cd "$ROOT" && git diff --check)
