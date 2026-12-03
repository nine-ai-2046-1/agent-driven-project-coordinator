#!/usr/bin/env bash
set -euo pipefail

REPOSITORY="${ADPC_REPOSITORY:-nine-ai-2046-1/agent-driven-project-coordinator}"
REF_INPUT="${ADPC_REF:-main}"
ARCHIVE_URL="${ADPC_ARCHIVE_URL:-}"
CHECKSUM_URL="${ADPC_CHECKSUM_URL:-}"
RELEASE_MANIFEST_URL="${ADPC_RELEASE_MANIFEST_URL:-}"
SOURCE_URL="${ADPC_SOURCE_URL:-}"
ALLOW_LOCAL="${ADPC_ALLOW_LOCAL:-0}"
TOKEN="${ADPC_GITHUB_TOKEN:-${GITHUB_TOKEN:-${GH_TOKEN:-}}}"

error() {
  local msg="$1"
  local code="${2:-1}"
  printf 'adpc installer: %s\n' "$msg" >&2
  exit "$code"
}

curl_fetch() {
  local out="$1"
  local url="$2"
  if [ -n "$TOKEN" ]; then
    curl --proto '=https' --tlsv1.2 -fsSL --retry 2 -H "Authorization: Bearer $TOKEN" --output "$out" "$url"
  else
    curl --proto '=https' --tlsv1.2 -fsSL --retry 2 --output "$out" "$url"
  fi
}

command -v curl >/dev/null 2>&1 || error 'curl is required' 5
command -v tar >/dev/null 2>&1 || error 'tar is required' 5
command -v node >/dev/null 2>&1 || error 'Node.js 20 or newer is required' 5
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "${node_major}" -ge 20 ] || error 'Node.js 20 or newer is required' 5

