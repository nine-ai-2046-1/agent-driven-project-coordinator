# Tasks

Status: design only. No runtime file changes in this change folder yet.
Revised after review round 1 (NIN-538): the reviewer's seven "must be written before P1 starts"
items are now §1.3–§1.6 and the P1 tasks below, not future work.

## 1. Design baseline

- [x] 1.1 Record the decisions that differ from the OpenCode adapter (session identity, preemption, permission profile, asset destinations) in `design.md`.
- [x] 1.2 Capture the probe log (17 executions against `doubao 2.39.1`) with the exact outcomes used by each decision.
- [x] 1.3 Define the issue-keyed mapping (registry schema v2 with `projectId`, `workspace`, `state`, `host`, `briefHash`, `attempt`, `pending`), the issue lock and workspace lock, the preflight + echo identity check, the verdict matrix and the `unverified` outcome, and the session lifecycle state machine (`active` / `unverified` / `orphaned` / `retired`).
- [x] 1.4 Reject ACP with a written rationale **and its cost** (§4.4), instead of deferring it, so no later change re-litigates it from memory.
- [ ] 1.5 Run the probes owed in `design.md` Appendix B (A1 deleted-session resume, A2 killed-run resumability, A3 `--list` depth, A4 `WORKER.md` read, A5 skills loaded headless, A6 real dispatch duration, A7 `-C` vs `AGENTS.md`, A8 commit/push/PR capability). Resolve each into `design.md` or into `known-gaps.md` — a probe that is skipped must leave a written gap, never a silent assumption.
- [ ] 1.6 Align the capability map (`design.md` §5.1) with `shared/docs/known-gaps.md`: `--agent` has no counterpart, commands are not installed, skills may not load headless, `-C` may not be authoritative for `AGENTS.md`.
- [ ] 1.7 `openspec validate adpc-doubao-harness --strict` passes and every requirement has at least one scenario.

## 2. P1 — harness registration and CLI dispatch

- [ ] 2.1 Add `doubao` to `HarnessName`, the `--harness`/`--target` validators, and the setup name list; verify an unknown value still fails with the same error text, and that the support matrix no longer implies three dispatch-capable harnesses.
- [ ] 2.2 Extend `setup-probe.ts`: binary `doubao`, version floor, `sessionLifecycle: true` only when the version floor is met, reason string citing the probe evidence.
- [ ] 2.3 Extend `setup-assets.ts`: skills → `~/.agents/skills/<name>/SKILL.md`, worker role → `~/.project-coordinator/WORKER.md`, no command assets; verify the manifest records exactly those paths and nothing under `~/.config/doubao`. Verify re-running setup is idempotent and that an existing user-owned `AGENTS.md` is left byte-identical.
- [ ] 2.4 Extend the record to schema v2 and make writes safe: `.tmp` + fsync + rename, `.bak` of the previous file, mode `0600`, `schemaVersion` checked on read. Verify a truncated file, a foreign `schemaVersion` and a hand-edited record all fail closed with a written reason.
- [ ] 2.5 Implement `pending` intent: written before spawn/resume (kind, dispatchId, attempt, briefHash, host, pid), cleared only by a verdict; at the next tick a `pending` past the dispatch timeout becomes `unverified`, never a blind retry.
- [ ] 2.6 Implement `locks/<issueId>.lock` (atomic `O_CREAT|O_EXCL`, stale on dead pid / expired deadline / foreign host, sorted multi-issue acquisition) and verify: a brand-new issue dispatched by two ticks in a row spawns **one** session; a stale lock is reclaimed; two entry points into one multi-issue record do not deadlock.
- [ ] 2.7 Implement `locks/workspace.lock` held for the whole dispatch, so P1 runs one dispatch per workspace; verify two issues in one workspace serialise instead of sharing a tree, and that the second is deferred with a reason rather than dropped.
- [ ] 2.8 Implement the Doubao dispatcher: preflight `--list` (existence + `updated_at` external-activity check + listing-window rule), spawn without `--resume` capturing `session_id`, resume with the echo check, verdict matrix, `unverified` on crash/kill/unparseable JSON, raw stdout tail logged.
- [ ] 2.9 Reuse `runWithTimeout` so the timeout signals the process group; verify a killed dispatch leaves no `doubao` descendant and no unreclaimable lock, and that `DISPATCH_TIMEOUT:` reaches the watcher as a timeout, not a generic failure.
- [ ] 2.10 Implement the session lifecycle transitions (`active` / `unverified` / `orphaned` / `retired`) including the Done/Canceled grace window and the reopen rule (new session, `previousSessionId` kept).
- [ ] 2.11 Enforce the host rule: a record written by another host is not dispatched from this one unless explicitly allowed; verify the registry is empty on a second machine and the operator gets a clear refusal instead of a duplicate session.
- [ ] 2.12 Implement the version policy: `cliVersion` per record and per run, below the tested floor refuses dispatch, above it warns once per tick and proceeds.
- [ ] 2.13 Turn `--dry-run` into a decision report (§9.1 of `design.md`) and verify by test that it opens no session, writes no registry, takes no lock and posts no comment.
- [ ] 2.14 Ship read-only `adpc doctor`: registry schema, session existence via `--list`, duplicate mappings, orphaned locks, overdue `pending`, CLI version, host mismatch. Non-zero exit on findings, no repair path.
- [ ] 2.15 Add `integrations/doubao/install.sh` mirroring the OpenCode installer against the Doubao destinations.
- [ ] 2.16 Update docs: `docs/SETUP.md` support matrix, `README.md` quick start, `shared/docs/{setup,developer,known-gaps,user}.md`, `docs/SECURITY.md` (cloud transcripts, always-allow profile, and Linear briefs as an attack path), plus the breaking-change migration note for the removed `P-NIN-22` default.
- [ ] 2.17 Tests: `coordinator-adapter.test.ts`, `setup-probe.test.ts`, `dispatch.test.ts`, `doctor.test.ts`, `test-setup.sh`, `test-adapter.sh`, plus one fake `doubao` fixture scripting the envelope for spawn / resume / preemption / denial / unparseable output / deleted session.
- [ ] 2.18 End-to-end gate: one real Linear card implemented end to end by a Doubao worker, driven by the watcher, with the delivery comment carrying masked `tool_calls` evidence.
- [ ] 2.19 Version bump (`node packages/adpc/scripts/bump-version.mjs minor`) once runtime code lands; the design-only PR carries the `skip-version-bump` label instead.

