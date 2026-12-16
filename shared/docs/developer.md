# Developer documentation — Project Coordinator

## Layout

```
<workspace>/
  COORDINATOR.md              protocol, single source of truth
  agent-registry.json         visible runtime state
  projects/<project-id>/      clone container
  shared/
    agents/project-coordinator.md
    skills/pc-*/SKILL.md
    commands/pc-*.md
    docs/                     this documentation
  install.sh                   public ADPC bootstrap
  packages/adpc/               global CLI, installer, setup, watcher lifecycle, adapters
  integrations/
    linear-watcher/            bundled polling engine
    setup.sh                   checkout-local compatibility path
    opencode/ copilot/ cursor/ compatibility installers
```

## Registry schema

```json
{
  "version": 1,
  "workspace": "/absolute/path",
  "updatedAt": "ISO-8601 or null",
  "agents": [
    {
      "projectRef": "original user string",
      "projectId": "P-NIN-22",
      "issueIds": ["NIN-123"],
      "sessionId": "ses_...",
      "title": "[P-NIN-22] NIN-123 — NEW-PROJECT",
      "status": "active | idle | deactivated",
      "lastType": "NEW-PROJECT",
      "createdAt": "ISO-8601",
      "updatedAt": "ISO-8601"
    }
  ]
}
```

## ID detection and resolution

1. If `^NIN-\d+$`: issue ID. Derive the project with `get_issue` → `projectId` (UUID) → `get_project(UUID)` → canonical `P-XXX`.
2. If URL: take path, strip trailing `/overview`, `/issues`, `/`, take segment after `/project/` → slug.
3. If `^P-[A-Z]+-\d+$`: canonical project ID, use directly.
4. Otherwise: treat as project slug.
5. Call Linear MCP `get_project` with slug or ID. Full URLs are not accepted by `get_project`.
6. A project-only ID is sufficient for `AGENT-LIST`. For issue-specific TYPEs, auto-select the oldest unhandled issue; for CHECK-PROGRESS/FEEDBACK, the oldest already-handled issue. Never ask the user.
7. Store both the supplied ID (or `derived:NIN-xxx`) and resolved `projectId`.

## Routing rules

- `CHECK-PROGRESS` / `FEEDBACK`: exact match on `issueIds`.
- `NEW-ISSUE`: match on canonical `projectId`; if multiple workers match, pick the oldest record and note it in the issue comment. If none match, spawn a worker.
- `NEW-PROJECT`: always a new record and a new child session.
- Session ID is the durable handle; rename the session for human discovery.

## Harness mapping

| Harness | Agent | Skills | Commands |
| --- | --- | --- | --- |
| OpenCode | `~/.config/opencode/agents/` | `~/.config/opencode/skills/pc-*/` | `~/.config/opencode/commands/pc-*.md` |
| Copilot | `~/.copilot/agents/*.agent.md` | `~/.copilot/skills/pc-*/` | skills act as slash commands |
| Cursor | version-dependent | `~/.cursor/skills/pc-*/` | skills act as slash commands |

Versioned ADPC payloads contain `shared/` and the compiled watcher. `adpc setup` copies only detected-harness assets and records hashes in XDG state manifests. `~/.project-coordinator/` holds the global protocol copy. Project runtime stays in `<project>/.project-coordinator/`; installer/setup/adapter code never treats that directory as global state.

## Linear automation watcher

Monitor config is a global XDG file, freshly re-read by each recurrent poll and `pc-*` invocation. Reconciliation resolves the viewer and exactly-one assigned status ticket on each recurrent poll, derives state after dispatch/capacity, compares before status-only mutation, and never caches the ticket ID. Same-account multi-folder arbitration is intentionally unsupported. A shared monitor boundary rejects the configured control-plane project before queues, capacity, comments, dispatch, or worker append. `integrations/linear-watcher/` is a strict TypeScript polling engine bundled inside the ADPC payload. The lifecycle wrapper in `packages/adpc/` detaches one process per canonical CWD, partitions global logs/inventory by project hash, and verifies PID plus process-start token, command/executable, and CWD. The engine executes `linear` and `opencode` with argument arrays and an explicit CWD, never a shell command string. It reads `agent-registry.json` to detect matching active capacity, but never writes that file; setup/installer/adapter/lifecycle modules do not mutate it.

Coordinator delivery uses OpenCode's public scripted interface:

