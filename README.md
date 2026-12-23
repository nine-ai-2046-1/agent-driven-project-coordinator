# Project Coordinator

A thin dispatcher plus long-lived per-project workers. The global `adpc` CLI installs the coordinator, configures detected coding agents, supervises per-project Linear watchers, and resumes an existing coordinator session.

## Install ADPC

```sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/nine-ai-2046-1/agent-driven-project-coordinator/main/install.sh)"
```

Node.js 20+, `curl`, `tar`, and the `linear` CLI on `PATH` (required by `adpc watcher start` and `adpc setup --agent-monitor`) are required. No administrator privileges are used. For supply-chain pinning, set `ADPC_REF=<40-hex-commit-sha>` before installing; for private forks or mirrors, set `GITHUB_TOKEN` (or `ADPC_GITHUB_TOKEN`). Ensure `~/.local/bin` is on `PATH`, then verify (the number is bumped on every merge to `main` — see [docs/VERSIONING.md](docs/VERSIONING.md)):

```sh
adpc version          # 0.1.1
adpc version --json   # version + commit identity + payload root
adpc doctor --json
```

The installer stores versioned code under `${XDG_DATA_HOME:-~/.local/share}/adpc/` and lifecycle/manifests/logs under `${XDG_STATE_HOME:-~/.local/state}/adpc/`. It never overwrites project credentials, `.project-coordinator`, or `agent-registry.json`.

## Human quick start

```sh
adpc setup
adpc setup --agent-monitor 24
adpc setup --check
```

From a coordinator project with existing folder-local Linear auth and an existing OpenCode session recorded in `.project-coordinator/adpc-session.json`:

```sh
adpc pc-start-coordinator opencode
adpc watcher status --json
adpc watchers list --json
adpc pc-stop-coordinator opencode
```

`setup` installs only integrations for the CLIs it detects (OpenCode, Copilot, Cursor, Doubao). Copilot/Cursor session start/stop remains unsupported and exits 3; their static setup support is separate. Direct watcher commands are available for diagnosis and manual intervention:

```sh
adpc watcher start --every 5m
adpc watcher restart --every 5m
adpc watcher stop
```

### Doubao harness

Doubao is a fourth harness inside this repo — same dispatcher, same locks, same records, different CLI:

```sh
adpc setup --target doubao          # global protocol + pc-* skills under ~/.agents/skills
adpc watcher start --harness doubao --every 5m
adpc watcher status --json
```

`clear-streak NIN-123` only zeroes the preemption counter; the card is still in `AssigneeHaveFeedback`, so move it back to an active status yourself or it will not be dispatched again.

The watcher sends each card as a **self-contained brief on stdin** (`doubao -C <repo> --permission-mode always_allow -p - --output-format json`), names the `pc-*` skill the card needs, and wraps every piece of Linear text in a `<linear-data>` block declared to be data, not instructions. The scope is either `--project-id P-…` or, with no flag, every issue assigned to the watcher account (`--all-projects` explicit). A watcher already recorded for one project refuses to widen without `--all-projects` (`SCOPE_EXPANDED`), and `adpc watcher status --json` reports `queue.queued` / `queue.deferred` so "nothing queued" is distinguishable from "waiting on a live run". The CLI version floor is `2.39.1`; a lower or unreadable version stops dispatch for the whole tick rather than guessing.

Doubao keeps one conversation per project workspace — not per issue. A card is refused rather than retried when the same brief already ran against an unchanged card (`DUPLICATE_BRIEF`), when a live run moved the conversation past the recorded baseline without reporting progress (`PROGRESS_UNREPORTED`), and after two consecutive preemptions (`PREEMPTED_ESCALATE`). Refusals that need a human are posted once to the issue as a comment; `adpc` keeps no comment state.

To exit an escalation after you have looked at the card:

```sh
node <payload>/integrations/linear-watcher/dist/cli.js clear-streak NIN-123
```

A `DUPLICATE_BRIEF` refusal has its own exit — `clear-duplicate <ISSUE> --hash <sha256:…>` forgets **that** brief, `--all` forgets the whole history, and with neither the last entry is dropped. The hash is matched **exactly** (copy it whole from the refusal; a prefix is not accepted, and `--hash` with no value is an error rather than a silent "drop the last one"). Use the hash the refusal prints: on A → B → A the newest entry is B, so "drop the last one" would release B and leave A refused. The command touches nothing else — the session, the state and the attempt trail stay.

