---
name: pc-stop-coordinator
description: Gracefully retire the current dispatcher session and stop it acting on coordinator notifications.
---

# Stop coordinator

1. Flush the current state to `agent-registry.json`: update `updatedAt`, and mark this dispatcher's own session state as inactive if the session ID is known.
2. Do not change worker records except to refresh timestamps or status you can verify.
3. Reply with one short line confirming the dispatcher role is stopped and that worker sessions are untouched.

After this skill runs, messages shaped like `{TYPE} [ID]` are treated as ordinary conversation until `pc-start-coordinator` is invoked again.