```sh
opencode run --session <session-id> "NEW-ISSUE P-NIN-22"
opencode run --session <session-id> "CHECK-PROGRESS NIN-123"
opencode run --session <session-id> "REVISION NIN-402"
```

The watcher resolves the existing session ID from the registry. `NEW-ISSUE` uses the canonical project ID and is queued while a matching active worker claims capacity. Issue comments map `[CHECK-PROGRESS]` to `CHECK-PROGRESS`, `[CHECK-AGENTS]` to `AGENT-LIST`, and all other latest stakeholder comments to `FEEDBACK` — but only while the card sits on a `--feedback-status` status (`InProgress`, `InReview`, `ReviewRejected` by default). `ReadyForReview` is excluded on purpose: it is the reviewer's reading zone, so a `LGTM` there is inert and the human's status move to `InProgress` is what turns the note into work (0.1.5). All three command kinds retain the issue ID and bypass the new-work capacity gate. `REVISION` is not comment-driven: it fires once when a card *enters* a rejected status (`ReviewRejected` by default), which is why a rejection with no comment still reaches a worker. The project is read once per tick without a `--status` filter and partitioned by `--queue-status` / `--feedback-status` / `--revision-status`, so the partition is explicit for every status a deployment actually lists (see `known-gaps.md` and `../../docs/STATUS-CONTRACT.md` — from this file, two levels up — for the full contract: why `Backlog` is a one-shot intake, why a comment on any status outside the three lists is inert, and the third silent failure, a `REVISION` whose transition is recorded even when the dispatch never happened).

## Context hygiene

Worker final reports are capped at 10 lines. Detail goes to Linear comments or repo files. The dispatcher reads only the registry records it needs and never replays a worker transcript into its own context.

## Exit-code contract

All ADPC CLI commands and installers follow this normative error-code table (normative OpenSpec table is added in PR #6 `openspec/changes/adpc-delivery-hardening/specs/install-upgrade/spec.md`; merge PR #6 before PR #9):

| Code | Name | Meaning |
|---:|---|---|
| `0` | `SUCCESS` | Success or idempotent no-op |
| `1` | `GENERAL` | Generic operational or validation failure |
| `2` | `USAGE` | Invalid CLI usage or arguments |
| `3` | `UNSUPPORTED` | Unsupported harness capability |
| `4` | `AUTH` | Missing or invalid authentication |
| `5` | `PREFLIGHT` | State, ownership, or missing prerequisite failure |
| `6` | `INTEGRITY` | Integrity, supply-chain, or packaging failure |
| `7` | `LIFECYCLE` | External process or lifecycle failure |
| `8` | `EVIDENCE` | Evidence or verification contract failure |

## Comment 標準 (Evidence-first)

Every Linear progress or delivery comment MUST follow the 5-part format enforced by `adpc progress`:

1. **做咗咩 (Changed)** — concise summary + changed files
2. **點解 (Why / Acceptance)** — linked issue/acceptance criterion
3. **證據 (Evidence)** — exact command, `exit=<code>`, and at least 3 lines of raw proof output (bounded, secrets redacted)
4. **未解 / 風險 (Risk)** — explicit unresolved risk or `none`
5. **下一步 (Next)** — one concrete next step

Ping-style comments (`still working`, `done.`, `milestone verified` without command/exit proof) are rejected (`exit 8`). If `linear comment add` fails during posting, `adpc progress` exits with `7` (`LIFECYCLE`) without retrying and removes its temporary body file.

## Extension points

- Add a TYPE: create `shared/skills/pc-<type>/SKILL.md`, a command wrapper, update `COORDINATOR.md`, and add a Linear sub-issue.
- Add a harness: add `integrations/<harness>/install.sh` and register it in `setup.sh`.

## Watcher lifecycle: live processes are never abandoned (0.1.6)

`startWatcher` may not spawn a second poller while one is alive, and `stopWatcher` may not leave one behind. Two
mechanics enforce that:

- A record proving `owned` whose `status` is not `starting`/`running` is still a live process. It is terminated
  (SIGTERM, then SIGKILL only under `--force`) before the new child is spawned; if it survives SIGTERM, start throws
  instead of doubling up.
- `sweepOrphans` enumerates engines and keeps only those whose `--state-path` equals this project's `statePath`.
  Pre-manifest engines are reachable this way, and the agent monitor (different state path) never is. Both start and
  stop run the sweep; the cleared pids land in `manifest.lastSweep` (`{at, pids, source}`), which the validator parses
  leniently so an older adpc can still read a newer manifest.
