# Design — Doubao CLI harness

Written 2026-12-15 against `main` @ `dc5e1cb` (adpc 0.1.7) and `doubao` **2.39.1** (darwin-arm64).
Every claim marked *(probe N)* was executed on the machine that authored this document; the raw
commands and outcomes are in [Appendix A](#appendix-a--probe-log).

## 1. Decision summary

| # | Question | Decision | Basis |
|---|---|---|---|
| D1 | Same repo or a Doubao-only fork? | **Same repo**, fourth harness, no fork | The adapter seams already exist; a fork duplicates 2.8k CLI + 1.4k watcher lines and diverges on every upstream fix (0.1.4→0.1.7 shipped in two weeks) |
| D2 | How is a session identified? | **Issue-keyed mapping table** in the existing `agent-registry.json`: one session per issue, one shared workspace per Linear project, no per-issue folders | `--list --json` has no `directory` *(probe 4)*, a resume works from any cwd *(probe 3)*, and ADPC already maps issues to sessions |
| D3 | How does a worker continue? | `doubao --resume <id> -C <workspace> -p <brief>` | Works headless and keeps context *(probes 1, 2)*; the id comes from the registry, not from a path |
| D4 | Model selection | **Unset** (CLI default `Auto`) | Owner decision; no per-card model policy in milestone 1 |
| D5 | Permission profile | **`--permission-mode always_allow`**, mandatory | The default `ask_always` is unusable unattended: escalations are auto-denied and surfaced only as `permission_denials` *(probe 9)* |
| D6 | Concurrent dispatch to one session | **Forbidden** by a per-session lock; busy means "defer to the next tick" | A second `--resume` **preempts** the run in flight and the first exits 1 *(probe 6)* |
| D7 | Agent definition / slash commands | Not installed; worker role ships as `~/.project-coordinator/WORKER.md` | No custom-agent or command directory exists in the CLI; `COORDINATOR.md` already states plain text equals its slash command |
| D8 | ACP (`doubao acp serve`) | **Not adopted** — a dispatch is one synchronous call and needs no control plane | A terminal session and an app conversation are the same conversation, so a human can already watch and read it; the preemption problem ACP would solve (`session_busy`) is handled by the session lock (D6). Probes 12–15 are kept as deferred evidence only |
| D9 | Which projects does a watcher serve? | `--project-id` becomes optional: present → that project only; absent → **every issue assigned to the viewer, across projects** | Owner request; the poll is already one read per tick, so dropping the filter costs nothing and grouping by the issue's own project id keeps dispatch routing unchanged |

## 2. Session identity: an issue-keyed mapping table

OpenCode re-derives ownership by matching `directory === cwd` from its own session list. Doubao
cannot supply that, and does not need to:

- `doubao --list --json` returns `session_id`, `title`, `updated_at` only *(probe 4)*.
- `--resume <id> -C <unrelated-dir>` succeeds *(probe 3)* → cwd is not part of a session's identity.

ADPC already owns the right structure: `agent-registry.json` maps a project and its issue
identifiers to a session id. The Doubao adapter therefore **uses the registry as the mapping
table** — `issue identifier → session id` — instead of inventing a file per folder.

```
<workspace>/                      # the project workspace; ONE per Linear project
  agent-registry.json             # the mapping table (existing file, extended fields)
  .project-coordinator/
    adpc-session.json             # dispatcher session (existing, unchanged)
    locks/<sessionId>.lock        # this change
  projects/<project-id>/<repo>/   # cloned repos (existing layout, unchanged)
```

Why no per-issue folder: the workspace is already scoped to one Linear project
(`projects/<project-id>/` holds every clone), the CLI resumes any session from any cwd, and the
mapping table — not a path — is what tells the dispatcher which chat to continue. Folder splitting
was an observed ability of the OpenCode harness, not a property ADPC depends on.

Registry agent entry, extended for this harness:

```json
{
  "projectRef": "project-coordinator-ddf9e34f7582",
  "projectId": "P-NIN-22",
  "issueIds": ["NIN-123"],
  "sessionId": "38459709161696514",
  "title": "[P-NIN-22] NIN-123 — NEW-ISSUE",
  "status": "active",
  "harness": "doubao",
  "cliVersion": "2.39.1",
  "lastRun": { "startedAt": "…", "endedAt": "…", "exitCode": 0, "isError": false, "subtype": "success" },
  "createdAt": "…",
  "updatedAt": "…"
}
```

Rules:

1. **Lookup order for `NEW-ISSUE`**: exact `issueIds` match → that session; else an existing record
   for the same `projectId` (append the identifier, the current behaviour); else spawn a new
   session. `CHECK-PROGRESS` / `FEEDBACK` / `REVISION` stay exact-match on `issueIds`.
2. **One session per issue** is the default shape for Doubao. A worker may still hold several
   identifiers only when the dispatcher explicitly appends one (a follow-up card in the same repo).
3. **Identity is verified by echo, not by path**: the `--resume` JSON must return
   `session_id === requested id` *(probe 2)*, and the record's `harness` and `projectId` must match
   the dispatch. Any mismatch is `SESSION_CONFUSED` and fails closed.
4. **Deleted chat**: a recorded id that no longer resolves is `SESSION_MISSING`; the record is marked
   `status: "orphaned"` and only a later dispatch may spawn a replacement, stating so on the card.
5. The registry is git-ignored runtime state, written atomically; it is the only place the mapping
   exists, so a lost registry means new sessions, never silent re-use of a wrong chat.

### 2.1 Scope: one project, or every assigned issue

`--project-id` is a **filter, not a requirement**:

| Invocation | Scope |
|---|---|
| `adpc watcher start --project-id P-NIN-22` | only that project's issues |
| `adpc watcher start` (no project id) | **every** issue assigned to the watcher's Linear account, in any project |

**What `0.1.7` actually does today (finding):** `--project-id` is not required at all — `options.ts`
seeds `projectId: 'P-NIN-22'`, and `linear.ts` always passes `--project <id>`. So omitting the flag
today does not widen anything; it silently watches the coordinator project, and nothing on disk says
so. This change removes that default: absent means *all assigned issues*, and the scope is recorded.

Mechanics that keep the existing model intact:

1. **Discovery**: the same poll read, minus the `--project` flag. Each returned issue already carries its
   own project, so the poll partitions the result by `issue.projectId` after the status policy is applied.
   No new API call, no new shape.
2. **Queue keying**: `pendingNewIssues` / `backlogDispatched` / `lastSeenStatus` stay keyed by the real
   project id derived from the issue, so switching a watcher from one project to all-projects does not
   invalidate its state file — the keys simply gain siblings.
3. **Dispatch**: the message is still `NEW-ISSUE <projectId>` with the *derived* id, so the worker brief,
   the workspace lookup and the registry routing are unchanged. One dispatch per tick across the whole
   scope, which preserves the single-claim model (NIN-389).
4. **Monitor exclusion**: the monitor project is never dispatchable, in either mode. Today the guard is
   `monitor.projectId === options.projectId`; with no project id it becomes "the issue's project must not
   be the monitor project", which is strictly safer.
5. **Manifest**: the watcher records its scope (`{"kind":"project","projectId":…}` or `{"kind":"all"}`) so
   `status --json` answers "what is this watcher watching" without reading argv (see task 3.6).

Consequence to accept: in all-projects mode, an unrelated card assigned to the watcher account *will* be
picked up. That is the requested behaviour, and the escape hatches are the ones ADPC already has — leave a
card in `Todo`, do not assign it, or scope the watcher back to one project.

## 3. Dispatch contract

```
doubao --resume <sessionId> \        # omitted on first spawn
       -C <workspace> \
       --permission-mode always_allow \
       -p "<brief>" \
       --output-format json
```

| Field | Use |
|---|---|
| `session_id` | Persist into `agent-registry.json`; on resume it must equal the requested id, otherwise `SESSION_CONFUSED` |
| `subtype` / `is_error` | The success criterion is `exit 0 AND is_error === false` |
| `permission_denials[]` | Non-empty means the run was degraded: attach the denial text to the Linear comment instead of reporting success |
| `tool_calls[]` | Evidence payload for the delivery comment (this is why `--export` is not the primary evidence source) |

Why `is_error` and not just the exit code: a preempted run exits **1** with
`subtype: "error_during_execution"` and `errors: ["The response was interrupted and is
incomplete."]` *(probe 6)*. A future CLI build could plausibly return 0 with `is_error:true`;
the pair is cheap and unambiguous.

## 4. Concurrency: no join semantics, so serialise per session

OpenCode joins a follow-up to the run in flight. Doubao does not: the second call wins and the
first is destroyed *(probe 6)*. Two consequences:

1. `locks/<sessionId>.lock` inside `.project-coordinator/` holds `{pid, sessionId, startedAt,
   expiresAt}`. A fresh lock means that session is busy → the watcher defers to the next tick and
   logs `DEFERRED: session busy`. Release happens on process exit; a dead pid or an expired
   `expiresAt` makes the lock stale, never a permanent block (same fail-open rule as
   `MAX_CLOCK_SKEW_MS` in `dispatch.ts`). The lock is keyed by **session**, not by folder, because
   one workspace now hosts several sessions.
2. The watcher's existing `busy-ttl` claim stays as the *project-level* guard. The session lock is
   the *session-level* guard; they are deliberately separate, because a project can legitimately
   run several sessions (one per issue) at once — and a single doubao account demonstrably runs
   concurrent sessions fine *(probe 5)*.

The lock is local to the machine that owns the workspace. A second machine dispatching the same
project is out of scope (the session list is cross-device, but the workspace is not).

### 4.1 Human visibility: one conversation, two windows

A Doubao CLI session **is** the app conversation: the `session_id` echoed by `--output-format json`
is the same conversation id the desktop and mobile app show, and both surfaces stay in sync — a
human cannot tell from the transcript whether a turn came from the terminal or the phone. Nothing
has to be built for that:

| Actor | How they read progress | How they read the tail |
|---|---|---|
| The owner | open the conversation in the app (live, same messages) | none needed |
| A reviewer who missed it | `doubao --resume <id>` in a terminal (bare `--resume` opens the picker, TTY only) | copy the last exchange |
| Another agent | the Linear comment the worker posts | `--export <id>` returns the `[{query,response}]` history |

Two consequences that the protocol must state rather than assume away:

1. A worker's transcript is readable by a human mid-run, so "no human in the loop" is now an
   *instruction*, not an isolation guarantee.
2. A human typing into a worker's chat becomes context for the next dispatch. The worker's standing
   order stays: Linear is the source of truth, chat text that is not a `{TYPE} [ID]` notification or
   an explicit `FEEDBACK` brief is ignored.

This is exactly why a control plane is unnecessary for milestone 1: observability comes from the
product, and the only automation-facing hazards (preemption, lost session id) are handled by the
mapping table and the lock — both local files, no daemon.


## 5. Static assets

| Asset | OpenCode | Doubao |
|---|---|---|
| Protocol | `~/.project-coordinator/COORDINATOR.md` | same, unchanged |
| Worker role | `~/.config/opencode/agents/project-coordinator.md` | `~/.project-coordinator/WORKER.md` (body only; no front-matter contract to satisfy) |
| Skills (`pc-*`) | `~/.config/opencode/skills/<name>/SKILL.md` | `~/.agents/skills/<name>/SKILL.md` |
| Commands | `~/.config/opencode/commands/*.md` | **not installed** |
| Dispatcher rule | — | optional `AGENTS.md` pointer at project root, **only** on explicit `adpc init` consent (it writes into the user's repo) |

Evidence for the skill destination: `~/.agents/skills` skills are listed and usable, while a
project-level `.agents/skills/<name>/SKILL.md` is present on disk but absent from the disclosed
list *(probe 8)*. Global is the reliable target; project-level is not used.

`AGENTS.md` is read by the CLI *(probe 7)*, so it is a valid injection point for "load the
dispatcher protocol" — but it is a repo file, so setup must never write it silently.

## 6. Capability delta against OpenCode

| Capability | OpenCode | Doubao | Consequence |
|---|---|---|---|
| Explicit session continuation | `run --session` | `--resume <id> -p` | parity |
| Directory-scoped ownership proof | `session list` `directory` | none | replaced by the issue-keyed mapping table (D2) |
| Follow-up joins running run | yes | **no** — preempts | serialise per session (D6) |
| Custom agent definition | `agents/*.md`, `mode: subagent` | none | worker role is prompt + `WORKER.md`; "no grand-children" becomes prompt discipline, not a hard constraint |
| Slash commands | `commands/*.md` | none | protocol's plain-text grammar carries it |
| Session storage | local | **cloud IM conversation**, visible in the app and across devices | security/confidentiality review required (see 7) |
| Structured per-run output | limited | `--output-format json` with `tool_calls` | better evidence per dispatch |
| Rename | supported | `doubao rename <id> "<title>"` | parity for `[P-NIN-22] NIN-123 — TYPE` |
| Liveness signal | heartbeat in registry | `--output-format stream-json` (unused in M1) | candidate for replacing the TTL guess |
| Model/permission per dispatch | config-level | `--model`, `--effort`, `--permission-mode` | fixed profile in M1 (D4, D5) |

## 7. Risks

**Deployment model (read this before the table):** this harness is built for **one authorised
operator** — the person who owns the Doubao account and the ADPC project — plus people already
authorised on both. It is not a public or multi-tenant distribution, and no third party gets a
Doubao login through it. That does not delete the findings below; it fixes their price. The two
security rows marked **accepted** are consequences of a trusted single-tenant deployment and are
listed so nobody later reads `always_allow` as an accident. What still costs real money is not
confidentiality but **data loss and false success**, which are the rows the lock and the
`is_error` rule exist for.

| Risk | Severity | Evidence | Mitigation |
|---|---|---|---|
| Preemption destroys an in-flight run | high | probe 6 | session lock; busy → defer (D6) |
| Unattended default silently denies escalations | high | probe 9 (`permission_denials`, no user prompt) | fixed `always_allow`; denials still surfaced on the card, because a denied run is a run that may fake progress |
| `always_allow` also removes the sandbox | high — **accepted** | probe 10 (write outside workspace succeeds) | accepted under the deployment model; still documented in `SECURITY.md`, and workers stay confined to `projects/<id>/` by instruction and by review |
| Transcripts live in Doubao cloud, visible in the app | high — **accepted** | probes 1–2 (session id == app conversation id) | accepted under the deployment model (same account the operator already uses); keep secrets out of briefs as hygiene, not as a guarantee |
| No custom agent type | medium | no agent directory in the CLI bundle | `WORKER.md` + prompt; acceptance depends on the model following instructions |
| CLI has no cwd for sessions | medium | probe 4 | mapping table (D2) — identity is asserted by the dispatcher, not read from the CLI |
| Version drift (internal package, auto-update) | medium | CLI ships as an unsigned internal bundle | probe records `doubao --version` into the registry entry's `cliVersion`; minimum floor check |
| One account, many concurrent processes | medium | CLI notes say to exit other processes on the same account; 2–3 concurrent runs succeeded *(probe 5)* | keep per-session serialisation; do not assume a server-side concurrency guarantee |
| Silent `P-NIN-22` default hides a misconfigured watcher | medium | `options.ts:31/43`, `linear.ts:126` | removed by D9: no default, scope recorded in the manifest and shown by `status --json` |
| All-projects mode picks up unrelated cards | medium | D9 (requested) | accepted: leave the card in `Todo`, do not assign it, or scope the watcher back to one project; one dispatch per tick keeps the blast radius at a single run |
| Evidence weaker via `--export` | low | export returns `[{query,response}]` only | use `--output-format json` per run |

## 8. Out of scope (deliberately)

- **ACP sidecar dispatcher — rejected, not deferred.** It would buy `session/list` with a `cwd`, a
  `session_busy` error instead of preemption, `session/cancel`, streaming updates and per-card modes.
  None of those is needed: a dispatch is one synchronous call whose verdict is already in the JSON
  envelope, the session id is captured by the dispatcher, preemption is prevented by the session lock,
  and human read-back is a product feature (§4.1). It would add a long-lived process, an unstable
  `_ext` surface and a second code path for every later change. Revisit only if the session lock proves
  insufficient in real use.
- `stream-json` liveness and replacement of `busy-ttl` guessing (same single call, so it stays a
  cheap P3 candidate).
- Cross-device `AGENT-LIST` fed by `--list --json` (eventually consistent, so best-effort only).
- Doubao's native sub-agent threads as an in-session worker model (server-side, not exposed through a stable contract).
- Human-in-the-loop via the Doubao app: the protocol's no-human rule still applies even though a human *can* now type into a worker's chat.
- A per-project exclusion list for all-projects mode: if it is ever needed, exclude by *not assigning*
  or by running a project-scoped watcher, not by growing a second filter surface.
- `-p -` stdin briefs (removes the argv exposure) — cheap, but it changes the shared dispatch signature, so it waits for the `Dispatcher` refactor in P2.

## 9. Phases

| Phase | Deliverable | Gate |
|---|---|---|
| P1 | harness registration, probe, static assets, CLI dispatcher, registry mapping + session lock, optional `--project-id` scope, docs, tests | `npm --prefix packages/adpc run check` + watcher tests green; a real Linear card driven end to end by `doubao` |
| P2 | `Dispatcher` interface extraction so the watcher stops naming `opencode` in errors, plus per-session queue reporting | adversarial test: two dispatches on one session never preempt |
| P3 | `stream-json` liveness, per-card permission/model profile, cross-device inventory, stdin briefs | evidence-backed, one PR each |

## Appendix A — probe log

Machine: macOS (darwin-arm64), `doubao 2.39.1`, account `深圳豆包同學`, scratch folders `/tmp/adpc-probe*`.
All commands ran headless; `--output-format json` output is quoted verbatim where short.

| # | Command (abridged) | Outcome |
|---|---|---|
| 1 | `doubao -C /tmp/adpc-probe --permission-mode always_allow -p "…" --output-format json` | exit 0, ~10s; JSON contains `session_id`, `message_id`, `tool_calls[]` with real Bash input/output |
| 2 | `doubao --resume 38460639805498114 -C /tmp --permission-mode always_allow -p "承接上一輪…"` | exit 0; answered from the earlier turn (`a.txt`、`err1.log`); JSON echoes `session_id` |
| 3 | same as 2 but `-C /tmp` while the session was created in `/tmp/adpc-probe` | succeeded → cwd is not part of session identity |
| 4 | `doubao --list --limit 3 --json` | `{"type":"session_list","count":3,"sessions":[{"session_id","title","updated_at"}]…}` — no directory field |
| 5 | two concurrent `-p` runs in different folders | both exit 0 (concurrency is per session, not per account) |
| 6 | long `--resume` run + second `--resume` on the same id 8s later | long run: `{"subtype":"error_during_execution","is_error":true,"errors":["The response was interrupted and is incomplete."]}`, exit 1 |
| 7 | `AGENTS.md` with `MAGIC-ADPC-1234`, then ask | model quoted the code → project instructions are loaded |
| 8 | `.agents/skills/adpc-selftest/SKILL.md` in the project, then ask | file discovered on disk, **not** in the disclosed skill list (`另有 1 個未列明嘅 skill`) |
| 9 | default mode, `touch /tmp/…` outside workspace | auto-denied: `permission_denials[0].prompt = "需要在沙箱可寫範圍以外…"`, command not executed |
| 10 | `--permission-mode always_allow`, same touch | succeeded (`/tmp/adpc-aa.txt` created) |
| 11 | `curl -s -o /dev/null -w '%{http_code}' https://api.github.com` inside the default sandbox | `200`; `git --version` → 2.39.5 |
| 12 | `doubao acp serve`, `initialize {clientInfo:{name}}` | `agentCapabilities: {loadSession:true, sessionCapabilities:{list:{}}, _meta:{_ext/session/executing_session:{v:1}}}` |
| 13 | `session/list {cwd}` and `session/list {}` | sessions carry `cwd`, `title`, `updatedAt`, `nextCursor`; CLI chats appear as `conversation-<id>` |
| 14 | `session/load {sessionId:"conversation-38459709161696514"}` then `session/prompt` | load succeeded, context kept; bare numeric id → `-32002 Resource not found` |
| 15 | `session/prompt` on a session already running | `-32901 "The session is busy."` (`reason: session_busy`), no preemption |
| 16 | `_ext/session/executing_session` | idle: `{hasExecutingSession:false}`; while running: no reply within 20s → **not reliable** |
| 17 | `session/new` then immediate `session/list {cwd}` | the new session was missing from the first list (eventual consistency) |

Reproduce note: probes 1–11 spend real quota and leave real conversations in the account. Clean up
with `doubao delete <id> --yes` using the ids printed in each run's stderr (`conversation_id`).
