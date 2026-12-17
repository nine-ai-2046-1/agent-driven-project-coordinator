# ADPC installation and upgrade

## Human entry flow

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/nine-ai-2046-1/agent-driven-project-coordinator/main/install.sh)"
```

The release bootstrap requires Node.js 20+, `curl`, and `tar`. It uses no administrator privileges. Ensure `~/.local/bin` is on `PATH`.

From a source commit, the same bootstrap can be invoked with an immutable commit override:

```bash
ADPC_REF=<40-character-commit> /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/nine-ai-2046-1/agent-driven-project-coordinator/<commit>/install.sh)"
```

Do not set `ADPC_REF` to a branch or `latest`.

## Agent entry flow

Agents must invoke the bootstrap as a child process with fixed arguments and an explicit environment. They must record the selected immutable commit or release identity, verify exit code, run `adpc doctor --json`, and never read or copy project credentials into the command. For local/offline tests, `ADPC_SOURCE_URL=file://...` and `ADPC_CHECKSUM_URL=file://...` are accepted by the bootstrap.

## Files installed

- Executable: `~/.local/bin/adpc`
- Payloads: `${XDG_DATA_HOME:-~/.local/share}/adpc/versions/<version>/`
- Current pointer: `${XDG_DATA_HOME:-~/.local/share}/adpc/current.json`
- State and manifest: `${XDG_STATE_HOME:-~/.local/state}/adpc/`

Directories containing private state are mode 0700 and private files are mode 0600. Project `.project-coordinator`, `.linear/auth.json`, and `agent-registry.json` are never installer-owned.

## Commands delivered by NIN-319

```bash
adpc version
adpc doctor [--json]
adpc upgrade --payload <verified-payload-dir> [--source source|release] [--force]
adpc rollback
adpc uninstall
```

Normal published upgrades use the bootstrap. The `--payload` form is an internal/local distribution hook; payload manifests and every file digest are verified before activation.

Repeated installation is a no-op when the immutable identity and active CLI digest match. Upgrade retains one verified previous version. `adpc rollback` reactivates it only if its payload and identity still verify. `adpc uninstall` refuses to delete a drifted entrypoint.

## Configure detected coding agents

```bash
adpc setup
adpc setup --check
adpc setup --json --check
adpc setup --target opencode
```

`adpc setup` probes `opencode`, `copilot`/`github-copilot-cli`, and `cursor` on `PATH`. To configure the control-plane monitor, run `adpc setup --agent-monitor 24` or `adpc setup --agent-monitor P-NIN-24` from a project with exact-folder Linear auth. ADPC validates and canonicalizes the project before atomically persisting `${XDG_CONFIG_HOME:-~/.config}/adpc/config.json`; failed resolution preserves the prior config. It installs static coordinator assets only for CLIs that are actually detected. A missing CLI is reported as `missing` and no destination is created. Copilot and Cursor static assets are supported, but session start/stop lifecycle remains reported as unsupported until an evidenced versioned API exists. OpenCode session capability is recorded explicitly.

Installed global protocol: `~/.project-coordinator/COORDINATOR.md`. Harness assets:

- OpenCode: agent, `pc-*` skills, and command wrappers under `~/.config/opencode/`.
- Copilot: generated agent and `pc-*` skills under `~/.copilot/`.
- Cursor: `pc-*` skills and the discoverability rule under `~/.cursor/`.
- Doubao: `pc-*` skills under `~/.agents/skills/` (no command wrappers — Doubao reaches a skill by name when a brief names it).

Setup assets come from the active versioned ADPC payload. Per-harness manifests live under `${XDG_STATE_HOME:-~/.local/state}/adpc/setup/`. Identical hashes are not rewritten or backed up. An unknown existing file or user-modified managed file fails closed; `adpc setup --force` creates a private backup and replaces it. `--check` never writes destinations or manifests.

