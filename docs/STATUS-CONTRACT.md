# Status contract — how a Linear status becomes an instruction

This is the operator- and agent-facing contract for the polling watcher. It documents what the code in
`integrations/linear-watcher/src/` actually does, because silent failures here have already cost real time: a
comment on the wrong status, a card moved back to `Backlog` that nobody re-picked, an escalation written to a
status nobody was listening to, and a rejection that only existed for one tick.

Line numbers are for `main` after PR #44 (0.3.7); any later merge that touches these six files shifts them, so
re-check the anchors in the same PR that moves the code — an out-of-date anchor is how this document first went
wrong. Normative sources, in order: `src/types.ts` (`StatusPolicy`, defaults), `src/dispatch.ts` (the decisions),
`src/watcher.ts` (order and persistence), `src/validate.ts` (flags), `src/linear.ts` (what gets read at all, and
therefore what is even visible to the gates), `src/watcher-notes.ts` (what the watcher itself writes). If they disagree with this file, the code wins and this file is the bug.

## 1. The status is the instruction; the comment is only the payload

A comment never wakes anyone **in this watcher** on its own. The watcher decides what to deliver from the card's
**status** first, and the comment only travels as the body of that decision. A different agent reading the same
issue with its own tooling is outside this contract, and may well wake on the comment — see §2.

Three lists decide everything (`StatusPolicy`, `types.ts:107-133`; defaults `types.ts:142-157`), and a **role gate**
applies on top of `feedback` for the statuses that are a two-way conversation:

| List | Default | What it means |
| --- | --- | --- |
| `queue` (`--queue-status`) | `Backlog` | "new work, nobody has started it" → `NEW-ISSUE`, at most once |
| `feedback` (`--feedback-status`) | `InProgress`, `InReview`, `ReviewRejected`, `ReviewHaveFeedback`, `AssigneeHaveFeedback`, `ReviewAccepted` | "a new comment by someone other than the watcher is work" → `FEEDBACK`, subject to the role gate |
| `revision` (`--revision-status`) | `ReviewRejected` | "this was rejected, do it again" → `REVISION` on entry, no comment needed |
| role gate (`--assignee-feedback-status`, `--creator-feedback-status`) | `ReviewHaveFeedback` → assignee, `AssigneeHaveFeedback` → creator | *which side of the hand-off owes the answer* (`dispatch.ts:89-93`), see §1.1 |

Every list is a per-deployment flag (`validate.ts:287-303`). A renamed workflow is a config change, not a code
change — but a status in **none** of the three lists is inert: the watcher still sees the card, still clears
the backlog marker (`dispatch.ts:127`), and delivers nothing.

## 1.1 The hand-off statuses need a role, not just a comment

`ReviewHaveFeedback` and `AssigneeHaveFeedback` were in none of the three lists until 2026-12-17, and that is
exactly how two real cards (NIN-563, NIN-575) collected review instructions that nobody was ever woken for: the
board looked alive, the status was a `started` type rather than a `completed` one, and the watcher stayed silent
because the string was not in `feedback`. Adding them to `feedback` alone would be wrong in the other direction —
the same status means opposite things depending on which end of the hand-off you are on — so each one carries a
gate (`types.ts:132`):

| Status | Who must act | Gate | Why the other side stays quiet |
| --- | --- | --- | --- |
| `ReviewHaveFeedback` | the **assignee** (`assignee` gate) | viewer must be the assignee | the filer reads the answer through `AssigneeHaveFeedback` instead; a filer who is not holding the card has nothing to act on |
| `AssigneeHaveFeedback` | the **creator** (`creator` gate) | viewer must be the creator | a card the viewer did not file is not the viewer's request being answered; the assignee path already owns it |
| `ReviewAccepted` | whoever holds the card, ungated | — | acceptance usually carries no comment; when it does ("accepted, but also…"), reading it costs one `comment list` |

Each gate is **one-sided**: it names the side that owes the answer and stops there. It is deliberately *not*
"this side and not the other". The both-sides card — the viewer filed it and took it — is still a conversation
with somebody outside (`commentDispatch` drops any comment the viewer wrote), so an outside reviewer's
instruction there is exactly what must be delivered. The exclusive form this replaces (`assignee && !creator`)
went silent on that card, which is the original NIN-563/575 bug at a narrower width. Inclusive also cannot
double-dispatch: the creator loop skips every card in the assigned listing.

