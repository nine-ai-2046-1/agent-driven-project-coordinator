# Spec Delta

## Purpose

Define where Doubao CLI reads coordinator assets, and state explicitly which assets are not
installed so that setup never invents a contract the harness does not have.

## ADDED Requirements

### Requirement: Doubao skill assets install globally

Doubao coordinator skills MUST be installed to `~/.agents/skills/<name>/SKILL.md`, and setup MUST
NOT rely on a project-level `.agents/skills` directory as the primary destination.

#### Scenario: Global install is the supported path
- **WHEN** `adpc setup` runs with the Doubao harness detected
- **THEN** every `pc-*` skill is written under `~/.agents/skills/` and recorded in the Doubao setup manifest with its digest

#### Scenario: Project-level directory is present
- **WHEN** a project contains `.agents/skills/<name>/SKILL.md`
- **THEN** setup still installs the global copy, because a project-level skill file has been observed on disk without appearing in the CLI's disclosed skill list

### Requirement: Worker role ships as a document

The worker role body MUST be installed to `~/.project-coordinator/WORKER.md`, and the dispatch
brief MUST reference it, because Doubao CLI has no custom-agent definition directory.

#### Scenario: Worker role available without an agent registry
- **WHEN** a Doubao worker session starts
- **THEN** it can read `~/.project-coordinator/WORKER.md` and the standing orders it carries; nothing is installed under a non-existent agents directory

#### Scenario: Nesting is prompt-enforced
- **WHEN** a worker considers spawning further workers
- **THEN** the prohibition comes from `WORKER.md`, and the documentation states that this is prompt discipline rather than a harness-enforced constraint

### Requirement: No command assets for Doubao

Setup MUST NOT install slash-command files for Doubao, because the CLI exposes no user command
directory; the coordinator protocol's plain-text grammar remains the entry point.

#### Scenario: Plain text dispatch
- **WHEN** the dispatcher receives `NEW-ISSUE P-NIN-22`
- **THEN** it behaves exactly as it would for the equivalent `/pc-new-issue` command, with no command file installed

### Requirement: Project instruction files require consent

Setup MUST NOT create or modify `AGENTS.md` in a project directory unless the user explicitly runs
the init path that writes it.

#### Scenario: Silent write refused
- **WHEN** `adpc setup` runs against a project that already has an `AGENTS.md`
- **THEN** the file is left byte-identical and any suggested protocol pointer is printed instead of written
