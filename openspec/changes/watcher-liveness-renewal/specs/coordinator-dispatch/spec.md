# Spec Delta

## Purpose

Route Linear events to the existing OpenCode coordinator exactly when safe, using a capacity claim that
expires instead of a status that can never be released.

## MODIFIED Requirements

### Requirement: Busy projects defer new work
The watcher MUST NOT repeatedly send new-work notifications while a matching project worker still claims
capacity. A claim is a registry record with `active` status whose `updatedAt` is within the configured
busy TTL (default 30 minutes); a record older than that MUST NOT be treated as a claim.

#### Scenario: Active matching worker
- **WHEN** an eligible new issue is found while a matching registry record has active status and a fresh `updatedAt`
- **THEN** the watcher records the issue as pending and sends no `NEW-ISSUE` notification

#### Scenario: Expired matching worker
- **WHEN** an eligible new issue is found while the matching record's active status is older than the busy TTL
- **THEN** the watcher treats capacity as available, logs `REGISTRY_STALE`, and sends `NEW-ISSUE`

### Requirement: Deferred work is released without starvation
The watcher MUST reevaluate deferred work on each poll and dispatch at most the oldest pending project
issue when capacity opens, where capacity opens either because no matching active worker remains or
because the remaining claim has expired.

#### Scenario: Worker becomes idle
- **WHEN** no matching active worker remains and a pending project issue exists
- **THEN** exactly one oldest pending `NEW-ISSUE` event is sent

#### Scenario: Worker claim expires
- **WHEN** a pending project issue exists and the only matching active claim exceeds the busy TTL
- **THEN** exactly one oldest pending `NEW-ISSUE` event is sent, and the same issue is not sent twice on later polls

### Requirement: OpenCode public CLI is used
The watcher MUST contact the current main session through `opencode run --session <id>` and MUST NOT
invoke private APIs or mutate the agent registry. Capacity expiry MUST therefore be evaluated at read
time from the registry's `updatedAt`, never by rewriting the record.

#### Scenario: Supported scripted contact
- **WHEN** an event is dispatchable and a unique main session is resolved
- **THEN** the notification is passed as a fixed argument list to `opencode run --session`

#### Scenario: Expiry requires no registry write
- **WHEN** a capacity claim expires during a poll
- **THEN** `agent-registry.json` remains byte-identical and the expired claim is reported only through logs
