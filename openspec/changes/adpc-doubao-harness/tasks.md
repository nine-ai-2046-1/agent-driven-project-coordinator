# Tasks

Status: design only. No runtime file changes in this change folder yet.
Revised after review rounds 1 and 2 (NIN-538). Round 1's seven "must be written before P1 starts"
items are §1.3–§1.6 plus the P1 tasks below; round 2's five pre-P1 gates are §1.8 (already written
into `design.md` §2.3.1, §2.4.1, §3.2.1, §4.1) and the tasks that implement them.

## 1. Design baseline

- [x] 1.1 Record the decisions that differ from the OpenCode adapter (session identity, preemption, permission profile, asset destinations) in `design.md`.
- [x] 1.2 Capture the probe log (17 executions against `doubao 2.39.1`) with the exact outcomes used by each decision.
- [x] 1.3 Define the issue-keyed mapping (registry schema v2 with `projectId`, `workspace`, `state`, `host`, `briefHash`, `attempt`, two-phase `pending`, `contextBaselineAt`), the lock order and owner token, the preflight + echo identity check, the verdict matrix and the `unverified` outcome with its exit path, and the session lifecycle state machine (`active` / `unverified` / `orphaned` / `retired`).
- [x] 1.4 Reject ACP with a written rationale **and its cost** (§4.4), instead of deferring it, so no later change re-litigates it from memory.
- [x] 1.5 Run the probes owed in `design.md` Appendix B. **Done 2026-12-15:** A1 (deleted / never-existing id → two distinct error codes, probes 22–23), A3 (`--list --all`, `.result.sessions`, pinned-first ordering, second granularity, probe 20), A4 (`WORKER.md` read headless, probe 21), A5 (no auto-disclosure; a named skill works, probes 24/24b), A7 (`-C` authoritative on resume, probe 26), plus stdin briefs (probe 25). Still owed: A2 (killed run / server side), A6 (real dispatch duration), A8 (commit/push/PR), A9 (unauthenticated headless), A10 (brief size on stdin), A11 (`--all` growth).
- [ ] 1.6 Align the capability map (`design.md` §5.1) with `shared/docs/known-gaps.md`: `--agent` has no counterpart, commands are not installed, **skills are not auto-disclosed headless and must be named**, `cwd` is a hint only, `-C` is authoritative.
- [ ] 1.7 `openspec validate adpc-doubao-harness --strict` passes and every requirement has at least one scenario.
- [x] 1.8 Round 2's five gates written into the design: lock total order + owner token + reclaim/release semantics + heartbeat stale rule (§4.1); `unverified` exit flow and two-phase `pending` (§2.3.1, §2.1); outcome vs context trust as two axes with a post-run baseline (§2.4.1); scope expansion detection and `--all-projects` conflict (§2.2); dead-session classification in the matrix plus A4/A5 results and plan B (§3.2.1, §5).

## 2. P1 — harness registration and CLI dispatch

