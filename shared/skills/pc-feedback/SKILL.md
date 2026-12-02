---
name: pc-feedback
description: Handle a FEEDBACK notification by asking the worker for that Linear issue to read stakeholder comments before further action.
---

# FEEDBACK

Arguments: `[ID]` — one argument is enough.

1. If `ID` matches `^NIN-\d+$`, use it as `ISSUE_ID`. Otherwise resolve it as a project ID (URL → slug → `get_project`) and ask the user which issue is meant when several workers match. Find the registry record whose `issueIds` contains `ISSUE_ID`.
2. If none matches, say so and do not guess.
3. Follow up on that record's `sessionId`: tell it to read the stakeholder feedback comment on `ISSUE_ID` first, acknowledge it in a Linear comment, and only then continue or revise work.
4. Do not summarise the feedback yourself; the worker reads the source issue.
5. Update `updatedAt` and reply briefly.

Full protocol: `~/.project-coordinator/COORDINATOR.md`.
