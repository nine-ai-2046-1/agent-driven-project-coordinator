# Status contract — how a Linear status becomes an instruction

This is the operator- and agent-facing contract for the polling watcher. It documents what the code in
`integrations/linear-watcher/src/` actually does, because silent failures here have already cost real time: a
comment on the wrong status, a card moved back to `Backlog` that nobody re-picked, an escalation written to a
status nobody was listening to, and a rejection that only existed for one tick.

Line numbers are for `main` = `b02c3da`; any later merge that touches these four files shifts them, so re-check
the anchors in the same PR that moves the code (an out-of-date anchor is how this document first went wrong). Normative sources, in order: `src/types.ts` (`StatusPolicy`,
defaults), `src/dispatch.ts` (the decisions), `src/watcher.ts` (order and persistence), `src/validate.ts`
(flags), `src/watcher-notes.ts` (what the watcher itself writes). If they disagree with this file, the code
wins and this file is the bug.

## 1. The status is the instruction; the comment is only the payload

A comment never wakes anyone on its own. The watcher decides what to deliver from the card's **status** first,
and the comment only travels as the body of that decision.

Three lists decide everything (`StatusPolicy`, `types.ts:83-90`; defaults `types.ts:99-103`):

| List | Default | What it means |
| --- | --- | --- |
| `queue` (`--queue-status`) | `Backlog` | "new work, nobody has started it" → `NEW-ISSUE`, at most once |
| `feedback` (`--feedback-status`) | `InProgress`, `InReview`, `ReviewRejected` | "a new comment by someone other than the watcher is work" → `FEEDBACK` |
| `revision` (`--revision-status`) | `ReviewRejected` | "this was rejected, do it again" → `REVISION` on entry, no comment needed |

Every list is a per-deployment flag (`validate.ts:240-246`). A renamed workflow is a config change, not a code
change — but a status in **none** of the three lists is inert: the watcher still sees the card, still clears
the backlog marker (`dispatch.ts:104`), and delivers nothing.

Two things the code does **not** distinguish, although humans do:

- **Viewer vs. not-viewer.** `commentDispatch` ignores comments authored by the watcher's own Linear user
  (`dispatch.ts:73`). It has no notion of "stakeholder", "requester" or "reviewer". Any other author counts.
- **Who receives the dispatch.** Every dispatch goes to the project's **main worker session** — the one
  conversation the registry holds for that project (`dispatch.ts:66-70`). Moving a card to `AssigneeHaveFeedback`
  does not route anything to the requester's agent; it changes what a human sees and what the *worker* would be
  told if someone comments there.

## 2. What the watcher does, per situation

| Card situation | Watcher behaviour | Code |
| --- | --- | --- |
| In `queue`, no `backlogDispatched` marker | Added to that project's queue | `dispatch.ts:91-114` |
| In `queue`, marker already set | Nothing. The queue is rebuilt from the live snapshot every tick, so a card that merely **stays** in `Backlog` is not re-run | `dispatch.ts:110` |
| Seen in **any** status outside `queue` | Marker deleted, so a later return to `queue` is eligible again | `dispatch.ts:104` |
| Queued, then dispatched | `NEW-ISSUE`, then the id is removed from the queue; **at most one new card per tick** | `watcher.ts:207-220`, `dispatch.ts:156-165` |
| Queued, but the project is busy | Deferred while the project's session is `active` inside the busy TTL (30 min, `dispatch.ts:13`); three consecutive deferrals post one `[DEFERRED]` note | `dispatch.ts:63-65`, `dispatch.ts:156-159` |
| In `feedback`, latest non-viewer comment is new | `FEEDBACK`; the comment id is recorded only **after** a successful dispatch | `dispatch.ts:72-77`, `watcher.ts:193-194` |
| In `feedback`, latest comment is the viewer's, or already processed | Nothing. A viewer comment can therefore **mask** an older non-viewer comment indefinitely | `dispatch.ts:73` |
| Latest comment body is `[CHECK-PROGRESS]` / `[CHECK-AGENTS]` | Delivered as a control command, not as prose | `dispatch.ts:74-75` |
| Enters `revision` (transition observed) | `REVISION`, even with no comment; the comment is consumed so it cannot also arrive as `FEEDBACK` | `dispatch.ts:85-89`, `watcher.ts:184-188` |
| `ReadyForReview` | **Inert under the default config.** It is the reviewer's reading zone | `types.ts:92-98` |
| `Done` / `Canceled` / `Duplicate` | Outside `queue`: marker cleared, nothing dispatched | `dispatch.ts:104` |