**`revision` is not behind the gate.** `ReviewRejected` is checked before the feedback list and before the role
gate (`watcher.ts:277-283`), and a self-filed, self-assigned card entering it *does* get `REVISION`. That is not
an inconsistency: a rejection is an explicit instruction that needs no comment, and suppressing it would strand
the card the same way. §2 keeps that ordering; do not "unify" it away without a test.

**The role is per card, not per topic.** `Review` in a status name says *who has to check the deliverable* —
nothing about what the deliverable is. When A asks B to review a PR, B is the assignee, and when B hands the
work back B is the side being handed back from, even though the deliverable is itself a review. The same person
can be the assignee on one card and the creator on the next; the gates above are evaluated per card, so the
two never conflict. Only the creator reads `AssigneeHaveFeedback`, only the assignee reads
`ReviewHaveFeedback` — regardless of whether the task happens to be "review something".

Two things the code **does not** distinguish, although humans do:

- **Viewer vs. not-viewer, and nothing else.** `commentDispatch` ignores comments authored by the watcher's own
  Linear user (`dispatch.ts:96`). It has no notion of "stakeholder", "reviewer" or "team lead": any other author
  counts, which is why the gate is about the viewer's *side* rather than about who wrote the comment.
- **Who receives the dispatch.** Every dispatch goes to the project's **main worker session** — the one
  conversation the registry holds for that project (`dispatch.ts:66-70`). Moving a card to `AssigneeHaveFeedback`
  does not route anything to the requester's agent; it changes what a human sees and what the *worker* would be
  told if someone comments there. A creator-side card therefore still needs a registry session for its issue, or
  the dispatch is refused — the same refusal any card without a session gets.

## 2. What the watcher does, per situation

| Card situation | Watcher behaviour | Code |
| --- | --- | --- |
| In `queue`, no `backlogDispatched` marker | Added to that project's queue | `dispatch.ts:124-137` |
| In `queue`, marker already set | Nothing. The queue is rebuilt from the live snapshot every tick, so a card that merely **stays** in `Backlog` is not re-run | `dispatch.ts:133` |
| Seen in **any** status outside `queue` | Marker deleted, so a later return to `queue` is eligible again | `dispatch.ts:127` |
| Queued, then dispatched | `NEW-ISSUE`, then the id is removed from the queue; **at most one new card per tick** | `watcher.ts:294-305`, `dispatch.ts:179-188` |
| Queued, but the project is busy | Deferred while the project's session is `active` inside the busy TTL (default 30 min, `dispatch.ts:13`) — and this is **completely silent**: `nextNewIssueDispatch` returns before `runCard`, so no note is posted. The `DEFERRED_CAP` note comes from a different path: the doubao harness's deferred *outcome*, after three consecutive deferrals (`watcher.ts:183-185`) | `dispatch.ts:63-65`, `dispatch.ts:156-159` |
| In `feedback`, latest comment is new and non-viewer, and the role gate allows it | `FEEDBACK`; the comment id is recorded only **after** a successful dispatch | `dispatch.ts:95-100`, `watcher.ts:264-283` |
| In `feedback`, the role gate refuses (`ReviewHaveFeedback` where the viewer is only the filer, `AssigneeHaveFeedback` where the viewer is only the assignee) | Nothing. The comment is left unprocessed, so moving the card to the other side later still delivers it | `dispatch.ts:89-98`, `watcher.ts:283` |
| In `feedback`, latest comment is the viewer's, or already processed | Nothing. A viewer comment can therefore **mask** an older non-viewer comment indefinitely | `dispatch.ts:73` |
| Latest comment body is `[CHECK-PROGRESS]` / `[CHECK-AGENTS]` | Delivered as a control command, not as prose | `dispatch.ts:97-98` |
| Enters `revision` (transition observed) | `REVISION`, even with no comment; the comment is consumed so it cannot also arrive as `FEEDBACK` | `dispatch.ts:108-112`, `watcher.ts:277-283` |
| `ReviewHaveFeedback`, the viewer holds the card | Assignee answers: `FEEDBACK` on a new non-viewer comment | `types.ts:132`, `watcher.ts:283` |
| `ReviewHaveFeedback`, the viewer filed it but does not hold it | Silent — the feedback is addressed to whoever holds the card | `dispatch.ts:89-98` |
| `AssigneeHaveFeedback`, the viewer filed the card | The creator answers: `FEEDBACK`, read from the `--creator me` listing rather than the `--assignee me` one | `linear.ts:151-163`, `watcher.ts:316-324` |
| `AssigneeHaveFeedback`, the viewer is only the assignee | Silent — that direction is the assignee path | `dispatch.ts:89-98` |
| `ReviewAccepted` | `FEEDBACK` on a new non-viewer comment; no comment, no dispatch | `types.ts:142-157` |
| `ReadyForReview` | **Inert under the default config.** It is the reviewer's reading zone | `types.ts:135-140` |
| `Done` / `Canceled` / `Duplicate` | Outside `queue`: marker cleared, nothing dispatched | `dispatch.ts:127` |

