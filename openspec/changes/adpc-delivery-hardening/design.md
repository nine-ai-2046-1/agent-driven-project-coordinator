# Design

## Context

The existing ADPC and watcher changes define the functional surfaces, but review of main at `57932aa` proved that unit and mock suites could remain green while the installed product failed. The affected evidence and root causes are recorded on NIN-335, NIN-336, NIN-337, P-NIN-25, NIN-364, and NIN-366.

## Goals / Non-Goals

**Goals:**
- Make the documented install path reproduce a complete installed artifact in a clean HOME.
- Define error codes before tests assert them.
- Separate unit fixtures from externally captured acceptance transcripts.
- Require replayable runtime evidence and independent review before completion.
- Preserve existing ADPC commands while correcting their delivery and verification behavior.

**Non-Goals:**
- Redesigning unrelated coordinator scheduling semantics.
- Claiming Copilot/Cursor lifecycle support without evidence.
- Adding a cross-machine session service or changing Linear workflows outside the documented bugs.
- Archiving prior OpenSpec changes in this delivery.

## Decisions

### 1. Numeric exit-code table precedes assertions

The implementation SHALL add one exported central table and documentation. The initial contract is:

- `0`: success/no-op
- `1`: generic operational or validation failure
- `2`: command usage
- `3`: unsupported capability
- `4`: authentication failure
- `5`: state/ownership/preflight failure
- `6`: integrity/supply-chain/package failure
- `7`: external process/lifecycle failure
- `8`: evidence/verification contract failure

Scripts may preserve their own shell failure code only when it is explicitly mapped into this table. The table is spec, implementation constant, docs, and tests together; no test invents a new code.

### 2. Installation resolves main to an immutable commit

The installer SHALL ask the GitHub repository for the current `main` commit, record the resulting 40-hex identity, and download that source archive. This preserves the one-line default install while satisfying immutable payload identity. A pinned `ADPC_REF` remains accepted. Alternatives such as allowing mutable `main` directly were rejected because evidence would not identify the exact payload.

### 3. Package staging is outside both source roots

`package.mjs` receives a destination outside `packages/adpc/dist` and `integrations/linear-watcher/dist`. It first validates destination ancestry, then builds ADPC and watcher, copies only complete runtimes, and validates required files before hashing. Alternatives such as filtering out the recursive directory or packaging source-only files were rejected because they obscure missing build output and require post-package repair.

### 4. Installed-artifact smoke is a release boundary

Verification SHALL create a fresh HOME, install from the package/source/release path, and then run `adpc version`, `adpc doctor --json`, setup check, and watcher preflight/start checks from installed paths. Lifecycle tests MAY separately replace child behavior only in their unit suite; acceptance scripts MUST not replace missing packaged files.

### 5. Real transcripts are the fixture source

Acceptance fixtures SHALL be recorded from supported external CLIs with tool version and exact scenario metadata. Unit tests may consume sanitized copies but cannot create new shape-only contracts. A transcript drift check compares current CLI smoke output shape with the recorded fixture; incompatibility is explicit migration work.

### 6. Evidence gate is separate from implementation tests

`verify-all` will run unit tests and installed/integration verification separately. A new lint/evidence script SHALL reject:

- acceptance scripts that only invoke mock/fake tools,
- expected-failure-as-success patterns for documented default paths,
- completion comments/evidence blocks missing files, command, exit, proof, risk, or next step,
- test assertions for undocumented numeric exit codes.

### 7. Runtime state is not source state

The repository stores an `agent-registry.example.json`, schema, and ignore rule. Local `agent-registry.json` remains runtime-only and SHALL never be packaged or considered a capacity source by fresh installs.

### 8. PRs and verification are separate roles

Implementation PRs move to ReadyForReview, never Done. A distinct verifier opens new P-NIN-25 issues and runs independent acceptance. A reviewer merge decision remains a merge gate, but independent fixes can continue on separate/stacked branches when dependencies permit.

## Risks / Trade-offs

- [GitHub ref resolution unavailable] → fail closed before install; allow an explicit 40-hex ref only as documented recovery.
- [External CLI transcript contains secrets] → sanitize, scan, and fail fixture creation on token-shaped values.
- [Test becomes too environment-sensitive] → distinguish fast unit from mandatory installed/integration jobs and report explicit NOT VERIFIED rather than green skip.
- [Exit-code migration breaks existing automation] → publish the table, preserve existing 0/1/2/3/4/5/6 values where possible, and add JSON `reason` fields.
- [Independent verification is slower] → keep PRs small and continue independent work while blocked on review.
- [No real Cursor harness] → report blocked-by-environment; static setup may pass, but lifecycle remains explicitly unverified.

## Migration Plan

1. Add the exit-code and evidence specs.
2. Repair installer and packaging without changing existing successful installed state semantics.
3. Remove tracked runtime registry state and add a template plus ignore rule.
4. Add real transcript fixtures and installed-artifact smoke checks.
5. Add evidence/anti-mock/anti-reverse-assertion gates.
6. Rerun new P-NIN-25 Verify issues for NIN-335, NIN-336, watcher, adapters, monitor, and the pstack gate.
7. Roll back an installer change by restoring the prior verified payload pointer; do not delete project-local state.
