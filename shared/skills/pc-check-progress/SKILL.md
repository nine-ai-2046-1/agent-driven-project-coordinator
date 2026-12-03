---
name: pc-check-progress
description: Handle a CHECK-PROGRESS notification by asking the worker for that Linear issue to post a progress comment.
---

# CHECK-PROGRESS

Arguments: `[ID]` — one argument is enough.

1. If `ID` matches `^NIN-\d+$`, use it as `ISSUE_ID`. Otherwise resolve the project ID and auto-select the oldest issue already assigned to a worker for that project. Never ask the user. Find the registry record whose `issueIds` contains `ISSUE_ID`.
2. If none matches, say so and do not guess.
3. Follow up on that record's `sessionId`: ask the worker to post a 5-part auditable progress comment on `ISSUE_ID` (via `adpc progress` or matching template):
   1. Changed summary + files
   2. Why / linked acceptance criterion
   3. Exact command + `exit=<code>` + `>=3` lines of proof output
   4. Unresolved risks
   5. Single next step
   Ping-style updates ("still working", "milestone verified" without proof) are forbidden.
4. Update `updatedAt` on the record. If the worker reports it is done, set `status: "idle"`.
5. Reply briefly; do not reproduce the progress comment in the parent session.

Full protocol: `~/.project-coordinator/COORDINATOR.md`.
