#!/usr/bin/env bash
# Doubao CLI installer. Mirrors integrations/opencode/install.sh against the destinations a headless
# Doubao run actually reads: ~/.agents/skills (user level) and ~/.project-coordinator/WORKER.md.
#
# There is no agent file and no command asset here on purpose: Doubao has no custom agent, installs no
# commands, and discloses nothing from ~/.agents/skills unless the brief names it (probes 21, 24/24b).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"

TARGET="doubao"
SKILL_ROOT="${HOME}/.agents/skills"
WORKER="${PC_HOME}/WORKER.md"

usage() {
  cat <<'EOF'
Usage: install.sh [--check] [--force]

  --check   report what is installed and exit non-zero when something is missing
  --force   overwrite existing files without a .bak

Destinations: ~/.agents/skills/<name>/SKILL.md, ~/.project-coordinator/WORKER.md
EOF
}

MODE="install"
for arg in "$@"; do
  case "${arg}" in
    --check) MODE="check" ;;
    --force) PC_FORCE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) pc_err "unknown argument: ${arg}"; usage; exit 2 ;;
  esac
done

check() {
  local missing=0
  pc_info "Checking Doubao destinations"
  pc_status "${WORKER}" || missing=1
  [ -e "${WORKER}" ] || missing=1
  for skill in $(pc_skill_names); do
    pc_status "${SKILL_ROOT}/${skill}/SKILL.md" || missing=1
    [ -e "${SKILL_ROOT}/${skill}/SKILL.md" ] || missing=1
  done
  # Nothing may be written to ~/.config/doubao: a file there would be installed into a directory the
  # CLI owns, and the design says the manifest records exactly the two destinations above.
  if [ -e "${HOME}/.config/doubao/project-coordinator" ]; then
    pc_warn "found ${HOME}/.config/doubao/project-coordinator — this harness never installs there"
  fi
  if command -v doubao >/dev/null 2>&1; then
    pc_info "doubao binary: $(command -v doubao) ($(doubao --version 2>/dev/null || echo 'version unknown'))"
  else
    pc_warn "doubao is not on PATH; install it before running the watcher"
  fi
  if [ "${missing}" -ne 0 ]; then
    pc_err "Doubao install is incomplete"
    return 1
  fi
  pc_info "Doubao install looks complete"
}

if [ "${MODE}" = "check" ]; then
  check
  exit $?
fi

pc_ensure_home
: > "$(pc_manifest "${TARGET}")"

pc_info "Installing Doubao customizations"

for skill in $(pc_skill_names); do
  pc_copy "${TARGET}" \
    "${PC_SRC_ROOT}/shared/skills/${skill}/SKILL.md" \
    "${SKILL_ROOT}/${skill}/SKILL.md"
done

# The role file carries the standing orders *and* the skill index, because a headless run discloses no
# skills at all: an unnamed skill simply does not exist to the worker. The index is generated from the
# installed set, not typed, so it cannot drift.
tmp_worker="${WORKER}.tmp"
{
  cat <<'EOF'
# Project worker role — Doubao CLI

This file is read because the brief names it. Nothing here is auto-discovered: a headless Doubao session
gets no custom agent, no commands, and no skill list.

## Skills are named, never auto-disclosed

Read a skill's file before the step that needs it:

EOF
  for skill in $(pc_skill_names); do
    printf -- '- `%s` → `%s/%s/SKILL.md`\n' "${skill}" "${SKILL_ROOT}" "${skill}"
  done
  cat <<'EOF'

If a name above does not resolve to a file, say so in a Linear comment on the issue — never invent the
behaviour, and never assume a missing skill still applies.

---

EOF
  # Strip the OpenCode front matter: Doubao honours no front matter, and `mode: subagent` is meaningless here.
  sed '1{/^---$/!q;};1,/^---$/d' "${PC_SRC_ROOT}/shared/agents/project-coordinator.md" | sed '/./,$!d'
} > "${tmp_worker}"
pc_copy "${TARGET}" "${tmp_worker}" "${WORKER}"
rm -f "${tmp_worker}"

pc_info "Doubao install complete. No command assets and nothing under ~/.config/doubao."
