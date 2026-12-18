# Spec Delta

## Purpose

Keep a dispatch-claim release from rewriting a registry file that the writer only partly understood.

## MODIFIED Requirements

### Requirement: OpenCode public CLI is used
The watcher MUST contact the current main session through `opencode run --session <id>` and MUST NOT invoke private APIs. Its only registry write is the release of the claim its own run created, and that write MUST NOT run against a file its reader could not read in full.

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

## ADDED Requirements

### Requirement: A skipped release is not a failed release
The watcher MUST treat a refused write-back as a settled, non-fatal outcome: the run is still recorded as dispatched, and the claim it could not clear is left to the busy TTL rather than retried against the same file.

#### Scenario: Harness switch with a run in flight
- **WHEN** a workspace moved from the Doubao harness to OpenCode releases a claim against a v2 file holding an in-flight record
- **THEN** the card is not re-dispatched before the busy TTL expires, and the in-flight record and its `pending` intent are still in the file afterwards