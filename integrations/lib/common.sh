#!/usr/bin/env bash
# Shared helpers for the project-coordinator setup scripts.

PC_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PC_SRC_ROOT="$(cd "${PC_LIB_DIR}/../.." && pwd)"
PC_HOME="${HOME}/.project-coordinator"

pc_info() { printf '[pc] %s\n' "$*"; }
pc_warn() { printf '[pc] WARNING: %s\n' "$*" >&2; }
pc_err()  { printf '[pc] ERROR: %s\n' "$*" >&2; }

pc_ensure_home() {
  mkdir -p "${PC_HOME}"
}

pc_manifest() {
  printf '%s/manifest-%s.txt' "${PC_HOME}" "$1"
}

pc_register() {
  local target="$1" path="$2"
  printf '%s\n' "${path}" >> "$(pc_manifest "${target}")"
}

# pc_copy TARGET SOURCE DEST
# Backs up an existing destination unless PC_FORCE=1, then copies and records it.
pc_copy() {
  local target="$1" src="$2" dst="$3"
  if [ ! -f "${src}" ]; then
    pc_err "source not found: ${src}"
    return 1
  fi
  mkdir -p "$(dirname "${dst}")"
  if [ -e "${dst}" ]; then
    if [ "${PC_FORCE:-0}" = "1" ]; then
      cp -f "${src}" "${dst}"
    else
      cp -f "${dst}" "${dst}.bak" 2>/dev/null || true
      cp -f "${src}" "${dst}"
      pc_warn "backed up existing file to ${dst}.bak"
    fi
  else
    cp "${src}" "${dst}"
  fi
  pc_register "${target}" "${dst}"
}

# pc_status PATH — prints [OK] or [MISSING]
pc_status() {
  if [ -e "$1" ]; then
    printf '  [OK]      %s\n' "$1"
  else
    printf '  [MISSING] %s\n' "$1"
  fi
}

pc_skill_names() {
  local d
  for d in "${PC_SRC_ROOT}/shared/skills/"pc-*; do
    [ -d "${d}" ] || continue
    basename "${d}"
  done
}

pc_command_names() {
  local f
  for f in "${PC_SRC_ROOT}/shared/commands/"pc-*.md; do
    [ -f "${f}" ] || continue
    basename "${f}"
  done
}
