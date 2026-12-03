# Tasks

## 1. Exit-code and delivery contract

- [x] 1.1 Add the numeric ADPC exit-code table to spec/docs and export a single implementation constant; verify no test asserts an undocumented code
- [x] 1.2 Add evidence schema/helpers for files, reason, command, exit, output, risk, cleanup, and next step; verify incomplete evidence is rejected

## 2. Installer and package repair

- [x] 2.1 Resolve default `main` to an immutable commit in `install.sh`; verify clean default source/curl install succeeds without `ADPC_*` overrides
- [x] 2.2 Move package staging outside source `dist`; verify recursive/self-child destinations fail before copy
- [x] 2.3 Build `integrations/linear-watcher` during packaging; verify required `dist/cli.js` is present and manifested
- [x] 2.4 Replace the reverse-success bootstrap assertion with a real default install test; verify the documented command reaches `adpc version` and `adpc doctor --json`
- [x] 2.5 Document installer/package behavior and add a falsification test for missing watcher runtime; verify packaging exits with the contracted integrity code and creates no active payload

## 3. Real external fixtures and monitor parsing

- [ ] 3.1 Add sanitized, versioned Linear project transcript fixtures captured from real CLI output; verify fixture metadata and secret scanning
- [ ] 3.2 Update monitor project parsing to the real transcript contract; verify `adpc setup --agent-monitor 24` succeeds and invalid/unverifiable responses fail closed
- [ ] 3.3 Add transcript-drift tests and document migration when real CLI shape changes; verify a fictional `identifier`-only fixture is rejected

## 4. Runtime-state and watcher preflight

- [ ] 4.1 Replace tracked runtime `agent-registry.json` with an example/schema and ignore the local runtime file; verify fresh clone does not inherit session/capacity state
- [ ] 4.2 Add watcher prerequisite checks for the Linear executable and installed runtime; verify start fails with the contracted preflight code and creates no running manifest
- [ ] 4.3 Replace post-package watcher fixture injection with installed-runtime startup; verify PID, heartbeat, CWD, and stop behavior from the real payload

## 5. Evidence and anti-false-green gate

- [ ] 5.1 Add a verification lint that rejects mock-only acceptance and reverse-success assertions; verify injected examples fail with file and line references
- [ ] 5.2 Add pstack/Evidence Block requirements to coordinator agent, pc skills, and commands; verify completion claims without proof are rejected
- [ ] 5.3 Add `adpc progress`/verification support or an equivalent documented gate; verify missing evidence fields exit with the contracted evidence code and valid evidence renders deterministically
- [ ] 5.4 Split `verify-all` into unit and installed/integration phases; verify installed smoke is mandatory and unavailable tools are NOT VERIFIED rather than green
- [ ] 5.5 Update user/developer/setup/security docs with commands, error codes, fixture policy, pstack proof, and known environment gaps

## 6. Independent verification and PR readiness

- [ ] 6.1 Run strict builds, unit suites, installed-artifact E2E, falsification tests, audits, and OpenSpec validation; attach raw output and cleanup proof
- [ ] 6.2 Open or update the implementation PR and create/relink fresh P-NIN-25 Verify issues; verify the implementer cannot accept its own delivery
- [ ] 6.3 Review changed files for credentials, runtime state, generated artifacts, and unrelated scope; verify worktree/PR is clean

## Workflow follow-up

- Archive this change only after independent review accepts the runtime delivery and the replacement Verify issues pass.
- Revisit NIN-317/NIN-312/NIN-330 parent states only from independently accepted child evidence.