Ordering inside one tick (`watcher.ts:177-224`): the feedback/revision loop runs **first** over every visible
card, then the single new-issue dispatch. So a card that gets a `FEEDBACK` this tick does not also consume the
tick's one new-issue slot, and `ReviewRejected` — which sits in **both** `feedback` and `revision` — resolves as
`REVISION` (revision is checked before the feedback gate, and it consumes the comment).

Three consequences that are easy to miss:

- **Only the latest non-viewer comment is ever delivered.** Ten comments become one `FEEDBACK`; the nine older
  ones are never replayed, and editing an already-processed comment does not re-send it.
- **`ReadyForReview` comments are inert by default.** People write "LGTM", "睇過 OK", "等我睇下" there, and none
  of that is work. The instruction is the status move. This is a **default configuration**, not a law of the
  code: put `ReadyForReview` in `--feedback-status` and every "LGTM" spins the worker up again (that is exactly
  what happened before 0.1.5).
- **Cards outside the watcher's scope are not seen at all.** With `--project-id` set, a card in another project
  never gets its marker cleared and never has its transition observed.

## 3. The silent failure modes

### 3.1 A comment on a status nobody reads

If the card sits on a status that is not in `feedback` (and is not a pending `revision` entry), a comment is
stored in Linear and delivered nowhere. The card looks alive — it moves, it collects comments — and the worker
never sees any of it. It is inert *as an instruction*: the watcher still clears the backlog marker while
passing through, and a later `REVISION` transition still dispatches on its own.

This is why `Todo` is a trap in our workflow: it is in none of the three lists, so a card parked there is
visible to humans and invisible to every agent.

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

`lastSeenStatus` is written for every visible card at the end of the tick (`watcher.ts:223`), and also
immediately after a successful dispatch (`watcher.ts:197`). It is **not** rolled back when the dispatch is
refused or deferred. So a rejection that arrives while the project is busy, or that is refused for any reason,
has its transition recorded anyway and is **never retried** — the "do it again" instruction is lost, silently.

## 4. Handoff recipes

The general rule is one line: **the receiver's status, plus a comment.** There is exactly one exception, and it
is the one people get wrong.

| Who you are | Who you need | What to do |
| --- | --- | --- |
| Requester / reviewer handing work **to** the worker | worker | Move to a `feedback` status the worker listens on (`InProgress`), and comment what to change |
| Worker handing work **back** for review | reviewer / requester | Move to **`ReadyForReview`** — this is the exception: the status move is the whole signal, and a comment there is inert by default (§2). Comment for the human record, not to wake anyone |
| Worker has a question | requester | `AssigneeHaveFeedback` + comment (see §5.2 for what that status does and does not do) |
| Requester answers | worker | Back to the worker's `feedback` status + comment |
| Nobody has started it yet | worker | New card, `Backlog`, assigned — the **only** moment `Backlog` is the right answer |

Never: use `ReviewHaveFeedback` for worker→reviewer (that name is reviewer→worker in our workflow); re-`Backlog`
a card that has already been picked; park anything in `Todo`; rely on a comment alone.

## 5. Deployment checklist

1. List every status your **agents write** and every status **humans comment on**, and put each one in `queue`,
   `feedback` or `revision` — **except** the reviewer's reading zone. Keeping `ReadyForReview` out of
   `feedback` is a deliberate default (§2); adding it back un-does the 0.1.5 fix. For every status you leave
   out, write down that you mean it to be inert.
2. Decide what `AssigneeHaveFeedback` is for, because the two models behave differently:
   - **Parking spot (recommended).** Leave it **out** of `feedback`. The worker asks a question and the card
     sits until a human answers and moves it back to `InProgress`. Nothing dispatches from that status, so an
     old unprocessed comment cannot be delivered late.
   - **Two-way channel.** Put it in `feedback`, and then any non-viewer comment there dispatches `FEEDBACK` to
     the **worker** — not to the requester — without moving the card. If you choose this, the recipe in §4
     ("requester answers → back to the worker's status") is redundant, and stale comments written before the
     escalation can be delivered to the worker that was just escalated away from.
