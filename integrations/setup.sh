#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

MODE="install"
TARGETS=()
PC_FORCE=0

usage() {
  cat <<'EOF'
Usage: integrations/setup.sh [options]

Options:
  --all              Install all harnesses (default)
  --target <name>    Install one harness: opencode | copilot | cursor
  --check            Report installed files; change nothing
  --uninstall        Remove files recorded in the install manifests
  --force            Overwrite existing files without backup
  -h, --help         Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --all) TARGETS=(opencode copilot cursor) ;;
    --target)
      shift
      [ "$#" -gt 0 ] || { pc_err "--target needs a name"; exit 2; }
      TARGETS+=("$1")
      ;;
    --check) MODE="check" ;;
    --uninstall) MODE="uninstall" ;;
    --force) PC_FORCE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) pc_err "unknown option: $1"; usage; exit 2 ;;
  esac
  shift
done

export PC_FORCE

if [ "${#TARGETS[@]}" -eq 0 ]; then
  TARGETS=(opencode copilot cursor)
fi

for t in "${TARGETS[@]}"; do
  case "${t}" in
    opencode|copilot|cursor) ;;
    *) pc_err "unknown target: ${t}"; exit 2 ;;
  esac
done

pc_ensure_home

case "${MODE}" in
  install)
    pc_info "Source: ${PC_SRC_ROOT}"
    pc_info "Global kit: ${PC_HOME}"
    : > "$(pc_manifest core)"
    for t in "${TARGETS[@]}"; do
      : > "$(pc_manifest "${t}")"
    done

    printf '{"workspace":"%s","projectId":"P-NIN-22","protocol":"%s/COORDINATOR.md","registry":"agent-registry.json"}\n' \
      "${PC_SRC_ROOT}" "${PC_HOME}" > "${PC_HOME}/config.json"
    pc_register core "${PC_HOME}/config.json"

    pc_copy core "${PC_SRC_ROOT}/COORDINATOR.md" "${PC_HOME}/COORDINATOR.md"

    for t in "${TARGETS[@]}"; do
      bash "${PC_SRC_ROOT}/integrations/${t}/install.sh"
    done
    pc_info "Done. Run 'integrations/setup.sh --check' to verify."
    ;;

  check)
    pc_info "Core files:"
    pc_status "${PC_HOME}/COORDINATOR.md"
    pc_status "${PC_HOME}/config.json"

    for t in "${TARGETS[@]}"; do
      pc_info "${t}:"
      case "${t}" in
        opencode)
          pc_status "${HOME}/.config/opencode/agents/project-coordinator.md"
          for skill in $(pc_skill_names); do
            pc_status "${HOME}/.config/opencode/skills/${skill}/SKILL.md"
          done
          for cmd in $(pc_command_names); do
            pc_status "${HOME}/.config/opencode/commands/${cmd}"
          done
          ;;
        copilot)
          pc_status "${HOME}/.copilot/agents/project-coordinator.agent.md"
          for skill in $(pc_skill_names); do
            pc_status "${HOME}/.copilot/skills/${skill}/SKILL.md"
          done
          ;;
        cursor)
          for skill in $(pc_skill_names); do
            pc_status "${HOME}/.cursor/skills/${skill}/SKILL.md"
          done
          pc_status "${HOME}/.cursor/rules/project-coordinator.mdc"
          ;;
      esac
    done
    ;;

  uninstall)
    for t in core "${TARGETS[@]}"; do
      mf="$(pc_manifest "${t}")"
      [ -f "${mf}" ] || continue
      while IFS= read -r path; do
        [ -n "${path}" ] || continue
        if [ -f "${path}" ]; then
          rm -f "${path}"
          pc_info "removed ${path}"
        fi
      done < "${mf}"
      rm -f "${mf}"
    done
    rmdir "${PC_HOME}" 2>/dev/null || true
    pc_info "Uninstall complete"
    ;;
esac