## 3. Watcher scope — optional project id

- [ ] 3.1 Make `--project-id` optional in `options.ts`/`cli.ts`/`watcher-lifecycle.ts` **and delete the silent `P-NIN-22` default**; accept `--all-projects` as an explicit alias; verify `start`, `restart`, `status` and `stop` all work in both modes.
- [ ] 3.2 Print the resolved scope at startup (`scope: all assigned issues` / `scope: project P-NIN-22`) and record it in the manifest as `{"kind":"all","explicit":true|false}` or `{"kind":"project","projectId":…}`; verify a forgotten flag is visible in the first log line and in `status --json`.
- [ ] 3.3 Drop the `--project` filter from the poll read in all-projects mode and partition the result by each issue's own project id; verify one Linear read per tick and unchanged partition behaviour for a project-scoped watcher.
- [ ] 3.4 Keep the state file keys as real project ids and verify a scope switch neither replays the Backlog nor loses `backlogDispatched`/`lastSeenStatus`.
- [ ] 3.5 Enforce one dispatch per tick across the whole scope; verify two queued projects produce one dispatch per tick.
- [ ] 3.6 Remove the starvation path: rotate the per-tick scan start (persisted in the state file), skip busy projects instead of stopping at the first, and cap consecutive `DEFERRED` per issue with an escalation comment when the cap is hit.
- [ ] 3.7 Keep the control-plane guard meaningful: `pc-start-coordinator`/`pc-stop-coordinator` either still require a project id or compare by workspace, so the monitor project can still be refused.
- [ ] 3.8 Extend the monitor exclusion from "project id equality" to "the issue's project is not the monitor project"; verify a monitor card is invisible in all-projects mode.
- [ ] 3.9 Document the consequence: in all-projects mode any card assigned to the watcher account is in scope, and an unrelated card is dispatched once before anyone notices.

## 4. P2 — Dispatcher interface, isolation and repair

- [ ] 4.1 Extract `Dispatcher` (discover / spawn / resume / busy) so `opencode` and `doubao` implementations are interchangeable and the `DISPATCH_TIMEOUT: opencode dispatch` regex in `watcher.ts` becomes harness-neutral.
- [ ] 4.2 Report per-session queue state (`DEFERRED: session busy`, `SESSION_MISSING`, `SESSION_CONFUSED`, `unverified`) in `watcher status --json`, so an operator can tell "nothing queued" from "waiting on a live run".
- [ ] 4.3 Add per-issue worktrees (`projects/<project-id>/worktrees/<issueId>`) so more than one dispatch per workspace becomes safe; only then relax the P1 workspace lock.
- [ ] 4.4 Add `adpc doctor --repair`: backup, then interactive fixes only — never infer a session's owner from `title` or `updated_at`, never auto-spawn to "fix" a mapping.
- [ ] 4.5 Document the human read-back path (§4.5 of `design.md`) in `shared/docs/user.md`, including that bare `--resume` needs a TTY and automation must pass the id.
- [ ] 4.6 Adversarial verification: two dispatches on one workspace never share a tree and never preempt a live run; a killed run leaves a reclaimable lock, not a blocked session; an external app turn is detected as `externalActivity`.
- [ ] 4.7 Rejected, recorded for the future: an ACP sidecar. Do not implement it unless the local locks are shown insufficient in real use.
- [ ] 4.8 Gap found while designing: the watcher manifest records `projectKey` + `canonicalCwd` but not the Linear `projectId`, so a restart depends on the operator remembering `--project-id`. Persist `projectId` in the manifest and surface it in `watcher status --json`.

## 5. P3 — Doubao-specific value

- [ ] 5.1 Replace the timeout-only liveness signal with `--output-format stream-json` for Doubao sessions.
- [ ] 5.2 Per-card permission/model profile (`plan` mode for read-only cards, `--effort` for heavy cards), with Auto remaining the default.
- [ ] 5.3 Cross-device `AGENT-LIST` fed by `--list --json`, marked best-effort because listings are eventually consistent.
- [ ] 5.4 `-p -` stdin briefs so dispatch text never appears in `ps` or shell history.
