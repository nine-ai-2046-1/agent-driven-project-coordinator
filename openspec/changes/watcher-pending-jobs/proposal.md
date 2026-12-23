# Proposal

## Why

The watcher wakes a worker on the **newest** comment on a card (`getLatestComment` → `comments.at(-1)`), and
the brief carries only that one comment. A dispatcher who posts three jobs between two ticks therefore
produces exactly one wake-up: jobs 1 and 2 are never mentioned to anyone, and nothing about the card looks
wrong afterwards. NIN-843 froze a comment-marker protocol (`[JOB]` / `[DELIVERY]` / `[ACCEPTED]`) that depends
on the worker knowing which jobs are still open. Today that knowledge lives in a prompt convention on the
card ("scan the whole thread first"), which a fresh session, a clipped brief or a resumed conversation can all
miss — and the miss is silent.

## What Changes

- The pending set is computed in code, not by convention: `pendingJobs(comments)` returns the top-level
  `[JOB <note-id>]` comments that have no `[DELIVERY <note-id>]` or `[FAILED <note-id>]` reply under them,
  oldest first, capped at 10 with a count for the remainder.
- The brief always carries a `pending jobs:` section — `none` when there are none, because an absent section is
  indistinguishable from "nobody told me".
- `getComments()` reads the thread once; `getLatestComment()` becomes its tail, so one card costs one CLI read
  rather than two.
- `LinearComment` carries `parentId`, which the dispatch decision never needed but the thread shape does.

## Out of scope

- No change to the status policy, the dispatch decision, or the trigger: the same comment triggers the same
  `FEEDBACK`.
- No job queue in the engine (per-job cursor, job-level lock, one-dispatch-per-job). The worker still runs one
  turn per wake-up; it is now told what is open, not told to go looking.
- No reaction/resolve marker: the Linear CLI exposes neither, so acceptance stays a text reply.
