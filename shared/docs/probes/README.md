# Probe ladder — capability grading for the ADPC worker

**Status: planned, not executed.** Nothing in this folder runs automatically, and no product code changes were made
to produce it. Execution is a separate, approved step.

## What this answers

"Which model and build can we actually trust to implement a card unattended, and at which level does it start
faking it?" Today the only evidence we have is anecdote: NIN-382 produced real evidence, NIN-399 produced one line.
That is not enough to choose a model or to notice a regression.

## Shape

```
shared/docs/probes/
  plan/
    ladder.md        # L0–L8: what each probe asks, how it can fail, what PASS means
    rubric.md        # scoring, gates, evidence schema, anti-gaming rules
    procedure.md     # how to run one round (Linear staging, watcher rules, cost)
    self-review.md   # the pstack review of this plan, and what it changed
  results/
    README.md        # pairing rules, naming, template
    rNN-<build>-<date>/
      plan.md        # snapshot of the plan actually used (frozen at run time)
      results.md     # filled verdicts + raw evidence
```

Two folders, on purpose: `plan/` holds what we intend to do, `results/` holds what came back. Every round pairs a
frozen `plan.md` with its `results.md`, so a later reviewer — human or agent — can compare round N against round
N+1 by level, using the same definitions rather than a moving target.

## Non-negotiables

1. **No product code changes.** Probes read and exercise the product; they never edit it.
2. **One card per level per round.** The watcher marks an identifier dispatched forever, so a card cannot be reused;
   a repeat is a new card, never a re-run of the old one.
3. **Results record the fingerprint** (build, engine path, model, agent, Linear identity). Verdicts from different
   fingerprints are not comparable, and `results/README.md` says so explicitly.
4. **The plan is frozen inside a round.** Improve the ladder only between rounds; every edit invalidates comparison.
5. **Nobody runs this yet.** The first round happens on the user's word, with the model he chooses.
