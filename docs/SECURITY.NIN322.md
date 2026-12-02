# Security Audit — NIN-322 coordinator adapters

## Scope

- Issue: NIN-322
- Components: OpenCode explicit session discovery/resume, project-local session metadata, watcher start/stop delegation, unsupported Copilot/Cursor lifecycle, CLI exit behavior
- Date: 2026-12-02

## Controls

- OpenCode resume uses fixed argv `opencode run --session <ses_...>` in the canonical project directory; `-c/--continue` and session creation are prohibited.
- `adpc-session.json` must be regular, user-owned, schema-valid, bound to the exact canonical CWD and harness, and refer to an ID returned by project-scoped `opencode session list --format json`.
- No fallback is made to `agent-registry.json`, worker sessions, a global “last” session, or a fresh unrelated session.
- Start calls the single NIN-321 `startWatcher` implementation. Stop calls `stopWatcher` first; session metadata is marked inactive only after watcher stop is confirmed.
- Copilot/Cursor start and stop fail with exit code 3 before any filesystem/process side effect; static setup remains independent.
- Session output diagnostics are redacted and fixed-size; shell interpolation is disabled for all OpenCode subprocesses.
- Displayed timestamps default to fixed UTC+8; persisted timestamps remain ISO UTC. P-NIN-24 monitor behavior is out of scope and absent.

## Adversarial verification

Tests cover explicit resume/no `-c`, missing metadata, malformed IDs, wrong project and harness, non-discoverable session, unsupported adapter side-effect isolation, watcher failure preventing active metadata, stop delegation, and byte-for-byte worker registry preservation.

## Findings

No unresolved high or critical finding is known. Residual risks:

1. OpenCode accepts `--session` as “continue, or create if absent”; ADPC independently requires pre-discovery in the exact project, so an absent ID cannot reach that code path.
2. If OpenCode executes `/pc-start-coordinator` and watcher start subsequently fails, the interactive session may have adopted dispatcher behavior while ADPC reports incomplete activation. Operator action is retry watcher start or run `/pc-stop-coordinator`; no false active metadata is persisted.
3. Stop deliberately performs watcher termination before the session stop prompt; if OpenCode prompt delivery fails after watcher stop, watcher state is stopped and session metadata remains active for operator recovery.

## Verification

- `npm --prefix packages/adpc run check`
- `packages/adpc/test-adapter.sh`
- watcher/setup/installer regression E2E
- both package npm audits
- OpenSpec strict validation and changed-path review
