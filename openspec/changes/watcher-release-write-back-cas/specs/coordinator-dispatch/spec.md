# Spec Delta

## Purpose

Make the dispatch-claim release write only into the registry version it read, so a concurrent writer's record
survives instead of being replaced by the release's older view.

## MODIFIED Requirements

### Requirement: OpenCode public CLI is used
The watcher MUST contact the current main session through `opencode run --session <id>` and MUST NOT invoke private APIs. Its only registry write is the release of the claim its own run created, and that write MUST run only against the file version it read.

#### Scenario: Supported scripted contact
- **WHEN** an event is dispatchable and a unique main session is resolved
- **THEN** the notification is passed as a fixed argument list to `opencode run --session`

#### Scenario: Release of a claim on a v1 file the reader read in full
- **WHEN** the registry has no `schemaVersion` marker and every record in the file was returned by the reader
- **THEN** the claim is released in place and `REGISTRY_RELEASED` names the session, issue, kind and exit code

#### Scenario: Release on a v2 file
- **WHEN** the registry carries a `schemaVersion` marker
- **THEN** no write happens, the file stays byte-identical, and `RELEASE_SKIPPED` names `reason=v2-registry` with the marker value

#### Scenario: Release on a v1 file that lost a record to the reader
- **WHEN** the file holds more records than the reader returned (a record with no `sessionId` is dropped)
- **THEN** no write happens, the file stays byte-identical, and `RELEASE_SKIPPED` names `reason=records-dropped` with the raw and parsed counts

#### Scenario: The release target is itself the dropped record
- **WHEN** the record that would answer this release is the one the reader dropped
- **THEN** the release resolves to no claim (`reason=claim-changed`), no other record is released in its place, and nothing is written

#### Scenario: Another writer changed the file before the write-back
- **WHEN** the registry's identity (`ino` + `mtime` + `size`) or its bytes no longer match the version the release read
- **THEN** no write happens, the other writer's file is left exactly as it wrote it, and `RELEASE_SKIPPED` names `reason=registry-raced` with both identities

#### Scenario: The registry vanished before the write-back
- **WHEN** the registry file no longer exists by the time the release would write
- **THEN** nothing is written, no file is recreated, and `RELEASE_SKIPPED` names `reason=registry-raced` with `now=[absent]`

## ADDED Requirements

### Requirement: A conditional write is a precondition, not a lock
The write-back MUST compare the file immediately before the rename and abandon the write on a mismatch. It MUST NOT claim to close the window completely: a write landing between that comparison and the rename is still lost, and that gap MUST be recorded as residual risk rather than silently presented as a guarantee.

#### Scenario: Report the race, not just the decision
- **WHEN** a release is abandoned because the file changed
- **THEN** the log line carries the identity that was read and the identity found, so the operator can tell which writer won without re-reading the file

#### Scenario: The harness switch costs time, not data
- **WHEN** the Doubao adapter writes while an OpenCode release is in flight
- **THEN** the adapter's record and its `pending` intent are still in the file afterwards, and the claim is cleared by the adapter or the busy TTL
