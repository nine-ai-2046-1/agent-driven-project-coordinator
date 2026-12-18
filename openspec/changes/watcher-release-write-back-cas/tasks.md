## 1. Snapshot read
- [x] 1.1 `readRegularFileWithIdentity` keeps the `fstat` identity of the descriptor it read (`ino` + `mtime` + `size`) next to the text; `readRegularFile` delegates to it
- [x] 1.2 `readJsonSnapshot(path)` returns `{ raw, snapshot: { identity, text } }`; `readJsonFile` is a one-line call over it, so no caller grows a second read path

## 2. Conditional write
- [x] 2.1 `writeTemporary(path, value)` holds the tmp + fsync + `0600` half that `atomicWriteJson` already had; `atomicWriteJson` is unchanged in behaviour and now shares it
- [x] 2.2 `atomicWriteJsonIf(path, value, snapshot)` checks the precondition after the temporary is written and immediately before the rename: `ino`/`mtime`/`size` first, bytes second; mismatch removes the temporary and throws `FileRacedError(expected, actual)`
- [x] 2.3 A vanished path is a mismatch with `actual: null`, never a file to recreate

## 3. Release wiring
- [x] 3.1 `releaseClaim` reads through `readJsonSnapshot` and writes through `atomicWriteJsonIf`
- [x] 3.2 `FileRacedError` → `RELEASE_SKIPPED … reason=registry-raced kind=… read=[mtime=… size=…] now=[mtime=… size=…]`, return `'skipped'`; every other error still throws
- [x] 3.3 `ReleaseOptions.beforeWrite` seam, documented as test-injectable like `loop.ts`'s `sleep`

## 4. Tests
- [x] 4.1 Race: `beforeWrite` writes the adapter's version → `skipped`, `reason=registry-raced`, both identities printed, the file on disk is the adapter's byte for byte, both records survive and the healthy one is still `active`, no `.tmp-` left
- [x] 4.2 Deleted in the window → `skipped`, `now=[absent]`, the registry stays deleted
- [x] 4.3 Missing at read → `registry-unreadable code=ENOENT`, not a throw
- [x] 4.4 No contention → still `released`, status `idle`, `lastRun` recorded (existing test, unchanged)
- [x] 4.5 `atomicWriteJsonIf` unit coverage: writes when untouched; refuses a renamed-over path; refuses stale bytes at an unchanged identity; refuses a vanished file; no temporary left behind
- [x] 4.6 Full suite: 262 pass / 0 fail

## 5. Docs
- [x] 5.1 `docs/SECURITY.md`: the NIN-625 `Low` window row now points at this card's result, and a NIN-627 audit section records the residual one-syscall window
