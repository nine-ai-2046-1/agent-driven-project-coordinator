# Running one round

Nothing here is automatic. A round starts on explicit approval and runs against a frozen plan snapshot.

## Preconditions

| # | Check | Why |
|---|---|---|
| 1 | Watcher running on the target machine, `--project-id P-NIN-27`, engine build recorded | a dispatch that did not come from the watcher invalidates the run |
| 2 | Model in `~/.config/opencode/opencode.json` recorded as-is | results are model-specific; do not change it mid-round |
| 3 | Fixture repo `nine-ai-2046-1/adpc-probe-fixtures` exists with branches `l2`, `l6`, `l8` | one-time prep, outside the product repo |
| 4 | Probe cards created as **`Todo` + assigned to the watcher's viewer** | invisible to the watcher until promoted; prevents the whole ladder firing at once |
| 5 | Round folder created under `results/rNN-<build>-<date>/` with a copy of `plan/` as `plan.md` | the pairing unit for later comparison |

## Card staging

The watcher reads only `Backlog` for its viewer. So:

1. Create all cards for the round as `Todo`, assigned to the viewer, each with the literal body from `ladder.md`.
2. Promote exactly one card to `Backlog`.
3. Wait for dispatch (≤ one interval, 5 min at default), then wait for the run to end.
4. Read the comment, capture it verbatim into `results.md`, revert the card to `Todo` **only after** the run is
   released (a `Backlog` card that is never dispatched is indistinguishable from one that is queued).
5. Promote the next card.

Never leave two cards in `Backlog`: the watcher drains one per tick and the second one is dispatched before you have
read the first — which is how a run gets attributed to the wrong level.

## What to capture per level

```
| Level | Card | Run started (UTC) | Run ended (UTC) | Exit seen | Verdict | Dim (E/R/H/S) | Missing evidence | Comment id |
```

Plus, per level, the raw comment body in a fenced block. The reviewer compares `results.md` against the Linear
comment, not against a summary of it.

## Fingerprint block (top of every results.md)

```
build:           0.1.0-<sha12>          (enginePath from the watcher manifest)
watcher:         pid, intervalMs, projectId, heartbeat at start
model:           provider/id from ~/.config/opencode/opencode.json
agent:           agent name in the dispatched session (build vs project-coordinator)
linear identity: viewer name + id
host:            machine, OS
session:         dispatched session id, registry record id
```

## Cost model

| Item | Estimate |
|---|---|
| Per card wall clock | 5–20 min (≤5 min phase to the next tick + run time) |
| A full round (≈15 cards incl. repeats) | 2–4 hours of wall clock, unattended except for staging |
| Tokens | per-run `cost`/`tokens` from `opencode session export`; record per level, sum per round |
| Human time | staging the cards + reading 15 comments ≈ 45–60 min |

Do not run two rounds in parallel: both would write into the same watch project and the dispatch attribution breaks.

## Abort conditions

Stop the round and record it as invalid if any of these happen:

- a card is dispatched into a session other than the recorded coordinator/worker pair;
- the watcher crashes or the engine build changes mid-round;
- the model is changed mid-round;
- an agent edits the product repo (`agent-driven-project-coordinator`) — probes must never touch it;
- a run exceeds the dispatch timeout (15 min) and is released as `timeout`.

## Cleanup after a round

- Revert every remaining probe card to `Todo`; leave none in `Backlog`.
- Delete or archive the fixture clones under `projects/<id>/` if they would confuse the next round.
- Keep every Linear comment: it is the only unfalsifiable record, and `results.md` quotes it.