- [ ] 2.1 Add `doubao` to `HarnessName`, the `--harness`/`--target` validators, and the setup name list; verify an unknown value still fails with the same error text, and that the support matrix no longer implies three dispatch-capable harnesses.
- [ ] 2.2 Extend `setup-probe.ts`: binary `doubao`, version floor, `sessionLifecycle: true` only when the version floor is met, reason string citing the probe evidence.
- [ ] 2.3 Extend `setup-assets.ts`: skills → `~/.agents/skills/<name>/SKILL.md`, worker role → `~/.project-coordinator/WORKER.md`, no command assets; the installed `WORKER.md` and every brief **name** the `pc-*` skills they rely on, because headless runs do not auto-disclose them (probe 24). Verify the manifest records exactly those paths and nothing under `~/.config/doubao`; verify setup is idempotent and that an existing user-owned `AGENTS.md` is left byte-identical.
- [ ] 2.4 Extend the record to schema v2 and make writes safe: `.tmp` + fsync + rename, `.bak` of the previous file, mode `0600`, `schemaVersion` checked on read. Verify a truncated file, a foreign `schemaVersion` and a hand-edited record all fail closed with a written reason.
- [ ] 2.5 Implement two-phase `pending` intent: `intent` before the CLI call, `spawned` as soon as an id exists, cleared only by a verdict; at the next tick a `pending` past the dispatch timeout becomes `unverified`, never a blind retry.
- [ ] 2.6 Implement the locks as one mutex: `locks/workspace.lock` then `locks/<issueId>.lock` in sorted order, an owner token (`lockId`, `pid`, `pidStartedAt`, `host`), release only after re-reading and matching `lockId`, reclaim only by `rename`, and a stale rule of `max(2 × timeout, 3 × heartbeat)` against a 30 s `utimes` heartbeat. Verify: a brand-new issue dispatched by two ticks spawns **one** session; a healthy 15-minute run is never reclaimed; two simultaneous reclaimers leave exactly one owner; a reclaimed owner cannot delete its successor's lock; two entry points into one multi-issue record do not deadlock.
- [ ] 2.7 Keep the workspace lock held for the whole dispatch so P1 runs one dispatch per workspace; verify two issues in one workspace serialise, the second is `DEFERRED: workspace busy` rather than dropped, and no Linear call happens inside the lock.
- [ ] 2.8 Implement the Doubao dispatcher: preflight `--list --all` parsed at `.result.sessions` (existence, truncation → `unverified`), spawn without `--resume` capturing `session_id`, resume with the echo check, verdict matrix with **error-code classification before subtype** (`712017001` / `712017004` → `SESSION_MISSING`, interrupted-response → `preempted`), `unverified` on crash/kill/unparseable JSON, raw stdout tail logged.
- [ ] 2.9 Feed the brief through stdin (`-p -`): write, close, swallow `EPIPE` when the CLI exits early; verify `ps` shows no brief during a run, a 100 KB brief arrives intact (trailing marker echoed), and an early child exit is a failed run rather than a watcher crash.
- [ ] 2.10 Reuse `runWithTimeout` so the timeout signals the process group; verify a killed dispatch leaves no `doubao` descendant and no unreclaimable lock, and that `DISPATCH_TIMEOUT:` reaches the watcher as a timeout, not a generic failure.
- [ ] 2.11 Implement the session lifecycle transitions (`active` / `unverified` / `orphaned` / `retired`), the 24-hour grace window after Done/Canceled, the reopen rule (new session, `previousSessionId` kept 90 days), and the **`unverified` exit**: three evidence checks, auto-resolve only the three positive rows, never retry except on "run never started", never auto-clear the ambiguous row.
- [ ] 2.12 Record `contextTrust` as a second axis: capture `contextBaselineAt` after each verdict, flag `external-activity` past baseline + 120 s, set `suspect` on echo mismatch, and word the three card comments differently.
- [ ] 2.13 Enforce the host rule: a record written by another host is not dispatched from this one; verify doctor prints the §7.2 migration recipe, refuses to auto-adopt, and the operator gets a clear refusal instead of a duplicate session.
- [ ] 2.14 Implement the version policy: `cliVersion` per record and per run, below the tested floor refuses, above it warns **once per new version** (not per tick) and the warning is carried in `status --json`.
- [ ] 2.15 Turn `--dry-run` into a decision report (§9.1 of `design.md`, including scope, lock state, transport and `contextTrust`) and verify by test that it opens no session, writes no registry, takes no lock and posts no comment.
- [ ] 2.16 Ship read-only `adpc doctor`: registry schema, session existence via `--list --all`, duplicate mappings, records stuck in `unverified` with their evidence, stale-heartbeat and orphaned locks, overdue `pending`, CLI version, host mismatch with the migration recipe, manifest scope vs argv. Non-zero exit on findings, no repair path.
- [ ] 2.17 Add `integrations/doubao/install.sh` mirroring the OpenCode installer against the Doubao destinations.
- [ ] 2.18 Update docs: `docs/SETUP.md` support matrix, `README.md` quick start, `shared/docs/{setup,developer,known-gaps,user}.md` (no auto-disclosed skills, no custom agent, no commands, `-C` authoritative, host migration), `docs/SECURITY.md` (cloud transcripts, always-allow profile, Linear briefs as an attack path, brief never in argv), plus the breaking-change migration note for the removed `P-NIN-22` default.
- [ ] 2.19 Tests: `coordinator-adapter.test.ts`, `setup-probe.test.ts`, `dispatch.test.ts`, `doctor.test.ts`, `test-setup.sh`, `test-adapter.sh`, plus one fake `doubao` fixture scripting the envelope for spawn / resume / preemption / denial / unparseable output / deleted session / not-found id.
- [ ] 2.20 End-to-end gate: one real Linear card implemented end to end by a Doubao worker, driven by the watcher, with the delivery comment carrying masked `tool_calls` evidence.
- [ ] 2.21 Version bump (`node packages/adpc/scripts/bump-version.mjs minor`) once runtime code lands; the design-only PR carries the `skip-version-bump` label instead.

## 3. Watcher scope — optional project id