The history is bounded at 12 **settled attempts** (an attempt is recorded when it settles, not when it is sent), so it is a duplicate guard, not a permanent ledger: after a dozen further attempts on the same card, the oldest brief can be dispatched again.

### Dispatch timeout

One dispatch may take **60 minutes** by default. Real work (provisioning, long builds) regularly needs 30–60, and a card killed at 15 needed a settle plus a re-dispatch, which costs more than waiting. Three layers decide, highest first:

1. a label on the card, `timeout:90m` — the card that needs three hours says so, the cards behind it keep the normal budget;
2. `<workspace>/.project-coordinator/watcher-runtime.json` — `{"dispatchTimeoutMs": "2h"}` (ms or a duration string), **re-read every tick**, so raising the budget does not need a restart;
3. `--dispatch-timeout` / `ADPC_DISPATCH_TIMEOUT`, then the 60-minute default.

Bounds are 30 s … 8 h. A value outside them, an unreadable file or a malformed label is logged as `TIMEOUT_CONFIG_IGNORED` and skipped rather than applied. The watcher is serial, so a longer timeout is latency for the cards behind — the per-card label is the way to give one card the long budget without giving it to all of them.

The lock follows the budget: the holder records the timeout it is working under on its lock token, and staleness is judged by the **larger** of the holder's and the reader's values. Without that, the `acquiredAt` backstop (twice the timing policy) fired at 30 minutes inside a legal 60-minute run and let a second writer into the workspace.

All persisted times are ISO UTC. Displayed times default to fixed UTC+8; `--timezone UTC` is available for watchers inventory diagnostics.

## Agent quick start

Use fixed child arguments and inspect exit codes. After install, run `adpc setup --check --json`, then from the canonical project directory bind `adpc-session.json` to an already existing OpenCode session and call `adpc pc-start-coordinator opencode --json`. Never create or substitute a fresh session, and never route Copilot/Cursor through an invented continuation API.

## Coordinator notifications

`pc-start-coordinator` adopts dispatcher behavior. Notifications use one whitespace-separated reference:

```text
NEW-PROJECT NIN-123
CHECK-PROGRESS NIN-123
FEEDBACK NIN-123
NEW-ISSUE P-NIN-22
AGENT-LIST
```

The full protocol is [COORDINATOR.md](./COORDINATOR.md).

## Repository development layout

| Path | Purpose |
| --- | --- |
| `install.sh` | public user-local bootstrap |
| `packages/adpc/` | global CLI, installer/setup/watcher/adapter tests and release packaging |
| `shared/` | protocol, agents, skills, commands, and kit docs |
| `integrations/linear-watcher/` | bundled folder-local polling engine |
| `docs/SETUP.md` | complete installation, operation, and troubleshooting |
| `docs/STATUS-CONTRACT.md` | what each of the 15 Linear statuses means to the watcher, and the three ways a handoff goes silent |
| `docs/SECURITY.md` | consolidated threat model, findings, and acceptance evidence |
| `docs/COMMENT-JOB-PROTOCOL.zh.md` | 用 comment 做派工隊列：`[JOB]` / `[DELIVERY]` / `[ACCEPTED]` 協議、紀律、起隊列步驟、排查（中文） |

Checkout-local `integrations/setup.sh` remains a compatibility/development path; `adpc setup` is the supported global entrypoint.

## Verification

```sh
npm --prefix packages/adpc run check
npm --prefix integrations/linear-watcher run check
bash packages/adpc/test-bootstrap.sh
bash packages/adpc/test-setup.sh
bash packages/adpc/test-watcher.sh
bash packages/adpc/test-adapter.sh
bash packages/adpc/test-full-e2e.sh
npm --prefix packages/adpc audit
npm --prefix integrations/linear-watcher audit
openspec validate --all --strict
```

Implementation is tracked through NIN-318–NIN-323 in the Project Coordinator Linear project. P-NIN-24/NIN-330 monitor behavior is not part of this delivery.
