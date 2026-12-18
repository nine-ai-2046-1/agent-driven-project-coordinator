## 1. Guard
- [x] 1.1 `writeBackRefusal(raw, parsed)` refuses on a `schemaVersion` marker (`v2-registry`) and on `raw > parsed` record counts (`records-dropped`), with the numbers in `detail`
- [x] 1.2 `releaseClaim` keeps `raw` from the read it already does and consults the guard after a claim was found, so `claim-changed` still wins when there is nothing to release
- [x] 1.3 Refusal logs `RELEASE_SKIPPED … reason=v2-registry|records-dropped` and returns `'skipped'` without writing

## 2. Tests
- [x] 2.1 v2 file with a healthy active record plus an in-flight `sessionId: null` record: after releasing the healthy one the file is byte-identical, the null record and `pending` survive, `schemaVersion` is still `2`
- [x] 2.2 v1 file with a dropped record: `reason=records-dropped raw=2 parsed=1`, file untouched
- [x] 2.3 A release whose own target is the dropped record returns `null` / `claim-changed` and writes nothing
- [x] 2.4 A plain v1 file still releases in place (no regression)
- [x] 2.5 Full suite: 254 pass / 0 fail

## 3. Docs
- [x] 3.1 `docs/STATUS-CONTRACT.md` §7 records the refusal, its two reasons, and the busy-TTL cost on a harness switch