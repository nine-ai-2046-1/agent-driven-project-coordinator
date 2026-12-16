# Status contract — how a Linear status becomes an instruction

This is the operator- and agent-facing contract for the polling watcher. It documents what the code in
`integrations/linear-watcher/src/` actually does, because three separate silent failures have already cost
real time: a comment on the wrong status, a card moved back to `Backlog` that nobody re-picked, and an
escalation written to a status nobody was listening to.

Normative sources, in order: `src/types.ts` (`StatusPolicy`, defaults), `src/dispatch.ts` (the four decisions),
`src/validate.ts` (flags), `src/watcher-notes.ts` (what the watcher itself writes).

## 1. The status is the instruction; the comment is only the payload

A comment never wakes anyone on its own. The watcher decides what to deliver from the card's **status** first,
and the comment only travels as the body of that decision.

Three lists decide everything (`StatusPolicy`, `types.ts:79-99`):

| List | Default | What entering/sitting here means |
| --- | --- | --- |
| `queue` (`--queue-status`) | `Backlog` | "new work, nobody has started it" → `NEW-ISSUE`, once |
| `feedback` (`--feedback-status`) | `InProgress`, `InReview`, `ReviewRejected` | "the latest stakeholder comment is work" → `FEEDBACK` |
| `revision` (`--revision-status`) | `ReviewRejected` | "this was rejected, do it again" → `REVISION` once on entry, no comment needed |

Every list is a per-deployment flag (`validate.ts:236-239`). A renamed workflow is a config change, not a code
change — but a status that is in **none** of the three lists is inert: the watcher will still see the card,
still clear the backlog marker, and still deliver nothing.

## 2. What the watcher does, per situation

| Card situation | Watcher behaviour | Code |
| --- | --- | --- |
| In `queue`, no `backlogDispatched` marker | Queues, then dispatches `NEW-ISSUE` and sets the marker | `dispatch.ts:94-106`, `watcher.ts:34` |
| In `queue`, marker already set | Nothing. The queue is rebuilt from the live snapshot every tick, so a card that merely **stays** in `Backlog` is never re-run | `dispatch.ts:103` |
| Seen in **any** status outside `queue` | Marker is deleted | `dispatch.ts:97` |
| In `feedback`, latest stakeholder comment is new | `FEEDBACK` once; the comment id is recorded in `processedComments` | `dispatch.ts:65-70` |
| In `feedback`, latest comment already processed, or authored by the viewer | Nothing | `dispatch.ts:66` |
| Enters `revision` (transition observed) | `REVISION` once, even with no comment | `dispatch.ts:78-81` |
| `ReadyForReview` | **Inert by design.** It is the reviewer's reading zone | `types.ts:89-95` |
| `Done` / `Canceled` / `Duplicate` | Outside `queue`: marker cleared, nothing dispatched | `dispatch.ts:97` |

Two consequences that are easy to miss:

- **Only the latest stakeholder comment is ever delivered.** Ten comments become one `FEEDBACK`, and the nine
  older ones are never replayed. If the instruction matters, put it in the newest comment.
- **`ReadyForReview` is deliberately not a feedback status.** People write "LGTM", "睇過 OK", "等我睇下" there,
  and none of that is work. The instruction is the status move.

## 3. The two silent failure modes

### 3.1 A comment on a status nobody reads

If the card sits on a status that is not in `feedback`, a comment is stored in Linear and delivered nowhere. The
card looks alive (it moves, it gets comments) and the worker never sees any of it.

This is the failure that makes `Todo` a trap in our workflow: it is in none of the three lists, so a card parked
there is visible to humans and invisible to every agent.

### 3.2 Re-`Backlog` that nobody re-picks

`backlogDispatched` is cleared when the card is **seen** outside `queue` — not when it leaves, and not because
time passed (`dispatch.ts:90-93`). So:

- Card goes `Backlog` → `InProgress` → `Backlog`, and a tick observed the excursion: **re-dispatched.** ✅
- Card goes `Backlog` → … → `Backlog` entirely between two ticks (watcher stopped, long tick, or a quick
  human/AI round trip): the marker was never cleared, so **nothing happens**, and moving it to `Backlog` again
  changes nothing. ❌
- Card sat in `Backlog` the whole time and someone re-set `Backlog`: nothing, by design — otherwise a card
  nobody has picked yet would be dispatched on every tick.

Absence of observation is not evidence of departure. That is why "already picked" cards must be woken through
`feedback`, never through `Backlog` again.

## 4. Handoff recipes

The rule is one line: **the receiver's status, plus a comment.**

| Who you are | Who you need | What to do |
| --- | --- | --- |
| Requester / reviewer handing work **to** the worker | worker (assignee) | Move to a `feedback` status the worker listens on, and comment what to change |
| Worker handing work **back** | reviewer / requester | Move to the reviewer's `feedback` status (`ReviewHaveFeedback` in our workflow) and comment what was done |
| Worker has a question | requester | `AssigneeHaveFeedback` + comment |
| Requester answers | worker | back to the worker's `feedback` status + comment |
| Nobody has started it yet | worker | new card, `Backlog`, assigned — this is the **only** moment `Backlog` is the right answer |

Never: re-`Backlog` a card that has already been picked; park anything in `Todo`; rely on a comment alone.

## 5. Deployment checklist

1. List every status your agents **write** and every status humans **comment on**, and make sure each is in one
   of the three lists.
2. The watcher itself writes `AssigneeHaveFeedback` when it escalates (`watcher-notes.ts:83`). If that name is
   not in `feedback`, the watcher's own handoff is unlistened — the card will sit there until a human moves it.
3. Pass the lists explicitly rather than relying on the defaults, so the mapping is reviewable:

```sh
linear-watcher ... \
  --queue-status "Backlog" \
  --feedback-status "InProgress,InReview,ReviewHaveFeedback,AssigneeHaveFeedback" \
  --revision-status "ReviewRejected"
```

4. Remember that a status in **both** `queue` and `feedback` fires both paths: a new card would be dispatched as
   `NEW-ISSUE` and then, on the next tick, its comments would start arriving as `FEEDBACK`. Keep the lists
   disjoint unless that is exactly what you want.

## 6. Our (NIN) mapping

| Status | Who is being addressed | Notes |
| --- | --- | --- |
| `Backlog` | the assignee, **once**, when the card is new | one-shot intake; never a way to wake someone who already picked the card |
| `InProgress` | the worker itself | progress; in `feedback`, so comments here reach the worker |
| `InReview` | the worker itself | same as `InProgress` |
| `ReviewHaveFeedback` | the worker (reviewer left feedback to act on) | must be in `--feedback-status` |
| `ReadyForReview` | the requester / owner | the reviewer's reading zone; comments here are inert |
| `AssigneeHaveFeedback` | the requester | the worker has a question; the watcher also uses it to escalate |
| `ReviewAccepted` | the owner, for closing out | outside all three lists; nothing is dispatched |
| `Todo` | nobody | not in any list — do not park work here |

## 7. Known gaps

- A card that leaves and re-enters `queue` between two ticks is not re-dispatched (§3.2). Fixing it means
  persisting the *observed* status history rather than a single marker; not done, because a marker that expires
  on time alone would re-run cards that simply waited.
- Status names are matched as exact strings, including case. A workflow rename is a silent change of meaning
  until the flags are updated.
- Nothing here validates that the lists are disjoint or that the escalation status is listened to; both are
  checklist items (§5), not enforced behaviour.
