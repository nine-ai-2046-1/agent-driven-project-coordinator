# Spec Delta

## Purpose

Make a burst of comment jobs visible to the worker that has to do them: the dispatch decision still reads only
the newest comment, but the brief names every job that is still open.

## ADDED Requirements

### Requirement: The brief carries the card's open jobs
The brief SHALL include a `pending jobs:` section derived from the card's own comment thread, listing every
top-level `[JOB <note-id>]` comment that has no reply whose first line is `[DELIVERY <note-id>]` or
`[FAILED <note-id>]` for the same note-id.

#### Scenario: Burst of jobs behind the newest comment
- **WHEN** a card carries three `[JOB]` comments and the newest one triggers the tick
- **THEN** the brief names all three open jobs, oldest first, not only the newest

#### Scenario: A delivered job is not offered again
- **WHEN** `[JOB fb-0002]` has a reply `[DELIVERY fb-0002]`
- **THEN** `fb-0002` SHALL NOT appear in the pending list

#### Scenario: A failed job is closed, not retried
- **WHEN** `[JOB fb-0002]` has a reply `[FAILED fb-0002]`
- **THEN** `fb-0002` SHALL NOT appear in the pending list

#### Scenario: A mismatched reply closes nothing
- **WHEN** `[JOB fb-0001]` has a reply `[DELIVERY fb-9999]`
- **THEN** `fb-0001` SHALL remain pending

### Requirement: Emptiness is stated, not implied
The `pending jobs:` section SHALL always be present in the brief and SHALL read `pending jobs: none` when no
job is open.

#### Scenario: A card with no jobs
- **WHEN** the thread has no `[JOB]` comment
- **THEN** the brief contains the literal line `pending jobs: none`

### Requirement: The list is bounded
At most ten open jobs SHALL be listed; the remainder SHALL be reported as a count with the command to read the
rest, so one long-lived dispatch card cannot grow the brief without limit.

#### Scenario: Twelve open jobs
- **WHEN** twelve `[JOB]` comments are open
- **THEN** ten rows are listed and the brief states that two more are not listed
