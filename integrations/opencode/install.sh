#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"

TARGET="opencode"
pc_ensure_home
: > "$(pc_manifest "${TARGET}")"

pc_info "Installing OpenCode customizations"

pc_copy "${TARGET}" \
  "${PC_SRC_ROOT}/shared/agents/project-coordinator.md" \
  "${HOME}/.config/opencode/agents/project-coordinator.md"

for skill in $(pc_skill_names); do
  pc_copy "${TARGET}" \
    "${PC_SRC_ROOT}/shared/skills/${skill}/SKILL.md" \
    "${HOME}/.config/opencode/skills/${skill}/SKILL.md"
done

for cmd in $(pc_command_names); do
  pc_copy "${TARGET}" \
    "${PC_SRC_ROOT}/shared/commands/${cmd}" \
    "${HOME}/.config/opencode/commands/${cmd}"
done

pc_info "OpenCode install complete"