3. The watcher itself writes `AssigneeHaveFeedback` only on one path: the `PREEMPTED_ESCALATE` note in the
   **doubao** harness (`watcher-notes.ts:83`), which is the §4.3.1 "hand it to a human" step. That note is
   posted at most once per 6 hours (`watcher-notes.ts:25,75`), and if the status move fails it logs
   `ESCALATE_STATUS_FAILED` instead of retrying. This is a human notification, not a dispatch: it does not need
   `AssigneeHaveFeedback` to be in `feedback` for the escalation to be visible.
4. Pass the lists explicitly rather than relying on the defaults, so the mapping is reviewable:

```sh
linear-watcher ... \
  --queue-status "Backlog" \
  --feedback-status "InProgress,InReview,ReviewRejected,ReviewHaveFeedback" \
  --revision-status "ReviewRejected"
```

   `ReviewRejected` is in **both** the feedback and revision defaults (`types.ts:101-102`). Dropping it from
   `--feedback-status` makes follow-up comments on a rejected card inert; dropping it from `--revision-status`
   makes the rejection itself need a comment. A card that is **already** sitting on `ReviewRejected` when you
   deploy gets no transition (`dispatch.ts:87` requires `previousStatus !== status`), so it needs a move or a
   comment to be picked up.
5. Keep `queue` and `feedback` disjoint unless you mean it: a status in both queues `NEW-ISSUE` the first time
   and then delivers comments as `FEEDBACK` on later ticks.
6. Remember the capacity rules (§2): one new card per tick per watcher, plus the busy gate. A queued card is
   *queued*, not "dispatched immediately".

## 6. Our (NIN) mapping

"Who it addresses" is the workflow meaning — who a human expects to act. The **dispatch** column is what the
code does, and it only ever goes to the project's main worker session.

| Status | Type | Workflow meaning | Watcher dispatch (default config) |
| --- | --- | --- | --- |
| `Backlog` | backlog | the assignee, **once**, when the card is new | `NEW-ISSUE`, at most once per card (marker rules in §3.2) |
| `Todo` | unstarted | nobody | none — in no list; do not park work here |
| `Triage` | — | nobody yet | none |
| `InProgress` | started | the worker itself | `FEEDBACK` on a new non-viewer comment |
| `InReview` | started | the worker itself | `FEEDBACK` on a new non-viewer comment |
| `ReviewHaveFeedback` | started | **reviewer → worker**: the reviewer wants changes | `FEEDBACK` only if you add it to `--feedback-status`; not a default |
| `ReviewRejected` | unstarted | the worker: rejected, do it again | `REVISION` on entry; `FEEDBACK` for follow-up comments (both are defaults) |
| `ReadyForReview` | completed | the reviewer / requester: reading zone | **none** — deliberately not a feedback status (§2) |
| `ReviewAccepted` | completed | the owner, for closing out | none |
| `AssigneeHaveFeedback` | started | **worker → requester**: a question is waiting | none under the parking-spot model (§5.2); `FEEDBACK` to the *worker* if you add it to `feedback` |
| `Agent-idle` | backlog | an agent's own state marker | none |
| `Agent-working` | started | an agent's own state marker | none |
| `Done` | completed | nobody | none; marker cleared |
| `Canceled` | completed | nobody | none; marker cleared |
| `Duplicate` | completed | nobody | none; marker cleared |

## 7. Known gaps

- **Unobserved excursion** (§3.2): a card that leaves and re-enters `queue` between two ticks is not
  re-queued. Fixing it means persisting observed status history rather than one marker.
- **Lost `REVISION`** (§3.3): a rejected transition that is refused or deferred is never retried, because the
  transition is recorded regardless of the dispatch outcome.
- **Comment delivery is "latest only"**: no replay, a viewer comment masks an older non-viewer one, and editing
  a processed comment does not re-send it.
- **Capacity is invisible on the board**: a queued card can wait behind the busy gate and the one-per-tick rule
  with no comment saying so (only `[DEFERRED]` after three ticks).
- **Scope**: cards outside the watched project(s) are not seen at all — no marker clearing, no transitions.
- **`ReadyForReview` inert is configuration**, not enforced code; nothing warns you if you add it to `feedback`.
- Status names are matched as exact strings, including case, and only by name — never by status *type*, so a
  workflow rename is a silent change of meaning until the flags are updated.
- Nothing validates that the lists are disjoint, or that the escalation status is listened to. Both are
  checklist items (§5), not enforced behaviour.
