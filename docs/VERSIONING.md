# Versioning (adpc)

`packages/adpc/package.json` → `version` is the **single source of truth**. The installer packages that value into `payload.json`, so whatever `adpc version` prints on a machine is exactly the version that was shipped from `main`.

## Rule

**Every pull request that changes shipped code bumps the patch number.**

- `0.1.0` → `0.1.1` → `0.1.2` … no gaps, no reuse.
- Merge to `main` **is** the release. No git tags, no release branches, no changelog gate. There are no official consumers, so the only requirement is that numbers are monotonic and traceable.
- Docs-only or CI-only PRs may skip the bump by adding the `skip-version-bump` label. Anything under `packages/`, `integrations/`, or `install.sh` counts as shipped code.

The `version-guard` workflow fails any PR whose version is not strictly greater than the base branch, and enforces plain `X.Y.Z`.

## How

```sh
node packages/adpc/scripts/bump-version.mjs          # patch: 0.1.0 -> 0.1.1
node packages/adpc/scripts/bump-version.mjs minor    # 0.1.1 -> 0.2.0
node packages/adpc/scripts/bump-version.mjs 0.3.7    # explicit, must be greater
```

It updates `package.json` and `package-lock.json` together. Commit the bump in the same PR as the change.

## Checking what an instance runs

```sh
adpc version          # 0.1.1
adpc version --json   # {"version":"0.1.1","identity":"<commit sha>","payloadRoot":"..."}
adpc doctor --json    # version + identity + payloadRoot + shellPath in one payload
```

- `version` = the packaged `package.json` version (what the PR shipped).
- `identity` = the commit the payload was built from, so a version can be tied back to a commit.
- Payloads live side by side: `~/.local/share/adpc/versions/0.1.1-<identity12>/`, so `ls` on that directory is a history of what was installed.
- Watcher manifests record the same version, so `adpc watcher status --json` tells you which version is supervising a project.

## Not covered

`integrations/linear-watcher/package.json` has its own version and is copied into the payload as-is. It is not part of the `adpc` number.
