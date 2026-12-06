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

`setup` installs only integrations for OpenCode/Copilot/Cursor CLIs it detects. Copilot/Cursor session start/stop remains unsupported and exits 3; their static setup support is separate. Direct watcher commands are available for diagnosis and manual intervention:

```sh
adpc watcher start --every 5m
adpc watcher restart --every 5m
adpc watcher stop
```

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
| `docs/SECURITY.md` | consolidated threat model, findings, and acceptance evidence |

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
