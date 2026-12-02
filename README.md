# Project Coordinator

A thin dispatcher plus long-lived per-project workers. You send a notification; the dispatcher finds or creates the right worker and follows up. All heavy work stays in child sessions, Linear comments and cloned repos.

## Quick start

1. Install the customizations globally:

   ```sh
   integrations/setup.sh --all
   ```

2. In a fresh session, adopt the dispatcher role:

   ```
   /pc-start-coordinator
   ```

3. Send a notification:

   ```
   NEW-PROJECT NIN-123
   ```

   Or use the command form:

   ```
   /pc-new-project NIN-123
   ```

   A project ID also works: `/pc-new-project P-NIN-22` auto-selects the oldest unhandled issue in that project. There is no interactive human in the loop — questions and approval requests are posted as Linear comments and the agent proceeds with a recorded default.

4. Inspect workers:

   ```
   /pc-agent-list
   ```

## Notification grammar

```
{TYPE} [ID]
```

Whitespace-separated; no ` - ` separators. **One ID is enough.** It may be a `NIN-xxx` issue ID or a `P-XXX` project ID (a project URL or slug also works). The dispatcher detects the kind and derives the other side via Linear. Supplying both IDs is still accepted.

| TYPE | Command |
| --- | --- |
| NEW-PROJECT | `/pc-new-project` |
| CHECK-PROGRESS | `/pc-check-progress` |
| FEEDBACK | `/pc-feedback` |
| NEW-ISSUE | `/pc-new-issue` |
| AGENT-LIST | `/pc-agent-list` |

The full protocol lives in [COORDINATOR.md](./COORDINATOR.md).

## Layout

| Path | Purpose |
| --- | --- |
| `COORDINATOR.md` | Protocol / single source of truth |
| `agent-registry.json` | Visible registry of workers and session IDs |
| `projects/` | Container for cloned project repos |
| `shared/agents/` | `project-coordinator` worker agent source |
| `shared/skills/` | Seven portable `pc-*` skills |
| `shared/commands/` | Seven OpenCode command wrappers |
| `shared/docs/` | Documentation about the coordinator kit itself |
| `integrations/` | Setup CLI and per-harness installers |

Project deliverable docs and `SECURITY.md` are produced by workers inside each cloned repo's `docs/` folder, or wherever the issue specifies.

## Supported harnesses

- OpenCode: agent, skills and commands installed under `~/.config/opencode/`
- VS Code Copilot: agent under `~/.copilot/agents/`, skills under `~/.copilot/skills/`
- Cursor: skills under `~/.cursor/skills/`

Run `integrations/setup.sh --check` to see what is installed. See [integrations/README.md](./integrations/README.md) for install options and uninstall behaviour.

## Automated Linear watcher

The optional TypeScript watcher can turn assigned Linear work and new stakeholder comments into coordinator notifications. Build it once from this repository root:

```sh
npm --prefix integrations/linear-watcher install
npm --prefix integrations/linear-watcher run build
```

The watcher requires folder-local Linear authentication in this repository (`.linear/auth.json`). Authenticate here before running it:

```sh
linear auth login
linear auth status --json
linear auth whoami --json
```

Run a single poll or continue at a fixed delay:

```sh
integrations/linear-watcher/watcher.sh
integrations/linear-watcher/watcher.sh --every 5m
```

It queues newly assigned Backlog work while the matching project is busy, re-evaluates the queue on each poll, and routes `[CHECK-PROGRESS]`, `[CHECK-AGENTS]`, and other external comments to the assigned worker. Poll state, the queue, and the exclusive lock stay under `.project-coordinator/`; the watcher reads `agent-registry.json` but does not mutate it. See [setup documentation](./shared/docs/setup.md#linear-automation-watcher) for options and troubleshooting.

## Linear

Implementation is tracked in [NIN-292](https://linear.app/nineai/issue/NIN-292/project-coordinator-dispatcher-worker-system) with ten sub-issues under the same project.
