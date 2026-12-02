# Integrations

`setup.sh` is the single entry point. Source files live in `shared/`; installers only copy or generate harness-specific files.

## Usage

```sh
integrations/setup.sh --all                       # all harnesses
integrations/setup.sh --target opencode           # one harness
integrations/setup.sh --check                     # report, change nothing
integrations/setup.sh --all --force               # overwrite without backup
integrations/setup.sh --all --uninstall           # remove installed files
```

By default an existing destination file is copied to `<path>.bak` before being replaced.

## What gets installed

| Harness | Agent | Skills | Commands |
| --- | --- | --- | --- |
| OpenCode | `~/.config/opencode/agents/project-coordinator.md` | `~/.config/opencode/skills/pc-*/SKILL.md` | `~/.config/opencode/commands/pc-*.md` |
| Copilot | `~/.copilot/agents/project-coordinator.agent.md` | `~/.copilot/skills/pc-*/SKILL.md` | skills act as `/pc-*` slash commands |
| Cursor | version-dependent | `~/.cursor/skills/pc-*/SKILL.md` | skills act as `/pc-*` slash commands |

Global kit files go to `~/.project-coordinator/`: `COORDINATOR.md`, `config.json`, and one `manifest-<target>.txt` per harness. Runtime state remains visible in the workspace as `agent-registry.json` and `projects/`.

## Harness notes

- **OpenCode** has separate agent, skill and command catalogues, so all three are installed. A command is a thin wrapper that loads the matching `pc-*` skill.
- **Copilot** exposes skills directly as slash commands. The agent file is generated from the shared source with a Copilot-compatible frontmatter; the body is unchanged.
- **Cursor** loads skills from `~/.cursor/skills/`. An optional user-level rule is installed for discoverability; rule locations vary by Cursor version, so verify with `--check` and adjust if your version differs. The skills are the portable part.

## Uninstall

`--uninstall` only removes paths recorded in the manifests. If you edited an installed file, back it up first. Backups created during install (`*.bak`) are not removed automatically.
