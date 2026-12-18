# Release write-back: never rewrite a registry the v1 reader only partly understood

## Why

`releaseClaim` (`integrations/linear-watcher/src/release.ts`, the OpenCode dispatcher's claim release) reads the
registry with the v1 reader, then writes `{version, workspace, agents:[v1 fields]}` straight back. That write was
harmless for as long as the reader *threw* on anything it could not understand: the release was skipped and the
file survived untouched.

PR #46 (`43a3792`) made the reader **drop** a record whose `sessionId` is `null` — an in-flight Doubao dispatch
legitimately holds one for the length of a run — instead of throwing. The same write is now reachable and
destructive. Measured on `43a3792` with a v2 file holding one healthy record and one in-flight record
(`/tmp` fixture, `releaseClaim(dir, 'P-NIN-27', 'ses_healthy', …, 'NIN-397')`):

```
linear-watcher: REGISTRY_RELEASED session=ses_healthy issue=NIN-397 kind=completed exit=0
{ "result": "released", "fileChanged": true,
  "schemaVersionAfter": "(stripped)", "recordsAfter": 1,
  "inFlightRecordSurvived": false, "pendingSurvived": false,
  "v2FieldsOnHealthy": ["projectId","issueIds","sessionId","status","updatedAt","lastRun"] }
```

So one successful release elsewhere on the same file permanently deletes the in-flight record and its `pending`
intent, strips the top-level `schemaVersion: 2` marker and every v2-only field, and leaves a file `registry-store.ts`
then refuses to read (`schemaVersion … is not 2`). The realistic trigger is a workspace moved from the Doubao
harness back to OpenCode while a Doubao run is in flight.

## What Changes

- `releaseClaim` now refuses the write-back when the parsed view is not the whole file, and says why:
  - `reason=v2-registry` when the file carries a `schemaVersion` marker — the v1 serializer is not the authority for
    a v2 file, and the two schemas disagree on the shape of `lastRun` (`{reason, at}` vs `RegistryRun`), so a
    surgical rewrite would corrupt it just as quietly.
  - `reason=records-dropped raw=N parsed=M` when a v1 file has more records than the reader returned.
  - The file is left byte-identical in both cases; the claim is settled by the v2 owner or the busy TTL instead.
- The refusal is decided only *after* a claim was found, so a release with nothing to do still reports
  `claim-changed`, and a release whose own target is the dropped record still returns `null` and writes nothing.
- New pure `writeBackRefusal(raw, parsed)` carries the decision so it can be tested without touching a file.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `coordinator-dispatch` (from `linear-automation-cli`): the release of a dispatch claim is now conditioned on the
  registry being fully understood by the writer — a v2 file or a file with dropped records is left untouched.

## Impact

- `integrations/linear-watcher/src/release.ts` (guard + wiring) and `release.test.ts` (file-level tests; the suite
  had none for `releaseClaim`, only for the pure CAS).
- `docs/STATUS-CONTRACT.md` §7 gains the cost of the refusal: on a harness switch the claim is cleared by the busy
  TTL (30 min default) rather than by the release, so a card can wait one TTL — not forever.
- No change to the OpenCode path's behaviour on a plain v1 file, to `registry-store.ts`, or to the registry format.
- Behaviour change for operators: `RELEASE_SKIPPED … reason=v2-registry|records-dropped` is a new, non-fatal log
  line. It means "the release did not happen and the file is intact", not "the release failed".