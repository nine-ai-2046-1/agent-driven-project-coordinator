#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"

TARGET="cursor"
pc_ensure_home
: > "$(pc_manifest "${TARGET}")"

pc_info "Installing Cursor customizations"

for skill in $(pc_skill_names); do
  pc_copy "${TARGET}" \
    "${PC_SRC_ROOT}/shared/skills/${skill}/SKILL.md" \
    "${HOME}/.cursor/skills/${skill}/SKILL.md"
done

# Optional user-level rule for discoverability. Skill names are the portable part.
tmp_rule="${PC_HOME}/.cursor-project-coordinator.mdc"
cat > "${tmp_rule}" <<'EOF'
---
description: Project Coordinator dispatcher protocol
alwaysApply: false
---

When a message is shaped like `{TYPE} [ID]`, load the `pc-start-coordinator` skill if the dispatcher role is not active, then follow the protocol in `~/.project-coordinator/COORDINATOR.md`.
EOF
pc_copy "${TARGET}" "${tmp_rule}" "${HOME}/.cursor/rules/project-coordinator.mdc"
rm -f "${tmp_rule}"

pc_info "Cursor install complete. Confirm rule location for your Cursor version with --check."
