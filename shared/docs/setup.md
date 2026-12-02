# Setup documentation — Project Coordinator

## Install

From the workspace root:

```sh
integrations/setup.sh --all
```

Or target one harness:

```sh
integrations/setup.sh --target opencode
integrations/setup.sh --target copilot
integrations/setup.sh --target cursor
```

Options:

| Flag | Effect |
| --- | --- |
| `--all` | Install every supported harness |
| `--target <name>` | Install one harness (`opencode`, `copilot`, `cursor`) |
| `--check` | Report what is installed; change nothing |
| `--uninstall` | Remove files listed in the install manifest |
| `--force` | Overwrite existing files without backing them up |

The installer is idempotent. By default, existing destination files are backed up with a `.bak` suffix before being replaced.

## Installed paths

| Harness | Destination |
| --- | --- |
| OpenCode | `~/.config/opencode/agents/project-coordinator.md`, `~/.config/opencode/skills/pc-*/`, `~/.config/opencode/commands/pc-*.md` |
| Copilot | `~/.copilot/agents/project-coordinator.agent.md`, `~/.copilot/skills/pc-*/` |
| Cursor | `~/.cursor/skills/pc-*/` |

Global kit files: `~/.project-coordinator/COORDINATOR.md`, `config.json`, `manifest.txt`.

Runtime state stays visible in the workspace: `agent-registry.json` and `projects/`.

## Verify

```sh
integrations/setup.sh --check
```

Then in a fresh session:

```
/pc-start-coordinator
/pc-agent-list
```

## Troubleshooting

- **Command not found** — run `--check`; confirm the harness reads the global directory listed above and start a new session so it reloads customizations.
- **Skill not found** — skill IDs are path-derived and case-sensitive; use exactly `pc-*`.
- **Wrong project resolved** — pass the `P-XXX` ID explicitly. `get_project` cannot resolve a full URL, but the dispatcher strips URLs first.
- **Uninstall incomplete** — `--uninstall` removes only files recorded in `manifest.txt`; user edits to those paths are removed too, so back up anything you changed.
