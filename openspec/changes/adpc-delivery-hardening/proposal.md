# Proposal

## Why

The merged ADPC delivery passed self-authored unit and mock suites while its documented install path, packaged watcher, and real Linear project parsing failed on a clean machine. The coordinator needs an explicit, evidence-first delivery contract so a worker cannot declare completion without installed-artifact and independently replayable proof.

## What Changes

- Add a documented ADPC exit-code contract before new assertions are written.
- Make default and source installation build a complete ADPC package, including the watcher runtime, outside the source `dist` tree.
- Require installed-artifact smoke coverage from README/default install through `adpc version`, `adpc doctor`, setup, and watcher startup.
- Add real external-CLI transcript fixtures and prevent mock-only acceptance from satisfying a delivery gate.
- Add falsification checks for missing watcher runtime and reverse-success assertions.
- Separate tracked registry templates from local runtime registry state.
- Define evidence requirements for agent/skill/command progress reports and independent verification.

## Capabilities

### New Capabilities
- `delivery-evidence`: Evidence records, runtime proof, independent verification, and anti-self-certification rules.
- `installed-artifact-verification`: Packaging and clean-environment verification of the installed ADPC artifact.

### Modified Capabilities
- `install-upgrade` (from `adpc-global-cli`): Default source installation, immutable reference resolution, staging, package completeness, and exit-code behavior are strengthened.
- `watcher-lifecycle` (from `adpc-global-cli`): Installed watcher build, prerequisite preflight, and true process-start evidence are required.
- `monitor-config` (from `adpc-agent-monitor`): Real Linear transcript fixture compatibility becomes an acceptance requirement.

## Impact

- Affects `install.sh`, `packages/adpc/scripts/package.mjs`, ADPC CLI/setup/watcher preflight, package tests, `verify-all.sh`, `agent-registry.json`, `.gitignore`, agent/skill/command instructions, README/setup/security documentation, and Linear completion workflow.
- Adds new OpenSpec deltas and tasks but does not change the user-approved functional ADPC command surface.
- No runtime code is authorized by this proposal alone; implementation starts only in a later explicit apply step.
