# Tasks

## 1. Thread shape

- [x] 1.1 Add optional `parentId` to `LinearComment`; verify `tsc` still compiles every existing reader
- [x] 1.2 Parse `parentId` in `parseComments()`; verify a listing that omits the field still parses
- [x] 1.3 Add `getComments()` and reduce `getLatestComment()` to `comments.at(-1)` — one CLI read per card, not two

## 2. Pending set

- [x] 2.1 Add `pendingJobs(comments, limit)` as a pure function over `LinearComment[]`
- [x] 2.2 A closing reply must match the **same** note-id; a `[DELIVERY fb-9999]` under `[JOB fb-0001]` closes nothing
- [x] 2.3 Sort oldest first, cap at `PENDING_JOB_LIMIT` (10), report the remainder as `hidden`
- [x] 2.4 Only a marker alone on the first line counts; `[JOB x] 順手做埋` is prose, not a job

## 3. Brief

- [x] 3.1 `BriefInput.comments` and a `pending jobs:` section inside the `<linear-data>` fence
- [x] 3.2 The section is always emitted: `pending jobs: none` when the set is empty
- [x] 3.3 Each row is `- <note-id> — <what to do>`, capped per line so one huge job cannot starve the rest

## 4. Wiring

- [x] 4.1 `CardContext.comments` and the doubao adapter passes it into `buildBrief`
- [x] 4.2 `watcher.ts` reads the thread once per card at all three dispatch sites (feedback, status loop, new-issue)
- [x] 4.3 Verify no change to `commentDispatch`, `revisionDispatch`, `queueNewIssues` or the status policy
