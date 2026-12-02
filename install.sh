#!/usr/bin/env bash
set -euo pipefail

REPOSITORY="${ADPC_REPOSITORY:-nine-ai-2046-1/agent-driven-project-coordinator}"
REF="${ADPC_REF:-main}"
ARCHIVE_URL="${ADPC_ARCHIVE_URL:-}"
CHECKSUM_URL="${ADPC_CHECKSUM_URL:-}"
RELEASE_MANIFEST_URL="${ADPC_RELEASE_MANIFEST_URL:-}"
SOURCE_URL="${ADPC_SOURCE_URL:-}"
ALLOW_LOCAL="${ADPC_ALLOW_LOCAL:-0}"

error() { printf 'adpc installer: %s\n' "$*" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || error 'curl is required'
command -v tar >/dev/null 2>&1 || error 'tar is required'
command -v node >/dev/null 2>&1 || error 'Node.js 20 or newer is required'
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "${node_major}" -ge 20 ] || error 'Node.js 20 or newer is required'

HOME_DIR="${HOME:?HOME is required}"
case "$HOME_DIR" in /*) ;; *) error 'HOME must be absolute' ;; esac
HOME_DIR="$(cd "${HOME_DIR}" && pwd -P)"
case "$REPOSITORY" in nine-ai-2046-1/agent-driven-project-coordinator) ;; *) error 'unsupported repository override' ;; esac

base_tmp="${TMPDIR:-${HOME_DIR}/.cache}"
mkdir -p -m 700 "$base_tmp"
stage="$(mktemp -d "${base_tmp%/}/adpc-install.XXXXXX")"
trap 'rm -rf "$stage"' EXIT HUP INT TERM
chmod 700 "$stage"

if [ -n "$ARCHIVE_URL" ]; then
  case "$ARCHIVE_URL" in https://github.com/${REPOSITORY}/releases/download/*) ;; file://*) [ "$ALLOW_LOCAL" = 1 ] || error 'local archive requires ADPC_ALLOW_LOCAL=1' ;; *) error 'archive URL is not allowed' ;; esac
  artifact="$stage/adpc.tar.gz"
  if [[ "$ARCHIVE_URL" == file://* ]]; then cp "${ARCHIVE_URL#file://}" "$artifact"; else curl --proto '=https' --tlsv1.2 -fsSL --retry 2 --output "$artifact" "$ARCHIVE_URL"; fi
  [ -n "$CHECKSUM_URL" ] || error 'release install requires ADPC_CHECKSUM_URL'
  case "$CHECKSUM_URL" in https://github.com/${REPOSITORY}/releases/download/*) ;; file://*) [ "$ALLOW_LOCAL" = 1 ] || error 'local checksum requires ADPC_ALLOW_LOCAL=1' ;; *) error 'checksum URL is not allowed' ;; esac
  if [[ "$CHECKSUM_URL" == file://* && "$ARCHIVE_URL" != file://* ]]; then error 'local checksum cannot verify a remote archive'; fi
  if [[ "$CHECKSUM_URL" == file://* ]]; then cp "${CHECKSUM_URL#file://}" "$stage/SHA256SUMS"; else curl --proto '=https' --tlsv1.2 -fsSL --retry 2 --output "$stage/SHA256SUMS" "$CHECKSUM_URL"; fi
  expected="$(awk 'NF == 2 && $2 == "adpc.tar.gz" { print $1; found=1; exit } END { if (!found) exit 1 }' "$stage/SHA256SUMS")" || error 'checksum manifest lacks adpc.tar.gz'
  case "$expected" in ''|*[!0-9a-f]*|????????????????????????????????????????????????????????????????) ;; *) error 'checksum format is invalid' ;; esac
  actual="$(shasum -a 256 "$artifact" 2>/dev/null | awk '{print $1}' || sha256sum "$artifact" | awk '{print $1}')"
  [ "$actual" = "$expected" ] || error 'release checksum mismatch'
  if [ -n "$RELEASE_MANIFEST_URL" ]; then
    case "$RELEASE_MANIFEST_URL" in https://github.com/${REPOSITORY}/releases/download/*) ;; file://*) [ "$ALLOW_LOCAL" = 1 ] || error 'local release manifest requires ADPC_ALLOW_LOCAL=1' ;; *) error 'release manifest URL is not allowed' ;; esac
    if [[ "$RELEASE_MANIFEST_URL" == file://* ]]; then cp "${RELEASE_MANIFEST_URL#file://}" "$stage/release.json"; else curl --proto '=https' --tlsv1.2 -fsSL --retry 2 --output "$stage/release.json" "$RELEASE_MANIFEST_URL"; fi
    node -e 'const fs=require("fs"),crypto=require("crypto"); const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); const p=process.argv[2]; if(m.schemaVersion!==1||m.artifact!=="adpc.tar.gz"||m.integrity?.algorithm!=="sha256"||!/^[a-f0-9]{64}$/.test(m.integrity.digest)||!/^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/.test(m.identity)||!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(m.version)||crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")!==m.integrity.digest) process.exit(1)' "$stage/release.json" "$artifact" || error 'release manifest verification failed'
  fi
  tar -tzf "$artifact" | awk '/(^|\/)\.\.($|\/)/ || /^\// { exit 1 }' || error 'archive contains unsafe paths'
  mkdir "$stage/payload"
  tar -xzf "$artifact" -C "$stage/payload" --strip-components=1
  source_type="release"
elif [ -n "$SOURCE_URL" ]; then
  case "$SOURCE_URL" in https://github.com/${REPOSITORY}/archive/*.tar.gz) ;; file://*) [ "$ALLOW_LOCAL" = 1 ] || error 'local source requires ADPC_ALLOW_LOCAL=1' ;; *) error 'source URL is not allowed' ;; esac
  artifact="$stage/source.tar.gz"
  if [[ "$SOURCE_URL" == file://* ]]; then cp "${SOURCE_URL#file://}" "$artifact"; else curl --proto '=https' --tlsv1.2 -fsSL --retry 2 --output "$artifact" "$SOURCE_URL"; fi
  if [ -n "$CHECKSUM_URL" ]; then
    case "$CHECKSUM_URL" in https://github.com/${REPOSITORY}/releases/download/*) ;; file://*) [ "$ALLOW_LOCAL" = 1 ] || error 'local source checksum requires ADPC_ALLOW_LOCAL=1' ;; *) error 'source checksum URL is not allowed' ;; esac
    if [[ "$CHECKSUM_URL" == file://* ]]; then cp "${CHECKSUM_URL#file://}" "$stage/SHA256SUMS"; else curl --proto '=https' --tlsv1.2 -fsSL --retry 2 --output "$stage/SHA256SUMS" "$CHECKSUM_URL"; fi
    expected="$(awk 'NR == 1 { print $1; exit }' "$stage/SHA256SUMS")"
    actual="$(shasum -a 256 "$artifact" 2>/dev/null | awk '{print $1}' || sha256sum "$artifact" | awk '{print $1}')"
    [ "$actual" = "$expected" ] || error 'source checksum mismatch'
  fi
  tar -tzf "$artifact" | awk '/(^|\/)\.\.($|\/)/ || /^\// { exit 1 }' || error 'archive contains unsafe paths'
  mkdir "$stage/source"
  tar -xzf "$artifact" -C "$stage/source" --strip-components=1
  [ -f "$stage/source/packages/adpc/package.json" ] || error 'source archive lacks ADPC package'
  npm --prefix "$stage/source/packages/adpc" ci
  npm --prefix "$stage/source/packages/adpc" run build
  node "$stage/source/packages/adpc/scripts/package.mjs" "$stage/source/packages/adpc/dist/payload" "$REF" >/dev/null
  source_payload="$stage/source/packages/adpc/dist/payload"
  source_type="source"
else
  case "$REF" in
    *[!0-9a-fA-F]*|'') error 'ADPC_REF must be an immutable commit for source installation' ;;
    ???????????????????????????????????????????????? ) ;;
    *) error 'ADPC_REF must be a 40-character commit hash' ;;
  esac
  SOURCE_URL="https://github.com/${REPOSITORY}/archive/${REF}.tar.gz"
  artifact="$stage/source.tar.gz"
  curl --proto '=https' --tlsv1.2 -fsSL --retry 2 --output "$artifact" "$SOURCE_URL"
  tar -tzf "$artifact" | awk '/(^|\/)\.\.($|\/)/ || /^\// { exit 1 }' || error 'archive contains unsafe paths'
  mkdir "$stage/source"
  tar -xzf "$artifact" -C "$stage/source" --strip-components=1
  [ -f "$stage/source/packages/adpc/package.json" ] || error 'source archive lacks ADPC package'
  npm --prefix "$stage/source/packages/adpc" ci
  npm --prefix "$stage/source/packages/adpc" run build
  node "$stage/source/packages/adpc/scripts/package.mjs" "$stage/source/packages/adpc/dist/payload" "$REF" >/dev/null
  source_payload="$stage/source/packages/adpc/dist/payload"
  source_type="source"
fi

payload="${source_payload:-$stage/payload}"
chmod 700 "$payload/dist/installer-entry.js" 2>/dev/null || true
exec node "$payload/dist/installer-entry.js" install --payload "$payload" --source "$source_type"