- [ ] 3.1 Make `--project-id` optional in `options.ts`/`cli.ts`/`watcher-lifecycle.ts` **and delete the silent `P-NIN-22` default**; accept `--all-projects` as an explicit alias; verify `start`, `restart`, `status` and `stop` all work in both modes.
- [ ] 3.2 Print the resolved scope at startup (`scope: all assigned issues` / `scope: project P-NIN-22`) and record it in the manifest as `{"kind":"all","explicit":true|false}` or `{"kind":"project","projectId":…}`; verify a forgotten flag is visible in the first log line and in `status --json`.
- [ ] 3.3 Implement the expansion gate: a start that would widen a recorded `project` scope to `all` without `--all-projects` exits non-zero with `SCOPE_EXPANDED` and writes nothing; `--project-id` with `--all-projects` exits with `SCOPE_CONFLICT`; a first start or a previously-`all` watcher proceeds. Verify both refusals leave the manifest untouched.
- [ ] 3.4 Drop the `--project` filter from the poll read in all-projects mode and partition the result by each issue's own project id; verify one Linear read per tick and unchanged partition behaviour for a project-scoped watcher.
- [ ] 3.5 Keep the state file keys as real project ids and verify a scope switch neither replays the Backlog nor loses `backlogDispatched`/`lastSeenStatus`.
- [ ] 3.6 Enforce one dispatch per tick across the whole scope; verify two queued projects produce one dispatch per tick.
- [ ] 3.7 Remove the starvation path: rotate the per-tick scan start with the index persisted in the state file, skip busy projects instead of stopping at the first, and cap consecutive `DEFERRED` per issue — one escalation comment at the cap, re-posted only when the reason changes or after 6 hours, never once per tick.
- [ ] 3.8 Keep the control-plane guard meaningful: `pc-start-coordinator`/`pc-stop-coordinator` either still require a project id or compare by workspace, so the monitor project can still be refused.
- [ ] 3.9 Extend the monitor exclusion from "project id equality" to "the issue's project is not the monitor project"; verify a monitor card is invisible in all-projects mode.
- [ ] 3.10 Document the consequence: in all-projects mode any card assigned to the watcher account is in scope, and an unrelated card is dispatched once before anyone notices — with the expansion gate as the only mechanical protection.

## 4. P2 — Dispatcher interface, isolation and repair

- [ ] 4.1 Extract `Dispatcher` (discover / spawn / resume / busy) so `opencode` and `doubao` implementations are interchangeable and the `DISPATCH_TIMEOUT: opencode dispatch` regex in `watcher.ts` becomes harness-neutral.
- [ ] 4.2 Report per-session queue state (`DEFERRED: workspace busy`, `SESSION_MISSING`, `SESSION_CONFUSED`, `unverified`, `contextTrust`) in `watcher status --json`, so an operator can tell "nothing queued" from "waiting on a live run".
- [ ] 4.3 Add per-issue worktrees (`projects/<project-id>/worktrees/<issueId>`) so more than one dispatch per workspace becomes safe; only then relax the P1 workspace lock, and re-size timeout, tick interval and busy window together once A6 lands.
- [ ] 4.4 Add `adpc doctor --repair`: backup, then interactive fixes only — never infer a session's owner from `title` or `updated_at`, never auto-spawn to "fix" a mapping, never auto-adopt a foreign host.
- [ ] 4.5 Document the human read-back path (§4.5 of `design.md`) in `shared/docs/user.md`, including that bare `--resume` needs a TTY and automation must pass the id.
- [ ] 4.6 Adversarial verification: two dispatches on one workspace never share a tree and never preempt a live run; a killed run leaves a reclaimable lock, not a blocked session; an external app turn is detected as `external-activity`; two preemptions trigger the reconcile pass and a third escalates to `AssigneeHaveFeedback`.
- [ ] 4.7 Rejected, recorded for the future: an ACP sidecar. Do not implement it unless the local locks are shown insufficient in real use.
- [ ] 4.8 Gap found while designing: the watcher manifest records `projectKey` + `canonicalCwd` but not the Linear `projectId`, so a restart depends on the operator remembering `--project-id`. Persist `projectId` in the manifest and surface it in `watcher status --json`.

## 5. P3 — Doubao-specific value

- [ ] 5.1 Replace the timeout-only liveness signal with `--output-format stream-json` for Doubao sessions.
- [ ] 5.2 Per-card permission/model profile (`plan` mode for read-only cards, `--effort` for heavy cards), with Auto remaining the default.
- [ ] 5.3 Cross-device `AGENT-LIST` fed by `--list --all`, marked best-effort because listings are eventually consistent and ordered pinned-first.
