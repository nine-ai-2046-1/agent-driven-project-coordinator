# Watcher auth gate: one folder-scoped `auth whoami`

## Why
NIN-384 replaced `linear auth whoami` with `linear auth status` + `linear me` because `whoami` was reported
missing. Verified on linear-cli v0.1.0: `auth whoami --json` exists, is folder-scoped, returns account *and*
workspace, and honours `--expect-workspace` / `--expect-user` (exit 3 on mismatch, exit 2 when the folder has
no binding). The workaround therefore costs an extra child process, loses the workspace identity, and pins the
wrong assumption into a test ("never use auth whoami").

## What changes
- Preflight becomes a single `linear --cwd <project> auth whoami --json` call.
- The same answer supplies the poll's own viewer identity, so the separate `me` call disappears too: three
  Linear calls per gate become one.
- The gate accepts `--expect-workspace` / `--expect-user` expectations and maps exit 2/3 to clear errors.
- The "never use auth whoami" assertion becomes "exactly one call, and it is whoami", plus a test for the
  exit 2 and exit 3 paths.
