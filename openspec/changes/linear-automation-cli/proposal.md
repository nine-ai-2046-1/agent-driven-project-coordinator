# Proposal

## Why

The coordinator currently relies on manual OpenCode notifications. A fail-closed watcher is needed to discover assigned Linear work, route stakeholder feedback once, and avoid repeatedly pushing new work while a project worker is active.

## What Changes

- Add a TypeScript CLI with an executable shell entrypoint for one-shot and interval polling.
- Require folder-local Linear CLI authentication and stop without dispatching if it is unavailable.
- Poll assigned Backlog and InProgress issues, persist deduplication state atomically, and route coordinator notifications through `opencode run --session`.
- Gate project-level `NEW-ISSUE` dispatch using visible `agent-registry.json` capacity state; queue rather than repeatedly notify a busy project.
- Add mocked integration tests, adversarial security verification, and concise setup documentation.

## Capabilities

### New Capabilities
- `linear-polling`: folder-authenticated discovery, comment inspection, durable deduplication, and fail-closed state handling.
- `coordinator-dispatch`: capacity-aware OpenCode routing for new issues and stakeholder control messages.
- `scheduled-watcher`: one-shot and recurrent interval execution with overlap protection.

### Modified Capabilities

None.

## Impact

- Adds a small Node.js TypeScript project and executable under `integrations/`.
- Reads Linear through the public `linear` CLI and contacts OpenCode through `opencode run`.
- Reads `agent-registry.json` but never mutates it.
- Adds runtime state, tests, OpenSpec artifacts, and documentation/security evidence within this repository.
