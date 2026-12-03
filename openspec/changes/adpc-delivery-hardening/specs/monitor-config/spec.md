# Spec Delta

## Purpose

Require monitor project resolution to accept the documented real Linear CLI shape and to source unit fixtures from versioned external-command transcripts.

## ADDED Requirements

### Requirement: Real Linear project shape is accepted
Monitor project resolution SHALL derive canonical identity from the documented Linear CLI JSON fields that are actually emitted, rather than a fictional required field.

#### Scenario: Real project transcript
- **WHEN** Linear returns a wrapped project with UUID `id`, `slugId`, `name`, `url`, and teams but no `identifier`
- **THEN** ADPC SHALL resolve and validate the canonical project identity using the requested reference plus verified response fields

### Requirement: Monitor fixtures preserve external provenance
Monitor acceptance fixtures SHALL originate from a sanitized, versioned real CLI transcript.

#### Scenario: Fictional monitor shape
- **WHEN** an acceptance fixture invents `identifier`, `projectId`, or `uuid` fields not present in its captured transcript
- **THEN** the fixture SHALL be rejected by the verification gate

#### Scenario: Tool output changes
- **WHEN** a newer Linear CLI changes the project response shape
- **THEN** transcript drift SHALL fail comparison and require an explicit migration fixture and parser review
