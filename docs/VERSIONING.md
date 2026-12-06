# Versioning (adpc)

`packages/adpc/package.json` → `version` is the **single source of truth**. The installer packages that value into `payload.json`, so whatever `adpc version` prints on a machine is exactly the version that was shipped from `main`.

## Rule

**Every pull request that changes shipped code ends up with a higher patch number.** You do not have to remember it — CI does it for you.

- `0.1.0` → `0.1.1` → `0.1.2` … monotonic, no reuse.
- Merge to `main` **is** the release. No git tags, no release branches, no changelog gate.

### What the `version` workflow does

On every PR to `main`:

1. Compare `packages/adpc/package.json` against the **base commit** (`version-guard.mjs` → exit 0 means already bumped).
2. If the PR already bumped it: nothing happens.
3. If not: the bot runs `bump-version.mjs patch`, commits `chore(release): bump adpc to X.Y.Z`, and pushes to the **PR branch**. The merge then carries the new number.
4. The same job re-runs the guard, so the check that gates the merge is the post-bump state.

Labels:

| Label | Effect |
|---|---|
| `skip-version-bump` | Job is skipped entirely (docs-only / CI-only changes) |
| `version:minor` | Bot bumps minor instead of patch |
| `version:major` | Bot bumps major |

Constraints baked into the job: pushes use `GITHUB_TOKEN`, so the bot's own commit does **not** retrigger workflows (no loops); pushes only happen for same-repo PRs — a fork PR fails the check with the manual command in the error. Prerequisite: the repository must allow Actions to write (`Settings → Actions → General → Workflow permissions`), which the workflow requests with `permissions: contents: write`.

## Doing it by hand (optional)

```sh
node packages/adpc/scripts/bump-version.mjs          # patch: 0.1.0 -> 0.1.1
node packages/adpc/scripts/bump-version.mjs minor    # 0.1.1 -> 0.2.0
node packages/adpc/scripts/bump-version.mjs 0.3.7    # explicit, must be greater
```

It updates `package.json` and `package-lock.json` together. Committing it yourself is fine — the bot then has nothing to do. Check any PR or branch with:

```sh
node packages/adpc/scripts/version-guard.mjs --base origin/main --json
```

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
