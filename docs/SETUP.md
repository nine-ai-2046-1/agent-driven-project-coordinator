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

`adpc setup` probes `opencode`, `copilot`/`github-copilot-cli`, and `cursor` on `PATH`. It installs static coordinator assets only for CLIs that are actually detected. A missing CLI is reported as `missing` and no destination is created. Copilot and Cursor static assets are supported, but session start/stop lifecycle remains reported as unsupported until an evidenced versioned API exists. OpenCode session capability is recorded explicitly.

Installed global protocol: `~/.project-coordinator/COORDINATOR.md`. Harness assets:

- OpenCode: agent, `pc-*` skills, and command wrappers under `~/.config/opencode/`.
- Copilot: generated agent and `pc-*` skills under `~/.copilot/`.
- Cursor: `pc-*` skills and the discoverability rule under `~/.cursor/`.

Setup assets come from the active versioned ADPC payload. Per-harness manifests live under `${XDG_STATE_HOME:-~/.local/state}/adpc/setup/`. Identical hashes are not rewritten or backed up. An unknown existing file or user-modified managed file fails closed; `adpc setup --force` creates a private backup and replaces it. `--check` never writes destinations or manifests.

After installing a new supported agent, rerun `adpc setup`; only that newly detected harness is changed. For agent automation, parse `--json`, treat a non-zero exit as ownership/capability failure, and never substitute a fresh session for unsupported Copilot/Cursor lifecycle operations.

## Watcher lifecycle

Run lifecycle commands from the coordinator project directory:

```bash
adpc watcher start [--every 5m]
adpc watcher status [--json]
adpc watcher stop [--grace 5000] [--force]
adpc watcher restart [--every 5m] [--force]
adpc watchers list [--json] [--timezone UTC-8]
```

The first start creates one detached watcher for the canonical real working directory. Repeating start for the same directory is a no-op only when PID, process start token, executable, owner file, and CWD all still match. Different project directories receive different processes and project-hash log/inventory partitions.

Per-project state remains under `<cwd>/.project-coordinator/`: watcher owner metadata, engine dedupe state, poll lock, and lifecycle lock. Global logs/manifests are under `${XDG_STATE_HOME:-~/.local/state}/adpc/logs/<project-hash>/` and `watchers/<project-hash>.json`. Setup, installer, and watcher lifecycle never mutate `agent-registry.json` or Linear auth.

The default interval is 5m; accepted range is 1s–30d. Stored timestamps are ISO UTC. Human/JSON display defaults to UTC; `--timezone UTC-8` renders a deterministic fixed UTC-08:00 label without changing persisted data. Stop sends SIGTERM and waits 5s by default. `--force` is required to escalate to SIGKILL after grace, and ownership is re-verified immediately before force signaling.

`watchers list` exposes PID, canonical CWD, project hash, interval, started/ended/heartbeat time, status, ADPC/engine identity, and log path. Stale or unverifiable records remain visible but are never signaled solely by PID.

## Troubleshooting

- `doctor` returns JSON with redacted failure context and no secrets.
- `refusing symlinked installation path`: inspect and replace the named symlink; do not force installation through it.
- `install.lock` exists: verify no installer process is running before removing the stale global lock.
- `no previous ADPC version`: no rollback point is available; reinstall a known immutable payload.
- `entrypoint ownership drift`: back up the user file at `~/.local/bin/adpc`; uninstall intentionally leaves it untouched.