Ordering inside one tick (`watcher.ts:240-330`): two listings are read (issues assigned to the viewer, and issues
the viewer created), the feedback/revision loop runs **first** over every visible card, then the creator-side loop,
then the single new-issue dispatch. So a card that gets a `FEEDBACK` this tick does not also consume the
tick's one new-issue slot, and `ReviewRejected` — which sits in **both** `feedback` and `revision` — resolves as
`REVISION` (revision is checked before the feedback gate, and it consumes the comment).

Three consequences that are easy to miss:

- **Only the latest comment is delivered, and only if a non-viewer wrote it.** Ten comments become one
  `FEEDBACK`; the nine older ones are never replayed, editing an already-processed comment does not re-send it,
  and a newer viewer comment hides an older non-viewer one entirely.
- **`ReadyForReview` comments are inert by default.** People write "LGTM", "睇過 OK", "等我睇下" there, and none
  of that is work. The instruction is the status move. This is a **default configuration**, not a law of the
  code: put `ReadyForReview` in `--feedback-status` and every "LGTM" spins the worker up again (that is exactly
  what happened before 0.1.5).

  Inert means inert **to this watcher's dispatch**, not "nobody will ever read it". The reviewer is the one who
  listens on this status, and their tooling is not this watcher: a reviewer agent that wakes on new comment
  activity does pick the comment up. So a comment written while the card sits on `ReadyForReview` does not
  dispatch to the worker while the card sits here; it may reach a reviewer whose tooling watches comments — which
  is the correct audience, and the reason this is not a lost handoff.

  Splitting that claim by its evidence, because only half of it is ours: the code half is `watcher.ts:256` — the
  comment loop `continue`s unless the status is in `policy.feedback` or the card is entering `revision` (that
  exception is the whole point of §6) — and that is a fact about our dispatch. The
  other half (the reviewer's own reader waking on comment activity) is **not in this repo** and cannot be
  anchored here; it is observed behaviour in the NIN workflow. Treat the code half as normative and this half as
  observation.
- **Cards outside the watcher's scope are not seen at all.** With `--project-id` set, a card in another project
  never gets its marker cleared and never has its transition observed.
- **A card assigned to somebody else is only half-seen.** It is read for the creator-side statuses (§1.1) and for
  nothing else: it is never queued, never `REVISION`-ed, and never recorded in `lastSeenStatus`. That is deliberate —
  the viewer filed it, so it is not the viewer's work to start.

## 3. The silent failure modes

### 3.1 A comment on a status nobody reads

If the card sits on a status that is not in `feedback` (and is not a pending `revision` entry), a comment is
stored in Linear and delivered nowhere. The card looks alive — it moves, it collects comments — and the worker
never sees any of it. It is inert *as an instruction*: the watcher still clears the backlog marker while
passing through, and a later `REVISION` transition still dispatches on its own.

This is why `Todo` is a trap in our workflow: it is in none of the three lists, so a card parked there is
visible to humans and invisible to every agent.

The hand-off statuses used to be in the same hole, and the failure was easy to miss because the card *looked*
answered — a reviewer had written a full review on `ReviewHaveFeedback`, the status was a `started` type, and no
worker was ever woken (NIN-563, NIN-575, 2026-12-17). They are defaults now, with the role gate of §1.1 deciding
which side a comment is addressed to. What is still outside every list: `Todo`, `Triage`, the agent state markers
(`Agent-idle`, `Agent-working`), and every completed/canceled status.

### 3.2 Re-`Backlog` that nobody re-picks

`backlogDispatched` is cleared when the card is **seen** outside `queue` — not when it leaves, and not because
time passed (`dispatch.ts:91-104`). So:

- Card goes `Backlog` → `InProgress` → `Backlog`, and a tick observed the excursion: the marker is gone, the
  card is **re-queued**. Re-queued is not re-dispatched on demand: it waits its turn behind the busy gate and
  the one-per-tick rule (§2). ✅ *(quality-of-service, not a guarantee)*
- Card goes `Backlog` → … → `Backlog` entirely between two ticks (watcher stopped, long tick, or a quick
  human/AI round trip): the marker was never cleared, so **nothing happens**, and moving it to `Backlog` again
  changes nothing. ❌
- Card sat in `Backlog` the whole time and someone re-set `Backlog`: nothing, by design — otherwise a card
  nobody has picked yet would be dispatched on every tick.

Absence of observation is not evidence of departure. That is why an **already-picked** card must be woken
through a feedback status, not through `Backlog` again — unless you have just watched it leave the queue and
come back.

### 3.3 A `REVISION` that exists for one tick only

`revisionDispatch` fires on a **change** of observed status, and "no observation yet" counts as a change:
`previousStatus` is `undefined` the first time a card is seen, and `dispatch.ts:87` only blocks
`previousStatus === status`. So a card already sitting in a revision status fires once when the watcher first
sees it, and again any time it re-enters scope.

The problem is the other direction. `lastSeenStatus` is written for every visible card at the end of the tick
(`watcher.ts:243-244`), and also immediately after a successful dispatch (`watcher.ts:217`). It is **not**
rolled back when the dispatch is refused or deferred. So a rejection that arrives while the project is busy, or
that is refused for any reason, has its transition recorded anyway and is **never retried** — the "do it again"
instruction is lost, silently. The same happens if you add a status to `--revision-status` after the watcher has
already seen a card sitting in it.

## 4. Handoff recipes

The general rule is one line: **the receiver's status, plus a comment.** The exception — the one people get
wrong — is the handback.

| Who you are | Who you need | What to do |
| --- | --- | --- |
| Requester / reviewer handing work **to** the worker | worker | Move to `ReviewHaveFeedback` (default now) or `InProgress`, and comment what to change — the worker is the assignee, so the assignee gate delivers it |
| Worker handing work **back** for review | reviewer / requester | Move to **`ReadyForReview`** — the status move is the whole signal, and a comment there is inert by default (§2). Comment for the human record and for the reviewer, not to wake the worker |
| Worker has a question | requester | `AssigneeHaveFeedback` + comment. If the worker filed the card and still holds it, the creator gate wakes it (one-sided gate, §1.1); if the requester filed the card, the answer reaches the worker only when the card moves to one of its `feedback` statuses (§5.2) |
| Requester answers | worker | `AssigneeHaveFeedback` + comment is enough when the worker filed the card; otherwise back to the worker's `feedback` status + comment |
| Nobody has started it yet | worker | New card: born in `Triage` via CLI/API, so move it to **`Backlog`** *and* assign it — the only moment `Backlog` is the right answer, and assigning without the move wakes nobody (§6) |

Mistakes, not exceptions: using `ReviewHaveFeedback` for worker→reviewer (that name is reviewer→worker in our
workflow); re-`Backlog` a card that has already been picked, unless you watched it leave the queue and come
back (§3.2); park anything in `Todo`; rely on a comment alone.

## 5. Deployment checklist

1. List every status your **agents write** and every status **humans comment on**, and put each one in `queue`,
   `feedback` or `revision` — **except** the reviewer's reading zone. Keeping `ReadyForReview` out of
   `feedback` is a deliberate default (§2); adding it back un-does the 0.1.5 fix. For every status you leave
   out, write down that you mean it to be inert.
2. Decide what `AssigneeHaveFeedback` is for, because the two models behave differently:
   - **Role-gated two-way — the default.** It is in `feedback` with the `creator` gate, so the answer reaches the
     side that asked and nobody else. A card the worker filed is read from the `--creator me` listing, which costs
     one extra listing per tick, and its pages grow with the number of cards the viewer filed, capped at 20 pages / 5000 cards — a listing that fails or hits the cap now degrades to "no creator side this tick" instead of aborting the tick (§7).
   - **Parking spot.** Remove it from `--feedback-status`: the card then sits until a human answers and moves it
     back. Nothing dispatches from that status, so an old unprocessed comment cannot be delivered late.
   The default is a deployment policy you can override, not a code law: pass `--feedback-status` / the two gate
   flags and the watcher follows them.
3. The watcher itself writes `AssigneeHaveFeedback` only on one path: the `PREEMPTED_ESCALATE` note in the
   **doubao** harness (`watcher-notes.ts:83`), which is the §4.3.1 "hand it to a human" step. That note is
   posted at most once per 6 hours (`watcher-notes.ts:25,75`), and the stamp is recorded **before** the status
   move (`watcher-notes.ts:80-84`) — so if the move fails it logs `ESCALATE_STATUS_FAILED` and neither the
   comment nor the move is retried inside that 6-hour window. This is a human notification, not a dispatch: it
   does not need `AssigneeHaveFeedback` to be in `feedback` for the escalation to be visible.
4. Pass the lists explicitly rather than relying on the defaults, so the mapping is reviewable:

```sh
linear-watcher ... \
  --queue-status "Backlog" \
  --feedback-status "InProgress,InReview,ReviewRejected,ReviewHaveFeedback,AssigneeHaveFeedback,ReviewAccepted" \
  --revision-status "ReviewRejected" \
  --assignee-feedback-status "ReviewHaveFeedback" \
  --creator-feedback-status "AssigneeHaveFeedback"
```

   `ReviewRejected` is in **both** the feedback and revision defaults (`types.ts:144-145`). Dropping it from
   `--feedback-status` makes follow-up comments on a rejected card inert; dropping it from `--revision-status`
   makes the rejection itself need a comment. A card that is **already** sitting on `ReviewRejected` when you
   deploy still fires once — first sight counts as entry (§3.3) — and goes quiet only if the watcher had already
   observed it there, for example because you added the status to `--revision-status` afterwards.
5. Keep `queue` and `feedback` disjoint. A status in both is not merely redundant: the feedback loop runs
   first, so a card that is both queued and fresh gets `FEEDBACK` and then `NEW-ISSUE` **in the same tick**.
6. Remember the capacity rules (§2): one new card per tick per watcher, plus the busy gate. A queued card is
   *queued*, not "dispatched immediately".

## 6. Our (NIN) mapping

"Who it addresses" is the workflow meaning — who a human expects to act. The **dispatch** column is what the
code does, and it only ever goes to the project's main worker session.

| Status | Type | Workflow meaning | Watcher dispatch (default config) |
| --- | --- | --- | --- |
| `Backlog` | backlog | the assignee, **once**, when the card is new | `NEW-ISSUE`, at most once per card (marker rules in §3.2) |
| `Todo` | unstarted | nobody | none — in no list; do not park work here |
| `Triage` | triage | nobody — this is where a card is **born**, not where work waits for a taker | none |
| `InProgress` | started | the worker (comments here reach it) | `FEEDBACK` on a new non-viewer comment |
| `InReview` | started | the worker (comments here reach it) | `FEEDBACK` on a new non-viewer comment |
| `ReviewHaveFeedback` | started | **creator → assignee**: the delivery came back with changes wanted | `FEEDBACK` on a new non-viewer comment, when the viewer is the assignee (§1.1) |
| `ReviewRejected` | unstarted | the worker: rejected, do it again | `REVISION` on entry; `FEEDBACK` for follow-up comments (both are defaults) |
| `ReadyForReview` | completed | the reviewer / requester: reading zone | **none** — deliberately not a feedback status (§2) |
| `ReviewAccepted` | completed | the owner, for closing out | `FEEDBACK` on a new non-viewer comment (no gate); no comment, no dispatch |
| `AssigneeHaveFeedback` | started | **assignee → creator**: a question or a gap is waiting | `FEEDBACK` on a new non-viewer comment, when the viewer is the creator (§1.1) |
| `Agent-idle` | backlog | an agent's own state marker | none |
| `Agent-working` | started | an agent's own state marker | none |
| `Done` | completed | nobody | none; marker cleared |
| `Canceled` | canceled | nobody | none; marker cleared |
| `Duplicate` | duplicate | nobody | none; marker cleared |

Two rows in that table are traps in practice, and both are about creation rather than dispatch:

- A card created from the CLI or the API is born in `Triage`. It is not in `queue`, so **assigning it dispatches
  nothing** — the assignee is never woken. Set the assignee *and* move it to `Backlog`; only the move into
  `queue` produces `NEW-ISSUE`. `Triage` is a creation default, not a stage of your workflow.
- `Todo` is equally silent, and has no watcher-driven way out: it is in no list at all. Neither status is a "hold here and
  someone will pick it up later" status, and the watcher will never complain that a card is sitting in either.

Where that comes from, in code rather than in style (all of it on `main` after PR #44, 0.3.7):

- Visibility is not dispatch. `linear.ts:126-138` reads *every* issue assigned to the viewer with no status
  filter, so a `Triage` card is in `visible` on every tick — and still does nothing, because both dispatch
  gates are status gates: `queueNewIssues` only adds statuses in `policy.queue` and prunes everything else
  (`dispatch.ts:124-137`, gates at `127` and `132`), and the comment loop `continue`s before
  `commentDispatch` unless the status is in `policy.feedback`, the role gate allows it, or the card is entering
  `revision` (`watcher.ts:256-258`).
- The creator side is a *second listing* (`linear.ts:151-163`): `issue list --creator me`. The CLI returns the
  creator only as a filter, never as a per-issue field, so membership in that listing is the signal.
- `Triage` and `Todo` are in none of the three default lists (`types.ts:142-157`: `queue: ['Backlog']`,
  `feedback: ['InProgress', 'InReview', 'ReviewRejected', 'ReviewHaveFeedback', 'AssigneeHaveFeedback', 'ReviewAccepted']`,
  `revision: ['ReviewRejected']`), which is exactly
  why assignment alone cannot wake anyone in this watcher. Nothing special-cases `triage` as a *type*: `statusType`
  is parsed and validated (`validate.ts:64`) and no dispatch gate reads it, so every gate is an exact string
  compare on the status name. (Said narrowly — "no gate reads it", not "nothing reads it", which these sources do
  not prove.)

## 7. Known gaps

- **Hand-back wording is part of the contract, so it moved with the code.** Before this release every hand-back
  said `ReviewHaveFeedback`, whoever wrote it; that string is gated now, so the prose had to move with it:
  `COORDINATOR.md`'s hand-back paragraph names both directions actor-first (creator → `ReviewHaveFeedback`,
  assignee → `AssigneeHaveFeedback`) and `docs/SETUP.md` repeats it next to the policy table. Any other text
  still telling an assignee to "hand back with `ReviewHaveFeedback`" is stale — for that actor the status is
  `AssigneeHaveFeedback`, or the card wakes its own author and nobody moves.
- **A failed creator listing also mutes creator-gated cards in the assigned loop.** The degrade path treats the
  authored set as empty for the tick, and a self-filed card's `creator` side is read from that set, so a
  `AssigneeHaveFeedback` card the viewer both filed and holds waits one more tick. Nothing is lost (the comment is
  unprocessed, so the next tick retries) and the assignee side is untouched.
- **Two logins during the migration (transitional, delete this bullet once they are one).** The gate compares
  against the Linear account the watcher runs as, so a card filed by *a different* account and then assigned to
  that account reads as a delegate card: it is in the `--assignee me` listing only, and the answer has to come
  back through `ReviewHaveFeedback` (assignee gate), never `AssigneeHaveFeedback` — that direction would look for
  the creator and find someone else. Once ADPC logs in as the same account that files the cards, creator and
  assignee are the same identity again and both directions work as documented; until then, check which account
  opened a card before choosing the hand-back status.

- **A record with no session id yet is in flight, not corrupt.** The Doubao adapter writes its record at
  `pending.phase: "intent"` and fills `sessionId` only once the run reports one, so for the length of a run the file
  legitimately reads `sessionId: null` (NIN-604 held it 04:32:30→04:51:52 on 2026-12-18; NIN-605 the same). The v2
  store types the field `string | null`: a *first dispatch's* blank record is written `unverified`, while retired,
  reopened and orphaned records also carry `sessionId: null` and keep whatever state they were written with — `null`
  is not a defect on read. The legacy v1 reader (`parseRegistry`, used by the tick and by `releaseClaim`) now
  **drops** such a record instead of throwing: a throw there stopped the whole tick for every card, which is how one
  in-flight dispatch poisoned the registry (`registry.agents[7].sessionId must be a non-empty string`, remeasured on
  `adpc watcher dry-run`). Three things worth knowing when reading the output: the dry-run `record:` line has two
  shapes, `none (first dispatch)` and `<state>, session <id|(none)>`, and it has been seen to print the first for a
  card whose record does exist but has no id yet (NIN-605, 2026-12-18 05:05Z) — so that line is not proof the record
  is missing, check the file; a second spawn is held off by the `pending` intent only for the 60-second
  `PENDING_SETTLING` grace, and after that by the workspace and issue locks plus the evidence/overdue path, not by
  the status alone; and a dropped record is invisible to the v1 busy and candidate checks, so moving a workspace from
  the Doubao harness to OpenCode while a run is in flight could re-dispatch that card — a migration case, not a tick.

- **A card whose status could not be read is kept, and nothing acts on it.** linear-cli 0.1.0 intermittently
  answers `issue list` with `ok: true` and nodes that keep id, title, project, assignee and dates but come back
  `status: null, statusType: null` — a different NIN-* on every call (measured 2026-12-21: 11 of 20 nodes on
  `--limit 20`, 97 of 98 on `--limit 250` while the hourly quota was tight, and even a single `issue get` flipped
  between `Backlog` and `null` on consecutive calls). Throwing on the null was the wrong shape: it killed the whole
  tick, so the watcher stayed `running` with a fresh heartbeat and dispatched nothing — seven consecutive
  `POLL_ERROR issues[37].status must be a non-empty string` (a different index every tick), and no restart helped
  because every fresh tick hit it again. The contract is now: the page is **re-read** up to twice (the nulls move
  between calls, so a retry usually fills them in), and if they persist the card is parsed with `statusUnknown`
  set — it keeps its queue slot and its `lastSeenStatus` entry, it never joins the queue from nothing, and it is
  never dispatched, because "I could not read the state" is not evidence the card is still queueable. A non-string
  `status`/`statusType` (a number, an object) still throws: that is a schema change, and printing a remedy for a
  partial response would not help it. Same rule for the monitor card: an unreadable status is reported, never
  written over from a guess. Reading the log: one `POLL_PARTIAL n of m issues came back without a status` line
  means the tick degraded but ran; the previous failure mode had no line at all, only a dead queue.

- **Unobserved excursion** (§3.2): a card that leaves and re-enters `queue` between two ticks is not
  re-queued. Fixing it means persisting observed status history rather than one marker.
- **Lost `REVISION`** (§3.3): a rejected transition that is refused, deferred, or invisible for a tick is never
  retried, because the transition is recorded regardless of the dispatch outcome.
- **Comment delivery is "latest only"**: no replay, a newer viewer comment masks an older non-viewer one, and
  editing a processed comment does not re-send it.
- **Capacity is invisible on the board**: a card can wait behind the busy gate and the one-per-tick rule with
  nothing posted at all — the busy gate has no note; the `DEFERRED_CAP` note after three ticks belongs to the doubao
  harness's deferred outcome, not to that gate.
- **Scope**: cards outside the watched project(s) are not seen at all — no marker clearing, no transitions.
- **`ReadyForReview` inert is configuration**, not enforced code; nothing warns you if you add it to `feedback`.
- Status names are matched as exact strings, including case, and only by name — never by status *type*, so a
  workflow rename is a silent change of meaning until the flags are updated.
- Nothing validates that the lists are disjoint, or that the `AssigneeHaveFeedback` model you chose is coherent
  with the rest of your config. Both are checklist items (§5), not enforced behaviour.
- **The creator is a listing, not a field.** `linear issue list` reports `assigneeId` but no creator, so §1.1's
  creator gate costs a second listing per tick (`--creator me`, unbounded page count up to the 20-page cap). A
  cheaper gate would need a per-issue creator field the CLI does not expose yet.
- **A creator-side card still needs a session.** The gate decides *whether* to wake the viewer, not *where* the
  dispatch goes: a card the viewer filed and a person replied to is dispatched into the project's main worker
  session, and a card with no registry session is refused like any other. For a request the viewer filed against
  a different agent, that refusal is the honest answer — the card belongs to that agent's watcher, not this one.
