# Release write-back is a compare-and-swap, not a blind rename

## Why

`releaseClaim` (`integrations/linear-watcher/src/release.ts`) reads the registry, decides, and writes the parsed view
back with `atomicWriteJson` (tmp + rename). Nothing between the read and the rename asks whether the file is still
the one that was read, so a write by the other writer — the harness adapter behind `registry-store.ts` — that lands
in that window is replaced by the release's older view. NIN-625 refused the write only when the file was *not fully
understood*; a file that reads perfectly and changed in the meantime is exactly the case it could not see.

Measured on the branch this card builds on (`fix/release-write-back-guard`), with the second writer placed between
the read and the write (`ReleaseOptions.beforeWrite`, a temp workspace under `$TMPDIR`):

```
linear-watcher: RELEASE_SKIPPED session=ses_test1 issue=NIN-397 reason=registry-raced kind=completed read=[mtime=2026-12-18T07:35:14.307Z size=318] now=[mtime=2026-12-18T07:35:14.308Z size=514]
{ "raced": "skipped", "fileIsTheAdapterVersion": true, "recordsAfter": 2, "healthyRecordStatus": "active" }
```

Before this change the same call printed `REGISTRY_RELEASED` and left one record, the other writer's version gone.

## What Changes

- `readJsonSnapshot(path)` returns the parsed value **and** the identity of the descriptor it was parsed from
  (`fstat` on the open handle: `ino` + `mtime` + `size`) plus the exact bytes. `readJsonFile` is now a thin call over
  it, so no reader grows a second path.
- `atomicWriteJsonIf(path, value, snapshot)` keeps `atomicWriteJson`'s tmp + fsync + rename, and adds the
  precondition where the filesystem allows it: after the temporary is written, immediately before the rename, the
  path is stat'ed and compared. A mismatch — different `ino`, `mtime` or `size`, or different bytes at the same
  identity — throws `FileRacedError` carrying both identities, and the temporary is removed. A file that vanished is
  a mismatch (`actual: null`), never a file to recreate.
- `releaseClaim` reads through `readJsonSnapshot`, writes through `atomicWriteJsonIf`, and on `FileRacedError` logs
  `RELEASE_SKIPPED … reason=registry-raced … read=[mtime=… size=…] now=[mtime=… size=…]` and returns `'skipped'`.
  The claim is then settled by the v2 owner or the busy TTL, the same cost the NIN-625 refusal already pays.
- `ReleaseOptions.beforeWrite` is a test-only seam, the same shape as `loop.ts`'s injected `sleep`: it places the
  second writer where it hurts, deterministically. Production passes nothing.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `coordinator-dispatch` (from `linear-automation-cli`): the release of a dispatch claim now also requires the
  registry file to be unchanged since it was read. When it is not, nothing is written and the refusal says
  `registry-raced`.

## Impact

- `integrations/linear-watcher/src/process.ts` (snapshot read, `atomicWriteJsonIf`, `FileRacedError`) and
  `integrations/linear-watcher/src/release.ts` (wiring + the new refusal line); tests in both `.test.ts` files.
- Full suite: 255 → 262 pass / 0 fail (7 new tests; none changed).
- Residual window: the check is one syscall before the rename, so a write landing in that gap is still lost. That is
  the strongest guarantee `rename` offers; closing it needs a lock the other writer also takes, which is out of
  scope here (the card lists it as such).
- No change to `writeBackRefusal`, to the v1/v2 readers, to `registry-store.ts`, or to the registry format.
- Operators see one new non-fatal line: `RELEASE_SKIPPED … reason=registry-raced`. It means "the release did not
  happen and the other writer's file survived", not "the release failed".
