# Tasks

Status: design only. No runtime file changes in this change folder yet.

## 1. Design baseline

- [x] 1.1 Record the four decisions that differ from the OpenCode adapter (session identity, preemption, permission profile, asset destinations) in `design.md`.
- [x] 1.2 Capture the probe log (17 executions against `doubao 2.39.1`) with the exact outcomes used by each decision.
- [x] 1.3 Define the issue-keyed mapping (registry fields `harness`, `cliVersion`, `lastRun`), the per-session lock, the dispatch success criterion, and the fail-closed errors (`SESSION_CONFUSED`, `SESSION_MISSING`, `SESSION_ORPHANED`).
- [x] 1.4 Reject ACP with a written rationale instead of deferring it, so no later change re-litigates it from memory.
- [ ] 1.5 `openspec validate adpc-doubao-harness --strict` passes and every requirement has at least one scenario.

## 2. P1 — harness registration and CLI dispatch

- [ ] 2.1 Add `doubao` to `HarnessName`, the `--harness`/`--target` validators, and the setup name list; verify an unknown value still fails with the same error text.
- [ ] 2.2 Extend `setup-probe.ts`: binary `doubao`, version floor, `sessionLifecycle: true` only when the version floor is met, reason string citing the probe evidence.
- [ ] 2.3 Extend `setup-assets.ts`: skills → `~/.agents/skills/<name>/SKILL.md`, worker role → `~/.project-coordinator/WORKER.md`, no command assets; verify the manifest records exactly those paths and nothing under `~/.config/doubao`.
- [ ] 2.4 Implement the issue-keyed mapping in `agent-registry.json`: lookup `issueIds` first, then `projectId`, else spawn; write `sessionId`, `harness`, `cliVersion`, `lastRun` atomically. Verify a foreign harness, a foreign project, and a hand-edited record all fail closed.
- [ ] 2.5 Implement `locks/<sessionId>.lock` (acquire/release/stale detection on dead pid and expired deadline); verify a live lock defers, a stale lock is reclaimed, and two sessions in the same workspace do not block each other.
- [ ] 2.6 Implement the Doubao dispatcher: spawn without `--resume` captures `session_id` from the JSON envelope, later dispatches resume the recorded id and verify the echo; success requires `exit 0 && is_error === false`; `permission_denials` is surfaced, not swallowed.
- [ ] 2.7 Add `integrations/doubao/install.sh` mirroring the OpenCode installer against the Doubao destinations.
- [ ] 2.8 Update docs: `docs/SETUP.md` support matrix, `README.md` quick start, `shared/docs/{setup,developer,known-gaps}.md`, and a `docs/SECURITY.md` section covering cloud-stored transcripts and the always-allow profile.
- [ ] 2.9 Tests: `coordinator-adapter.test.ts`, `setup-probe.test.ts`, `dispatch.test.ts`, `test-setup.sh`, `test-adapter.sh`, plus one fake `doubao` fixture that scripts the JSON envelope for spawn / resume / preemption / denial.
- [ ] 2.10 End-to-end gate: one real Linear card implemented end to end by a Doubao worker, driven by the watcher, with the delivery comment carrying `tool_calls` evidence.
- [ ] 2.11 Version bump (`node packages/adpc/scripts/bump-version.mjs minor`) once runtime code lands; the design-only PR carries the `skip-version-bump` label instead.

## 3. Watcher scope — optional project id

- [ ] 3.1 Make `--project-id` optional in `options.ts`/`cli.ts`/`watcher-lifecycle.ts` **and delete the silent `P-NIN-22` default**; verify `watcher start`, `restart`, `status` and `stop` all work with and without it, and that omitting it no longer watches the coordinator project.
- [ ] 3.2 Drop the `--project` filter from the poll read in all-projects mode and partition the result by each issue's own project id; verify one Linear read per tick and unchanged partition behaviour for a project-scoped watcher.
- [ ] 3.3 Keep the state file keys as real project ids and verify a scope switch neither replays the Backlog nor loses `backlogDispatched`/`lastSeenStatus`.
- [ ] 3.4 Enforce one dispatch per tick across the whole scope; verify two queued projects produce one dispatch per tick.
- [ ] 3.5 Keep the control-plane guard meaningful: `pc-start-coordinator`/`pc-stop-coordinator` either still require a project id or compare by workspace, so the monitor project can still be refused. Verify both a monitor-scoped workspace and an all-projects watcher are refused/limited correctly.
- [ ] 3.6 Extend the monitor exclusion from "project id equality" to "the issue's project is not the monitor project"; verify a monitor card is invisible in all-projects mode.
- [ ] 3.7 Record `scope` in the watcher manifest (`{"kind":"project","projectId":…}` or `{"kind":"all"}`) and surface it in `watcher status --json`; verify a restart re-derives the project id without retyping `--project-id`.
- [ ] 3.8 Document the consequence: in all-projects mode any card assigned to the watcher account is in scope.

## 4. P2 — Dispatcher interface and watcher neutrality

- [ ] 4.1 Extract `Dispatcher` (discover / spawn / resume / busy) so `opencode` and `doubao` implementations are interchangeable and the `DISPATCH_TIMEOUT: opencode dispatch` regex in `watcher.ts` becomes harness-neutral.
- [ ] 4.2 Report per-session queue state (`DEFERRED: session busy`, `SESSION_MISSING`, `SESSION_CONFUSED`) in `watcher status --json`, so an operator can tell "nothing queued" from "waiting on a live run".
- [ ] 4.3 Document the human read-back path (§4.1 of `design.md`) in `shared/docs/user.md`, including that bare `--resume` needs a TTY and automation must pass the id.
- [ ] 4.4 Adversarial verification: two dispatches on one session never preempt a live run; a killed run leaves a reclaimable lock, not a blocked session.
- [ ] 4.5 Rejected, recorded for the future: an ACP sidecar. Do not implement it unless the session lock is shown insufficient in real use.
- [ ] 4.6 Gap found while designing: the watcher manifest records `projectKey` + `canonicalCwd` but not the Linear `projectId`, so a restart depends on the operator remembering `--project-id`. Persist `projectId` in the manifest and surface it in `watcher status --json`.

## 5. P3 — Doubao-specific value

- [ ] 5.1 Replace the TTL-based staleness guess with `--output-format stream-json` liveness for Doubao sessions.
- [ ] 5.2 Per-card permission/model profile (`plan` mode for read-only cards, `--effort` for heavy cards), with Auto remaining the default.
- [ ] 5.3 Cross-device `AGENT-LIST` fed by `--list --json`, marked best-effort because listings are eventually consistent.
- [ ] 5.4 `-p -` stdin briefs so dispatch text never appears in `ps` or shell history.