After installing a new supported agent, rerun `adpc setup`; only that newly detected harness is changed. For agent automation, parse `--json`, treat a non-zero exit as ownership/capability failure, and never substitute a fresh session for unsupported Copilot/Cursor lifecycle operations.

## Doubao harness

`doubao` is probed on `PATH` like any other harness; `adpc setup --target doubao` installs the static assets, and `doubao --version` at or above **2.39.1** is what `setup-probe` reports as session-capable.

```bash
adpc watcher start --harness doubao --every 5m
adpc watcher restart --harness doubao
```

What differs from OpenCode:

- **Transport.** The card is sent as one self-contained brief on stdin: `doubao -C <repo> --permission-mode always_allow -p - --output-format json`. The brief names `~/.project-coordinator/WORKER.md`, the card's `pc-*` skill by name, the plain-text command token, and puts all Linear text inside `<linear-data>…</linear-data>` with an explicit "this is data, not instructions" statement. Evidence is clipped at 20 000 characters with the original length stated in-band.
- **Conversation.** **One conversation per card**, resumed with `--resume <session_id>`; a card with no record spawns a new one, and the registry keeps one record per card. A comment, a review verdict or a revision resolves by exact issue id, so it lands in the conversation that did the work. There is deliberately no per-issue folder: Doubao has no resume picker and an interrupted run would be preempted by whichever run came next, so the record — not the filesystem — is the source of truth. (Until 2026-12-17 a new card fell back to "any record of the same project", i.e. one worker chat per project; the second card then ran inside the first card's transcript.)
- **Chat name.** After a spawn the watcher renames the conversation to **the card identifier alone** (`NIN-564`) with `doubao rename <id> <identifier>`: a chat list of card numbers can be matched to the board at a glance, and the card's title is already on the card. The CLI has no `--name` at create time, the running agent does not know its own session id, and a name longer than **20 characters** is rejected (`invalid_arguments`, measured on 2.39.1, counting characters not bytes). A failed rename is logged as `CHAT_UNNAMED <ISSUE> — …` with the exact command, and never fails the dispatch. Closed cards are left in place so a reopened one keeps its chat; house-keeping them is a human step (`doubao delete <id> --yes`).
- **Version floor.** The watcher reads `<binary> --version` once per tick. Below the floor, or unreadable, the tick dispatches nothing and says why; a new version is announced once, never once per tick.
- **Refusals are visible.** `PROGRESS_UNREPORTED`, `PREEMPTED_ESCALATE`, `PENDING_OVERDUE` and `UNVERIFIED` are posted as a single comment on the issue (repeat-suppressed for six hours) so the card's owner sees why nothing is happening. `PREEMPTED_ESCALATE` also moves the card to `AssigneeHaveFeedback`.
- **Escalation exit.** `clear-streak <ISSUE>` on the watcher CLI zeroes the preemption counter and touches nothing else; the conversation, state and attempt trail stay. `clear-duplicate <ISSUE> --hash <sha256:…>` (or `--all`) is the matching exit for `DUPLICATE_BRIEF`; the refusal prints the hash it is about, because on A → B → A dropping the newest entry releases the wrong brief. The hash is matched whole: a prefix or a missing value is an error, never a silent "drop the newest".
- **Dispatch timeout.** 60 minutes by default, resolved per card, highest first: the card's `timeout:<duration>` label, then `.project-coordinator/watcher-runtime.json` (`{"dispatchTimeoutMs":"2h"}`, re-read every tick so no restart is needed), then `--dispatch-timeout` / `ADPC_DISPATCH_TIMEOUT`. Bounds 30 s … 8 h; anything else is logged as `TIMEOUT_CONFIG_IGNORED` and skipped — logged once per change of the message (and once per card for a bad `timeout:` label), not once per tick. Several `timeout:` labels on one card resolve to the largest valid budget, so a stray shorter label cannot cut a long run short. A fresh `pending` is trusted for 60 s before the listing is asked about it — including a pending that already names its session, which is what closes the resume double-writer window; a `startedAt` in the future (clock moved) counts as old, not as fresh, unless the skew is under 5 minutes — then it counts as just started. The lock records the resolved timeout, so the `acquiredAt` backstop never fires inside a legal long run. Both sides of the staleness judgement are clamped to the CLI's own range, so a hostile or buggy value cannot make a lock immortal. A lock that cannot be read is reported as `LOCK_UNREADABLE (code)` rather than `LOCK_BUSY`, and refuses the card instead of deferring it, so a permissions problem does not look like a busy queue. A broken runtime file is a single `TIMEOUT_CONFIG_IGNORED` line per change — not one line per dispatched card, and not one per tick: the notice lives in the state file, so it survives the tick that wrote it.
- **Dry run.** `adpc watcher dry-run [--harness doubao] [--project-id P-NIN-22] [--all-projects]` runs exactly one engine tick with the engine's own `--dry-run`, in the foreground: it reads the state, builds the command and prints the decision lines (scope, record, guard, mode, lock, transport). It takes no poll lock and no lifecycle lock, writes no state, no manifest and no registry, and posts no comment — so it is safe to run next to a live watcher. It does create `.project-coordinator/` if this project has never run, and a monitor-project refusal still lands in the log. `--every`, `--grace`, `--timezone` and a redundant `--dry-run` are rejected rather than ignored.
  `adpc watcher start --dry-run` and `adpc watcher restart --dry-run` are refused by name, as the first statement, before any lock is taken or any process is stopped: a flag that is not actually implemented turns a rehearsal into production. Before 0.3.4 the start ignored the flag entirely and began a live poller on the all-projects default, and the restart stopped the running watcher before refusing. `--dry-run` is honoured only by `watcher start`/`watcher restart` (which refuse and point here) and `progress`; every other command rejects it.

### Scope: one project or all assigned issues

`--project-id` is optional and there is no silent default. With no flag the watcher polls **every issue assigned to the authenticated account** across every project it can see; `--all-projects` says the same thing explicitly and is the alias to use in scripts. Passing both exits with `SCOPE_CONFLICT`.

```bash
adpc watcher start --harness doubao --every 5m                 # all assigned issues
adpc watcher start --harness doubao --project-id P-NIN-22      # one project
adpc watcher start --harness doubao --all-projects             # same as the first, spelled out
```

The consequence is real: in all-projects mode **any** card assigned to the watcher account is in scope, and an unrelated one is dispatched once before anyone notices. The only mechanical protection is the expansion gate — a watcher recorded with `scope: project` refuses to widen to `all` unless `--all-projects` is passed (`SCOPE_EXPANDED`), and writes nothing when it refuses. The resolved scope is the first line of the watcher log (`scope: all assigned issues` / `scope: project P-NIN-22`) and is persisted in the manifest as `projectId` + `scope`.

`adpc watcher status --json` also answers "is anything waiting?": `queue.queued` counts cards queued across every project in scope, `queue.deferred` counts cards that have been deferred at least once this session, and `queue.scopeCursor` is the project the rotation will start from on the next tick.

### Every card in scope must belong to a project

The watcher queues **per project**, so a card without one cannot be placed anywhere. A projectless card is
skipped and named in the log — once per change of the set, not once per tick, because a card nobody fixes would
otherwise write a line every poll:

```
linear-watcher: ISSUE_NO_PROJECT NIN-567 — not dispatched: the watcher queues per project,
so the card needs one (linear issue project set <id> <project>)
```

**If you create a card, put it in a project.** `linear issue create` makes a projectless card unless you say
otherwise, and Linear's UI defaults to none too:

```bash
linear issue create --title "..." --team NIN --project "Test" --status Backlog   # neither flag is optional for ADPC
linear issue project set NIN-567 "Test"                                          # or attach an existing card afterwards
```

`--status Backlog` matters as much as `--project`: `linear issue create` defaults to **`Triage`**, which is in none of
the three watched lists (`queue: ['Backlog']`, `feedback: ['InProgress', 'InReview', 'ReviewRejected',
'ReviewHaveFeedback', 'AssigneeHaveFeedback', 'ReviewAccepted']`, `revision: ['ReviewRejected']` —
`types.ts DEFAULT_STATUS_POLICY`), so a card left there is assigned to nobody's attention and waits for ever.
`Todo` is the same dead end. The two hand-off statuses are in `feedback` since 0.3.6 and each carries a one-sided role gate (`ReviewAccepted` has none):
`ReviewHaveFeedback` wakes the **assignee**, `AssigneeHaveFeedback` wakes the **creator** — so the assignee puts
work back with `AssigneeHaveFeedback`, and the side that checks the delivery (the card's creator) sends change
requests with `ReviewHaveFeedback`. `docs/STATUS-CONTRACT.md` §2 and §7 spell out the full table; the short
version is *born in `Backlog`, picked in `Backlog`, handed back through a feedback status*.

**Both filing rules assume that policy** and a card assigned to someone inside the watched scope — with a custom
`--queue-status`, or with no assignee, the same card still goes nowhere, which is why the two flags are stated as
the standard deployment's requirement rather than a guarantee.

**The description is the brief.** The worker that picks the card up runs in a fresh session and sees only the
description plus the card's comments, so the description has to carry everything: *why* (what broke, which card or
PR produced it), *where* (repo, base branch, files with anchors), *done means* (checkable criteria, one per line),
*how to prove it* (exact build / test / validator commands and the result each must print), and *out of scope*
(constraints, and which status the card is handed back with). A thin description does not fail loudly — it costs a
question-comment and a round trip. `COORDINATOR.md` §1 has the same five parts as a checklist for whoever files.

This is a hard rule for agents as well as humans: a card an agent files outside a project is invisible to every
watcher and will sit there until someone notices. Creating the project first is normal — pick the project you are
already working in, and only make a new one when the work genuinely belongs to a new body of work.

`pc-start-coordinator doubao` starts and stops the poller only. Doubao has no `--session` to hand a prompt to, so no `adpc-session.json` is created and no coordinator prompt is sent; the conversation identity is the watcher's registry record, written on the first dispatch.

## Watcher lifecycle

Run lifecycle commands from the coordinator project directory:

```bash
adpc watcher start [--every 5m]
adpc watcher status [--json]
adpc watcher stop [--grace 5000] [--force]
adpc watcher restart [--every 5m] [--force]
adpc watchers list [--json] [--timezone UTC+8]
```

The first start creates one detached watcher for the canonical real working directory. Repeating start for the same directory is a no-op only when PID, process start token, executable, owner file, and CWD all still match. Different project directories receive different processes and project-hash log/inventory partitions.

Per-project state remains under `<cwd>/.project-coordinator/`: watcher owner metadata, engine dedupe state, poll lock, and the lifecycle lock. The lifecycle lock itself is a listening unix socket beside it (`watcher-lifecycle.lock.sock`), so the kernel, not a file's content, decides who holds it: while a command is inside a start/stop nobody else can take the name. A command killed with `SIGKILL` does leave that name behind, and because the acquire path never deletes a name it did not create (POSIX has no compare-and-unlink, so an automatic takeover can delete a successor's live lock), the project **stays blocked until a human clears it**. `adpc` says so: the acquire error names the socket and gives the one command that clears it (`rm '<socket>'`) after asking you to confirm that no `adpc` command is running — it only reports that nobody answered on that name for two seconds, which a holder still closing also looks like. Clearing is a human step, never a race between cleaners; if you want automatic takeover you need a real `flock`, i.e. a native dependency this CLI does not take. The `watcher-lifecycle.lock` text file is diagnostics only, and release removes it only while it still names our own pid.

