# Spec Delta

## Purpose

Define where Doubao CLI reads coordinator assets, state explicitly which assets are not installed,
and require the load path to be proven rather than assumed, so setup never invents a contract the
harness does not have.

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

#### Scenario: Skills are named, never auto-disclosed
- **WHEN** a brief relies on a `pc-*` skill without naming it
- **THEN** the skill is inert in a headless run — measured: a freshly installed skill was ignored on a generic request and the loader's skill count did not change, while the same run answered correctly once the brief named the skill — so every brief and `WORKER.md` names the skills it depends on and `shared/docs/known-gaps.md` records the absence of automatic disclosure

### Requirement: Worker role ships as a document that something reads

The worker role body MUST be installed to `~/.project-coordinator/WORKER.md`, the dispatch brief MUST
open by telling the worker to read it, and the setup documentation MUST state that no CLI mechanism
loads it automatically.

#### Scenario: Worker role available without an agent registry
- **WHEN** a Doubao worker session starts
- **THEN** it can read `~/.project-coordinator/WORKER.md` and the standing orders it carries; nothing is installed under a non-existent agents directory

#### Scenario: Read is verified, not assumed
- **WHEN** a headless run is told to read `WORKER.md` first and asked for a marker inside it
- **THEN** it returns the marker — measured — so the role file is a working mechanism; the probe stays in the design as the reason it is trusted, and a future CLI change that breaks it becomes a `known-gaps.md` entry

#### Scenario: Nesting is prompt-enforced
- **WHEN** a worker considers spawning further workers
- **THEN** the prohibition comes from `WORKER.md`, and the documentation states that this is prompt discipline rather than a harness-enforced constraint

### Requirement: No command or agent assets for Doubao

Setup MUST NOT install slash-command or agent-definition files for Doubao, because the CLI exposes
neither directory, and the capability map MUST record what a brief may therefore not rely on.

#### Scenario: Plain text dispatch
- **WHEN** the dispatcher receives `NEW-ISSUE P-NIN-22`
- **THEN** it behaves exactly as it would for the equivalent `/pc-new-issue` command, with no command file installed

#### Scenario: Brief quotes a slash command
- **WHEN** a brief or protocol file references `/pc-*` or `--agent <name>`
- **THEN** the known-gaps entry states the plain-text equivalent and that agent selection has no counterpart

### Requirement: Project instruction files require consent

Setup MUST NOT create or modify `AGENTS.md` in a project directory unless the user explicitly runs
the init path that writes it.

#### Scenario: Silent write refused
- **WHEN** `adpc setup` runs against a project that already has an `AGENTS.md`
- **THEN** the file is left byte-identical and any suggested protocol pointer is printed instead of written

#### Scenario: Existing pointer is not duplicated
- **WHEN** the init path runs against an `AGENTS.md` that already contains the protocol pointer
- **THEN** the file is left unchanged and the run reports that it was already present

### Requirement: Setup is repeatable and reversible

Running setup twice MUST leave the same assets with the same digests, and setup MUST report what it
would remove when the harness is deselected, without deleting files it did not install.

#### Scenario: Second run
- **WHEN** `adpc setup` runs again for Doubao
- **THEN** no duplicate files appear, digests are unchanged, and the manifest is identical

#### Scenario: CLI not signed in
- **WHEN** the CLI binary exists but its authentication state cannot be confirmed
- **THEN** setup reports the harness as installed-but-unverified instead of claiming a working dispatch path
