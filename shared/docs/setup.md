# Setup documentation — Project Coordinator ADPC

## Supported global install

```sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/nine-ai-2046-1/agent-driven-project-coordinator/main/install.sh)"
```

No administrator privileges are used. Node.js 20+, `curl`, and `tar` are required. Verify the installed global command:

```sh
adpc version
adpc doctor --json
```

Global code is versioned under `${XDG_DATA_HOME:-~/.local/share}/adpc/`; state, setup manifests, watcher inventory, and logs are under `${XDG_STATE_HOME:-~/.local/state}/adpc/`. The installer never owns project auth, `.project-coordinator`, or `agent-registry.json`.

## Configure agents

```sh
adpc setup
adpc setup --check --json
adpc setup --target opencode
```

Setup detects OpenCode, Copilot, and Cursor executables and installs only available static integrations. Identical hash/content is not rewritten or backed up. Unknown or drifted user files fail unless `--force` is explicit. Copilot/Cursor static setup is supported; their coordinator session lifecycle is not and exits 3.

## Project watcher

Authenticate Linear in the exact project, then run:

```sh
adpc watcher start --every 5m
adpc watcher status --json
adpc watchers list --json
adpc watcher restart --every 5m
adpc watcher stop
```

The lifecycle creates one detached watcher per canonical CWD, stores project dedupe/owner/locks under `.project-coordinator/`, and stores private logs/inventory under ADPC XDG state by project-path hash. Display defaults to fixed UTC+8; stored timestamps remain ISO UTC. Repeated start is a no-op only after PID, process start token, command/executable, owner, and CWD verification.

## Existing coordinator session

Bind an existing OpenCode `ses_...` dispatcher to `.project-coordinator/adpc-session.json`, then:

```sh
adpc pc-start-coordinator opencode
adpc pc-stop-coordinator opencode
```

ADPC verifies the ID in the exact OpenCode project session list and resumes with `--session`; it never uses `-c` and never creates an unrelated session. Start/stop delegate to watcher start/stop. Worker registry records remain untouched.

## Checkout compatibility

`integrations/setup.sh` remains available for repository development and migration. It is not the global/no-admin install path. The checkout watcher script is the same polling engine that ADPC bundles; direct use requires building it with the commands in `integrations/README.md`.

## Troubleshooting

- `adpc doctor --json`: verify installed payload, current identity, and entrypoint.
- `adpc setup --check --json`: diagnose missing, unchanged, drifted, or unsupported integrations without writes.
- `adpc watcher status --json`: inspect exact-project process identity and heartbeat.
- `adpc watchers list --json`: inspect all known inventories, stale state, logs, and UTC+8 display times.
- Stale lifecycle/install/setup lock: verify no process is active before manual removal; automatic takeover is intentionally disabled.
- Wrong-account auth: run `linear auth login` in the exact project, then verify `linear auth whoami --json` there.
- Copilot/Cursor coordinator command: unsupported by design; use static setup only until a documented session API exists.