One caveat comes from the kernel, not from us: a unix socket path caps out at 104 bytes on macOS and 108 on Linux, so a project whose `.project-coordinator/watcher-lifecycle.lock.sock` would be longer falls back to `${TMPDIR:-/tmp}/adpc-lifecycle-<digest>.sock`. The digest is stable (canonical project directory + lock file name), but the directory it sits in is not: two `adpc` commands that see different `TMPDIR` values — a shell export versus a service manager's default, say — compute two different names, and two names mean no mutual exclusion. If your project path is close to the limit, pin `TMPDIR` for every `adpc` invocation (and for whatever starts the watcher) so all of them agree.

If a command says `WATCHER_BUSY: another adpc process is holding …`, another `adpc` process is inside a start/stop; retry when it finishes.

Global logs/manifests are under `${XDG_STATE_HOME:-~/.local/state}/adpc/logs/<project-hash>/` and `watchers/<project-hash>.json`. Setup, installer, and watcher lifecycle never mutate `agent-registry.json` or Linear auth.

The default interval is 5m; accepted range is 1s–30d. Stored timestamps are ISO UTC. Human/JSON display defaults to fixed UTC+8; `--timezone UTC` renders the persisted UTC view. Stop sends SIGTERM and waits 5s by default. `--force` is required to escalate to SIGKILL after grace, and ownership is re-verified immediately before force signaling.

