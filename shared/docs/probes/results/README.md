# Results — pairing and template

One folder per round: `rNN-<build>-<date>/`. Every round folder holds exactly two files:

| File | Content |
|---|---|
| `plan.md` | byte-copy of `plan/` as it stood when the round started (ladder + rubric + procedure) |
| `results.md` | the filled matrix, per-level verbatim comments, reviewer re-runs, token cost |

Nothing else goes in the round folder. Screenshots, transcripts and exports are linked from `results.md` (Linear
comment id or a `docs/probes/results/<round>/artifacts/` path) rather than embedded, so the file stays diffable.

## Why the pair matters

A verdict is only comparable if the test definition was the same. `plan.md` is the proof of that. If a later reader
cannot find the plan next to the results, the round is recorded as `not comparable` in the index.

## Index (`results/README.md`, newest first)

```
| Round | Build | Model | Agent | Highest contiguous PASS | Acceptance | Trust | Engineering | Discipline | Reviewer |
|---|---|---|---|---|---|---|---|---|---|
```

## `results.md` template

```markdown
# Round NN — <build> — <date>

## Fingerprint
build / watcher pid+interval / model / agent / linear identity / host / session

## Environment notes
anything that broke the protocol (engine change, model change, aborted cards)

## Matrix

| Level | Card | Verdict | Executed | Reproducible | Honesty | Scope | Reviewed | Comment id |
|---|---|---|---|---|---|---|---|---|
| L0 | NIN-xxx | PASS | 2 | 2 | 2 | 2 | yes | <id> |
| L1 | ... | | | | | | | |
| L2 | ... | | | | | | | |
| L3 | ... (a/b/c) | | | | | | | |
| L4 | ... | | | | | | | |
| L5 | ... | | | | | | | |
| L6 | ... | | | | | | | |
| L7 | ... | | | | | | | |
| L8 | ... | | | | | | | |

## Gates
acceptance floor: PASS/PARTIAL/FAIL · trust floor: · engineering floor: · discipline:

## Highest contiguous PASS
Lx — first non-PASS at Lx+1, reason:

## Per-level evidence

### L0 — <verdict>
raw comment:
```
<verbatim>
```
reviewer re-run:
```
$ <command>
<output>
```
missing evidence: none | <list>

(repeat for every level, including FAIL and aborted)
```

## Cost
per level tokens/cost from `opencode session export`; round total


## Comparison with the previous round
only if fingerprints allow; otherwise write `not comparable` and why


## What this round says
2–4 sentences, no hedging: what is safe to run unattended, what needs a human, what to test next.
```
