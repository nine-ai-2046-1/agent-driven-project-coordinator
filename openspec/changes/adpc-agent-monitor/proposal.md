# Proposal

## Why

The Agent Status Linear project is control-plane availability data, but the completed ADPC watcher and coordinator currently know only ordinary task projects. Without an explicit monitor contract, its issues could be treated as real work and active agents could not publish a reliable `Agent-idle` or `Agent-working` state for operators.

## What Changes

- Add `adpc setup --agent-monitor 24` validation and canonical global monitor configuration.
- Require every recurrent watcher tick and every `pc-*` command to re-read current global config before routing or capacity decisions.
- Hard-exclude the configured monitor project and every issue in it from all watcher, coordinator, queue, capacity, feedback, and task-selection paths.
- Reconcile exactly one status issue assigned to the current folder-local Linear identity on each recurrent watcher tick.
- Update only `Agent-idle` / `Agent-working`, only when the current status differs, and never mutate comments, descriptions, assignees, or status-ticket task state.
- Define observable fail-safe behavior for stale config, missing/multiple status issues, auth failures, status update errors, and direct monitor-issue notifications.
- Keep ISO-8601 UTC in persisted timestamps and use fixed `UTC+8` for all monitor display/operational rendering.
- Preserve the deployment assumption that one Linear identity belongs to one coding-agent instance/project folder; do not introduce cross-folder same-account arbitration.

## Capabilities

### New Capabilities
- `monitor-config`: Canonical project resolution, global persisted configuration, strict schema, and fresh reads on every tick/command.
- `monitor-exclusion`: Total exclusion and rejection of monitor project/issues across routing, queues, capacity, and direct notifications.
- `monitor-reconciliation`: Current-user/assigned-issue lookup and once-per-tick `Agent-idle` / `Agent-working` reconciliation.
- `monitor-observability`: Fail-safe warnings, diagnostics, time rendering, and acceptance evidence for monitor operations.

### Modified Capabilities

None. Durable OpenSpec specs have not yet been populated; the completed `adpc-global-cli` change remains a delta plan rather than an archived durable spec.

## Impact

- Future changes affect ADPC setup, global config loading, watcher polling/dispatch/capacity logic, `pc-*` command routing, Linear issue lookup, logs/diagnostics, and user/developer/setup/security docs.
- `P-NIN-24` / its current resolved project UUID is control-plane state, not a real work project.
- NIN-331 completes planning only. Runtime sequencing is NIN-332 configuration/exclusion, NIN-333 tick reconciliation, and NIN-334 full security/E2E verification.
- No P-NIN-24 monitor runtime code, status mutation, P-NIN-24 issue caching, or NIN-330+ monitor behavior is implemented by this planning change.
