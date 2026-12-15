# Proposal — Doubao CLI as a first-class harness

## Why

ADPC ships three harness integrations, but only OpenCode can drive a coordinator session
programmatically. Every project that runs on Doubao CLI (the agent that already owns the
Linear work on this account) is therefore outside the dispatcher: no `pc-start-coordinator`,
no watcher dispatch, no registry.

Doubao CLI 2.39.1 does expose enough to close that gap, but the shape does not match
OpenCode's: sessions are **not** bound to a directory, there is no `session list --format
json` carrying a `directory` field, and a second `--resume` on a busy session **preempts**
the run in flight instead of joining it. Copying the OpenCode adapter would import
assumptions the CLI does not satisfy.

## What Changes

- Add `doubao` as a fourth harness in the existing adapter layer (`HarnessName`, capability
  map, probe, setup assets, coordinator adapter, dispatch).
- Make `--project-id` optional: with an id the watcher serves that project only; without one it serves
  every issue assigned to its Linear account, grouped by each issue's own project, still one dispatch per tick.
- Replace "directory proves session ownership" with an **issue-keyed mapping table** in
  `agent-registry.json`: one session per issue, one workspace per Linear project, no per-issue
  folders. The dispatcher records the `session_id` that `--output-format json` returns and resumes
  exactly that id; the resume echo is the identity check.
- Make the dispatch success criterion `exit 0 AND is_error:false`, because a preempted run
  exits non-zero with `subtype:error_during_execution`.
- Add a per-session exclusive dispatch lock so the watcher never preempts a live run.
- Fix the unattended invocation profile: `--permission-mode always_allow`, no `--model`
  (Auto), `-C <workspace>`, brief as one prompt argument.
- Install Doubao static assets where the CLI actually reads them: `~/.agents/skills/`
  globally, plus `~/.project-coordinator/WORKER.md` for the worker role. No command assets,
  because the protocol already accepts plain text as its slash command.
- Do **not** adopt ACP (`doubao acp serve`). A dispatch is a single synchronous call, the session id
  is captured by the dispatcher, preemption is prevented by a session lock, and a terminal session is
  the same conversation the app already shows — so a control plane would add a daemon and a second
  code path for no operational gain. The probe evidence is kept in `design.md` in case that changes.

## Capabilities

### New Capabilities

None. This change extends two existing capability specs.

### Modified Capabilities

- `coordinator-adapter`: adds the Doubao session-record, dispatch, lock, and invocation-profile requirements.
- `agent-setup`: adds Doubao asset destinations and states which assets are intentionally not installed.

## Impact

- Code: `packages/adpc/src/{setup-types,setup-probe,setup-assets,setup,options,init,coordinator-adapter}.ts`,
  `integrations/linear-watcher/src/{dispatch,watcher,cli}.ts`, new `integrations/doubao/install.sh`.
- Tests: adapter, probe, setup, dispatch, and e2e scripts; one fake-CLI fixture.
- Docs: `docs/SETUP.md` support matrix, `docs/SECURITY.md` (cloud-stored transcripts),
  `README.md`, `shared/docs/{setup,developer,known-gaps}.md`.
- Behaviour: OpenCode, Copilot and Cursor paths are unchanged; no existing session record,
  manifest or state file changes shape.
- Security posture: unattended Doubao workers run with approvals disabled **and** with the CLI
  sandbox effectively open. Accepted under an explicit deployment model — one authorised operator
  and people already authorised on the same Doubao account and ADPC project, never a public or
  multi-tenant distribution — and documented, not a hidden default.
