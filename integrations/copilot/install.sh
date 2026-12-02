#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"

TARGET="copilot"
pc_ensure_home
: > "$(pc_manifest "${TARGET}")"

pc_info "Installing VS Code Copilot customizations"

# Generate a Copilot-format agent from the shared OpenCode agent body.
src_agent="${PC_SRC_ROOT}/shared/agents/project-coordinator.md"
tmp_agent="${PC_HOME}/.copilot-project-coordinator.agent.md"
{
  printf -- '---\n'
  printf -- 'name: project-coordinator\n'
  printf -- 'description: Long-lived project worker spawned by the coordinator dispatcher.\n'
  printf -- 'target: github-copilot\n'
  printf -- "tools: ['*']\n"
  printf -- '---\n'
  awk 'BEGIN { f=0 } /^---$/ { f++; next } f >= 2 { print }' "${src_agent}"
} > "${tmp_agent}"
pc_copy "${TARGET}" "${tmp_agent}" "${HOME}/.copilot/agents/project-coordinator.agent.md"
rm -f "${tmp_agent}"

for skill in $(pc_skill_names); do
  pc_copy "${TARGET}" \
    "${PC_SRC_ROOT}/shared/skills/${skill}/SKILL.md" \
    "${HOME}/.copilot/skills/${skill}/SKILL.md"
done

pc_info "Copilot install complete"