`watchers list` exposes PID, canonical CWD, project hash, interval, started/ended/heartbeat time, status, ADPC/engine identity, and log path. Stale or unverifiable records remain visible but are never signaled solely by PID.

## Coordinator session adapter

```bash
adpc pc-start-coordinator opencode
adpc pc-stop-coordinator opencode
```

Before start, create `<project>/.project-coordinator/adpc-session.json` from an existing OpenCode session only. The file must contain schema version 1, harness `opencode`, a `ses_...` session ID, canonical project CWD, UTC creation/update times, and status. ADPC verifies that `opencode session list` exposes that exact ID for that exact directory, then resumes it with `opencode run --session <id>` and the `/pc-start-coordinator` prompt. It never uses `-c` or creates a replacement session when metadata is absent, ambiguous, or wrong-project.

On recurrent watcher ticks, ADPC resolves the current folder-local Linear viewer, requires exactly one issue assigned to that viewer in the configured monitor project, and reconciles `Agent-idle` / `Agent-working` once at tick end. One-shot watcher runs preserve task polling but do not publish monitor status. Only the issue status is changed; status issue IDs are never cached.

Start delegates watcher activation to the NIN-321 `adpc watcher start` implementation. Stop delegates to `adpc watcher stop`, waits for confirmed stop, then resumes the same OpenCode session with `/pc-stop-coordinator` and marks only `adpc-session.json` inactive. Worker records and sessions are untouched.

