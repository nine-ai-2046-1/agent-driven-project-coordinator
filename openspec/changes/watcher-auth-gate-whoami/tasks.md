## 1. Gate
- [x] 1.1 `validateProjectAuth()` issues one `auth whoami --json` and returns `{ dir, workspace, viewer }`
- [x] 1.2 Map exit 2 → "folder-local Linear authentication is missing", exit 3 → "does not match the expected workspace/user"
- [x] 1.3 `poll()` takes its viewer from the gate instead of a separate `linear me`

## 2. Tests
- [x] 2.1 Assert exactly one Linear call and that it is `auth whoami --json`; no `me`, no `auth status`
- [x] 2.2 Cover exit 2 and exit 3 failure paths
- [x] 2.3 Update every Linear stub in the suite to answer `auth whoami`; verify 61/61 pass
