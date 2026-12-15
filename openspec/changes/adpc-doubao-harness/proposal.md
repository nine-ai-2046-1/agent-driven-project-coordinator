# Proposal — Doubao CLI as a first-class harness

## Why

ADPC registers three harness names (`opencode`, `copilot`, `cursor`), but only **OpenCode has a
dispatch implementation**; `copilot` and `cursor` are setup/asset entries. Every project that runs on
Doubao CLI (the agent that already owns the Linear work on this account) is therefore outside the
dispatcher: no `pc-start-coordinator`, no watcher dispatch, no registry.

Doubao CLI 2.39.1 does expose enough to close that gap, but the shape does not match
OpenCode's: sessions are **not** bound to a directory, there is no `session list --format
json` carrying a `directory` field, and a second `--resume` on a busy session **preempts**
the run in flight instead of joining it. Copying the OpenCode adapter would import
assumptions the CLI does not satisfy.

## What Changes

- Add `doubao` as a fourth `HarnessName` (and only the second harness with a real dispatch path) in
  the existing adapter layer: capability map, probe, setup assets, coordinator adapter, dispatch.
- Make `--project-id` optional: with an id the watcher serves that project only; without one — or with
  the explicit `--all-projects` alias — it serves every issue assigned to its Linear account, grouped by
  each issue's own project, still one dispatch per tick. The resolved scope is printed at startup,
  recorded in the watcher manifest and reported by `status --json`, so a forgotten flag is visible on
  the first read rather than weeks later.
- Replace "directory proves session ownership" with an **issue-keyed mapping table** in
  `agent-registry.json`, extended to `schemaVersion: 2` (project id, workspace, state, host, brief
  hash, attempt): one session per issue, one workspace per Linear project, no per-issue folders.
  Writes are backup-first and atomic, and every dispatch records a `pending` intent so a crash is a
  detectable state rather than an invisible one.
- Verify identity in **two phases**: a `--list` preflight before the spawn/resume (the only check that
  can still refuse) and the resume echo afterwards as a last line of defence.
- Make the run verdict a **matrix** over `exit code × is_error × subtype × permission_denials`, with an
  explicit `unverified` outcome for a crash, a kill or an unparseable envelope — instead of
  `exit 0 && !is_error` alone, which cannot express a degraded or unknown run.
- Serialise concurrency **per workspace** in P1 (one live dispatch per workspace) **and** lock per
  issue (`<issueId>.lock`, taken before the registry read), because a session-keyed lock protects
  nothing on a brand-new card and a session lock cannot stop two runs sharing one git tree.
- Fix the unattended invocation profile: `--permission-mode always_allow`, no `--model` (Auto),
  `-C <workspace>`, brief as one prompt argument, timeout and process-group kill inherited from the
  existing `runWithTimeout` helper.
- Install Doubao static assets where the CLI actually reads them: `~/.agents/skills/`
  globally, plus `~/.project-coordinator/WORKER.md` for the worker role. No command assets,
  because the protocol already accepts plain text as its slash command — with a capability map that
  says what a brief may no longer rely on.
- Add `--dry-run` decision output (which issue, resume or spawn, workspace, lock state, brief hash,
  profile) that provably opens no session and writes nothing, and a **read-only** `adpc doctor` in P1
  (registry schema, session existence, duplicate mappings, stale locks, CLI version, host). Repair
  stays in P2 and never guesses a session's owner.
- Do **not** adopt ACP (`doubao acp serve`). A dispatch is a single synchronous call, the session id
  is captured by the dispatcher, preemption is handled by the locks, and a terminal session is the same
  conversation the app already shows — so a control plane would add a daemon and a second code path for
  no operational gain. The price (a server-enforced busy error degrades to a local convention) is
  written down in `design.md` §4.4, and the probe evidence is kept in case that changes.

## Capabilities

### New Capabilities

None. This change extends three existing capability specs.

### Modified Capabilities

- `coordinator-adapter`: adds the Doubao session-record schema, two-phase identity check, verdict
  matrix, issue lock, workspace serialisation, invocation profile and version policy.
- `agent-setup`: adds Doubao asset destinations, states which assets are intentionally not installed,
  and requires the load path to be verified rather than assumed.
- `watcher-lifecycle`: makes the project scope optional and reportable, adds preflight and fairness
  rules so a busy project cannot starve the queue.

## Impact

- Code: `packages/adpc/src/{setup-types,setup-probe,setup-assets,setup,options,init,coordinator-adapter}.ts`,
  `integrations/linear-watcher/src/{dispatch,watcher,cli}.ts`, new `integrations/doubao/install.sh`,
  new read-only `adpc doctor`.
- Tests: adapter, probe, setup, dispatch, doctor and e2e scripts; one fake-CLI fixture scripting the
  envelope for spawn / resume / preemption / denial / unparseable output.
- Docs: `docs/SETUP.md` support matrix, `docs/SECURITY.md` (cloud-stored transcripts, always-allow
  profile and the brief-as-attack-path note), `README.md`,
  `shared/docs/{setup,developer,known-gaps,user}.md`.
- Behaviour: OpenCode, Copilot and Cursor paths are unchanged; no existing session record, manifest or
  state file changes shape. **Breaking for watcher invocations that relied on the silent `P-NIN-22`
  default** — that default is removed, so a watcher started without a flag now serves every assigned
  issue, loudly, instead of one project, silently. Migration note in the changelog.
- Security posture: unattended Doubao workers run with approvals disabled **and** with the CLI
  sandbox effectively open, on briefs assembled from Linear text that other workspace members can
  write. Accepted under an explicit deployment model — one authorised operator on one machine, never a
  public or multi-tenant distribution — and documented as an attack path, not a hidden default.
- Versioning: the runtime PR bumps `packages/adpc`; this design-only PR carries `skip-version-bump`.
