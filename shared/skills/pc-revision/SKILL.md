---
name: pc-revision
description: Handle a REVISION notification by sending the worker back to a Linear issue that a human rejected, with the rejection comment as the brief.
---

# REVISION

Arguments: `[ID]` — one argument is enough.

A `REVISION` arrives when a card **enters** a rejected state (default `ReviewRejected`). It means a human read the
delivery and said "not this": the work is not accepted, and the card is not a dead end. The rejection comment is
the brief.

1. If `ID` matches `^NIN-\d+$`, use it as `ISSUE_ID`. Otherwise resolve the project ID and pick the oldest record
   whose `issueIds` contains an issue currently in the rejected state. Never ask the user.
2. Find the registry record whose `issueIds` contains `ISSUE_ID`.
3. If none matches, spawn or append a worker for that project first (the same path `FEEDBACK` uses), then follow up.
4. Tell the worker: read the **latest** stakeholder comment on `ISSUE_ID` (the rejection reason) before touching
   code, restate what was wrong in one line, then do the rework. Move the card back to `InProgress` immediately so
   the state machine shows the rework is under way.
5. Do not summarise or reinterpret the rejection yourself; the worker reads the source comment. Do not treat
   `REVISION` as "start over": the earlier delivery is context, not a mistake to discard.
6. Update `updatedAt` and reply briefly.

If the same rejection keeps coming back (a `ReviewRejected` → `REVISION` → `ReviewRejected` loop), stop after the
second attempt, post a comment naming the conflict, and leave the card in `ReviewRejected` for a human decision.

Full protocol: `~/.project-coordinator/COORDINATOR.md`.