HOME_DIR="${HOME:?HOME is required}"
case "$HOME_DIR" in /*) ;; *) error 'HOME must be absolute' 1 ;; esac
HOME_DIR="$(cd "${HOME_DIR}" && pwd -P)"
case "$REPOSITORY" in nine-ai-2046-1/agent-driven-project-coordinator) ;; *) error 'unsupported repository override' 6 ;; esac

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
fi

IS_LOCAL_GIT=0
LOCAL_HEAD=""
LOCAL_ROOT=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/packages/adpc/package.json" ] && command -v git >/dev/null 2>&1 && git -C "$SCRIPT_DIR" rev-parse --git-dir >/dev/null 2>&1; then
  IS_LOCAL_GIT=1
  LOCAL_HEAD="$(git -C "$SCRIPT_DIR" rev-parse --verify HEAD 2>/dev/null || true)"
  LOCAL_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
fi

base_tmp="${TMPDIR:-${HOME_DIR}/.cache}"
mkdir -p -m 700 "$base_tmp"
stage="$(mktemp -d "${base_tmp%/}/adpc-install.XXXXXX")"
trap 'rm -rf "$stage"' EXIT HUP INT TERM
chmod 700 "$stage"

build_and_package() {
  local src_dir="$1"
  local out_dir="$2"
  local identity="$3"
  [ -f "$src_dir/packages/adpc/package.json" ] || error 'source lacks ADPC package' 6
  [ -f "$src_dir/integrations/linear-watcher/package.json" ] || error 'source lacks linear-watcher package' 6
  npm --prefix "$src_dir/packages/adpc" ci --no-audit --no-fund >/dev/null
  npm --prefix "$src_dir/packages/adpc" run build >/dev/null
  npm --prefix "$src_dir/integrations/linear-watcher" ci --no-audit --no-fund >/dev/null
  npm --prefix "$src_dir/integrations/linear-watcher" run build >/dev/null
  node "$src_dir/packages/adpc/scripts/package.mjs" "$out_dir" "$identity" >/dev/null
}

resolve_immutable_ref() {
  local ref="$1"
  if [[ "$ref" =~ ^[0-9a-fA-F]{40}$ ]]; then
    printf '%s' "$ref"
    return 0
  fi
  local resolved=""
  if command -v git >/dev/null 2>&1; then
    resolved="$(git ls-remote "https://github.com/${REPOSITORY}.git" "refs/heads/${ref}" 2>/dev/null | awk 'NR==1 { print $1 }')" || true
  fi
  if [ -z "$resolved" ]; then
    if [ -n "$TOKEN" ]; then
      resolved="$(curl --proto '=https' --tlsv1.2 -fsSL -H "Authorization: Bearer $TOKEN" -H 'Accept: application/vnd.github.sha' "https://api.github.com/repos/${REPOSITORY}/commits/${ref}" 2>/dev/null || true)"
    else
      resolved="$(curl --proto '=https' --tlsv1.2 -fsSL -H 'Accept: application/vnd.github.sha' "https://api.github.com/repos/${REPOSITORY}/commits/${ref}" 2>/dev/null || true)"
    fi
  fi
  if [[ "$resolved" =~ ^[0-9a-fA-F]{40}$ ]]; then
    printf '%s' "$resolved"
    return 0
  fi
  return 1
}

if [ -n "$ARCHIVE_URL" ]; then
  case "$ARCHIVE_URL" in https://github.com/${REPOSITORY}/releases/download/*) ;; file://*) [ "$ALLOW_LOCAL" = 1 ] || error 'local archive requires ADPC_ALLOW_LOCAL=1' 6 ;; *) error 'archive URL is not allowed' 6 ;; esac
  artifact="$stage/adpc.tar.gz"
  if [[ "$ARCHIVE_URL" == file://* ]]; then cp "${ARCHIVE_URL#file://}" "$artifact"; else curl_fetch "$artifact" "$ARCHIVE_URL"; fi
  [ -n "$CHECKSUM_URL" ] || error 'release install requires ADPC_CHECKSUM_URL' 6
  case "$CHECKSUM_URL" in https://github.com/${REPOSITORY}/releases/download/*) ;; file://*) [ "$ALLOW_LOCAL" = 1 ] || error 'local checksum requires ADPC_ALLOW_LOCAL=1' 6 ;; *) error 'checksum URL is not allowed' 6 ;; esac
  if [[ "$CHECKSUM_URL" == file://* && "$ARCHIVE_URL" != file://* ]]; then error 'local checksum cannot verify a remote archive' 6; fi
  if [[ "$CHECKSUM_URL" == file://* ]]; then cp "${CHECKSUM_URL#file://}" "$stage/SHA256SUMS"; else curl_fetch "$stage/SHA256SUMS" "$CHECKSUM_URL"; fi
  expected="$(awk 'NF == 2 && $2 == "adpc.tar.gz" { print $1; found=1; exit } END { if (!found) exit 1 }' "$stage/SHA256SUMS")" || error 'checksum manifest lacks adpc.tar.gz' 6
  case "$expected" in ''|*[!0-9a-f]*|????????????????????????????????????????????????????????????????) ;; *) error 'checksum format is invalid' 6 ;; esac
  actual="$(shasum -a 256 "$artifact" 2>/dev/null | awk '{print $1}' || sha256sum "$artifact" | awk '{print $1}')"
  [ "$actual" = "$expected" ] || error 'release checksum mismatch' 6
  if [ -n "$RELEASE_MANIFEST_URL" ]; then
    case "$RELEASE_MANIFEST_URL" in https://github.com/${REPOSITORY}/releases/download/*) ;; file://*) [ "$ALLOW_LOCAL" = 1 ] || error 'local release manifest requires ADPC_ALLOW_LOCAL=1' 6 ;; *) error 'release manifest URL is not allowed' 6 ;; esac
    if [[ "$RELEASE_MANIFEST_URL" == file://* ]]; then cp "${RELEASE_MANIFEST_URL#file://}" "$stage/release.json"; else curl_fetch "$stage/release.json" "$RELEASE_MANIFEST_URL"; fi
    node -e 'const fs=require("fs"),crypto=require("crypto"); const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); const p=process.argv[2]; if(m.schemaVersion!==1||m.artifact!=="adpc.tar.gz"||m.integrity?.algorithm!=="sha256"||!/^[a-f0-9]{64}$/.test(m.integrity.digest)||!/^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/.test(m.identity)||!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(m.version)||crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")!==m.integrity.digest) process.exit(1)' "$stage/release.json" "$artifact" || error 'release manifest verification failed' 6
  fi
  tar -tzf "$artifact" | awk '/(^|\/)\.\.($|\/)/ || /^\// { exit 1 }' || error 'archive contains unsafe paths' 6
  mkdir "$stage/payload"
  tar -xzf "$artifact" -C "$stage/payload" --strip-components=1
  source_type="release"
elif [ -n "$SOURCE_URL" ]; then
  case "$SOURCE_URL" in https://github.com/${REPOSITORY}/archive/*.tar.gz) ;; file://*) [ "$ALLOW_LOCAL" = 1 ] || error 'local source requires ADPC_ALLOW_LOCAL=1' 6 ;; *) error 'source URL is not allowed' 6 ;; esac
  REF="$(resolve_immutable_ref "$REF_INPUT")" || error "ADPC_REF could not be resolved to an immutable 40-char commit: ${REF_INPUT}" 6
  artifact="$stage/source.tar.gz"
  if [[ "$SOURCE_URL" == file://* ]]; then cp "${SOURCE_URL#file://}" "$artifact"; else curl_fetch "$artifact" "$SOURCE_URL"; fi
  if [ -n "$CHECKSUM_URL" ]; then
    case "$CHECKSUM_URL" in https://github.com/${REPOSITORY}/releases/download/*) ;; file://*) [ "$ALLOW_LOCAL" = 1 ] || error 'local source checksum requires ADPC_ALLOW_LOCAL=1' 6 ;; *) error 'source checksum URL is not allowed' 6 ;; esac
    if [[ "$CHECKSUM_URL" == file://* ]]; then cp "${CHECKSUM_URL#file://}" "$stage/SHA256SUMS"; else curl_fetch "$stage/SHA256SUMS" "$CHECKSUM_URL"; fi
    expected="$(awk 'NR == 1 { print $1; exit }' "$stage/SHA256SUMS")"
    actual="$(shasum -a 256 "$artifact" 2>/dev/null | awk '{print $1}' || sha256sum "$artifact" | awk '{print $1}')"
    [ "$actual" = "$expected" ] || error 'source checksum mismatch' 6
  fi
  tar -tzf "$artifact" | awk '/(^|\/)\.\.($|\/)/ || /^\// { exit 1 }' || error 'archive contains unsafe paths' 6
  mkdir "$stage/source"
  tar -xzf "$artifact" -C "$stage/source" --strip-components=1
  build_and_package "$stage/source" "$stage/payload" "$REF"
  source_payload="$stage/payload"
  source_type="source"
elif [ "$IS_LOCAL_GIT" = 1 ] && [ -n "$LOCAL_HEAD" ] && [ -n "$LOCAL_ROOT" ] && { [ -z "${ADPC_REF:-}" ] || [ "$REF_INPUT" = "main" ] || [ "$REF_INPUT" = "$LOCAL_HEAD" ]; }; then
  REF="$LOCAL_HEAD"
  mkdir -p "$stage/source"
  tar -C "$LOCAL_ROOT" --exclude='.git' --exclude='node_modules' --exclude='projects' --exclude='.project-coordinator' -cf - . | tar -C "$stage/source" -xf -
  build_and_package "$stage/source" "$stage/payload" "$REF"
  source_payload="$stage/payload"
  source_type="source"
else
  REF="$(resolve_immutable_ref "$REF_INPUT")" || error "ADPC_REF could not be resolved to an immutable 40-char commit (for private repos, set GITHUB_TOKEN or run from a local clone): ${REF_INPUT}" 6
  SOURCE_URL="https://github.com/${REPOSITORY}/archive/${REF}.tar.gz"
  artifact="$stage/source.tar.gz"
  curl_fetch "$artifact" "$SOURCE_URL" || error "failed to download source archive for ${REF} (for private repos, set GITHUB_TOKEN)" 6
  tar -tzf "$artifact" | awk '/(^|\/)\.\.($|\/)/ || /^\// { exit 1 }' || error 'archive contains unsafe paths' 6
  mkdir "$stage/source"
  tar -xzf "$artifact" -C "$stage/source" --strip-components=1
  build_and_package "$stage/source" "$stage/payload" "$REF"
  source_payload="$stage/payload"
  source_type="source"
fi

payload="${source_payload:-$stage/payload}"
chmod 700 "$payload/dist/installer-entry.js" 2>/dev/null || true
node "$payload/dist/installer-entry.js" install --payload "$payload" --source "$source_type"
"$HOME_DIR/.local/bin/adpc" version >/dev/null
"$HOME_DIR/.local/bin/adpc" doctor --json >/dev/null