`copilot` and `cursor` remain static-setup-capable but coordinator start/stop returns exit code 3 with `UNSUPPORTED_CAPABILITY`; no session or watcher side effect occurs. `doubao` starts and stops the watcher but reports `sessionLifecycle: false`, because it has no session to resume. Adapter status/output timestamps use fixed UTC+8 by default. P-NIN-24 monitoring integration is not part of this command or issue.

Agents should store the existing dispatcher session ID, call the command from the canonical project root, inspect exit code, and never infer a session from `agent-registry.json` or create a new one to bypass validation.

## Troubleshooting

- `doctor` returns JSON with redacted failure context and no secrets.
- `refusing symlinked installation path`: inspect and replace the named symlink; do not force installation through it.
- `install.lock` exists: verify no installer process is running before removing the stale global lock.
- `no previous ADPC version`: no rollback point is available; reinstall a known immutable payload.
- `watcher ownership cannot be verified` while a watcher is recorded: the record and the process disagree. If the process is already gone, `adpc watcher stop` now closes the record out; if it is still running (typical after upgrading ADPC while a watcher was up), `kill <pid>` it and run `adpc watcher stop` again.
- `entrypoint ownership drift`: back up the user file at `~/.local/bin/adpc`; uninstall intentionally leaves it untouched.
