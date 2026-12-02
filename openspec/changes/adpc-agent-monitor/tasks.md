# Tasks

## 1. NIN-331 — Planning Contract

- [x] 1.1 Define monitor config, hard exclusion, exact-one status-ticket reconciliation, fail-safe observability, and one-identity deployment boundaries; verify proposal, four specs, and design cover every locked requirement.
- [x] 1.2 Refine oldest-first implementation as NIN-332 config/exclusion, NIN-333 reconciliation, then NIN-334 verification/docs; verify no runtime monitor work is included in the planning commit.
- [x] 1.3 Complete adversarial design review for config/path/auth/session/PID/task confusion, token leakage, live change, zero/multiple tickets, and write failures; verify residual risks and explicit out-of-scope topology are recorded.

## 2. NIN-332 — Monitor Config and Total Exclusion

- [x] 2.1 Add strict global config schema at `${XDG_CONFIG_HOME:-$HOME/.config}/adpc/config.json`, atomic private read/write, ownership/symlink checks, and fixed UTC+8 display metadata; verify malformed, wrong-owner, and symlink fixtures fail safely.
- [x] 2.2 Extend `adpc setup --agent-monitor <number|project-id>` to resolve short `24` or canonical project input through exact-folder Linear auth, validate access, and persist canonical project number/ID/provider ID only after success; verify invalid input preserves prior config.
- [x] 2.3 Add the live config loader and use it at the start of every recurrent watcher tick and every `pc-*` command; verify config add/change/remove takes effect on the next operation without restart and startup caching is absent.
- [x] 2.4 Implement one typed monitor-boundary/exclusion guard before backlog polling, queue/candidate selection, capacity, comments/feedback/checks, and coordinator route validation; verify P-NIN-24 never becomes work or active-capacity input.
- [x] 2.5 Reject direct monitor issue notifications with a sanitized global log and no spawn/session/registry mutation; verify hostile IDs and legacy bypass paths are blocked.
- [x] 2.6 Add NIN-332 tests and setup/developer docs for config, late enable/change/remove, exact-folder auth, and one-account/one-folder deployment; verify ordinary task behavior remains unchanged when no monitor is configured.

## 3. NIN-333 — Per-Tick Status Reconciliation

- [x] 3.1 Resolve the current Linear viewer from folder-local auth at the beginning of each recurrent tick; verify identity changes are observed on the next tick with no cached viewer.
- [x] 3.2 Query the configured monitor project for issues assigned to that viewer and require exactly one; verify no issue or multiple issues produces one warning and no status write.
- [x] 3.3 Derive `Agent-working` after real work claim/routing/active-capacity decisions and `Agent-idle` otherwise; verify monitor status is not considered in the capacity decision.
- [x] 3.4 Reconcile at most once at tick end and write only when current exact status differs; verify `Agent-idle`/`Agent-working` no-flap behavior and a single mutation maximum per tick.
- [x] 3.5 Restrict mutation to status only and never cache the status issue ID; verify reassignment/recreation, description/comments/assignee preservation, and ordinary task isolation.
- [x] 3.6 Add fail-safe warning behavior and user/setup docs for auth, read, duplicate, and update errors; verify ordinary poll continuation is safe and monitor tickets never enter worker queues.

## 4. NIN-334 — Security, E2E, and Documentation

- [x] 4.1 Add adversarial config/setup tests for short/canonical/provider-ID confusion, wrong-owner/symlink/corrupt/stale config, invalid/inaccessible project, atomic rollback, and no token leakage; verify prior valid config remains intact on setup failure.
- [x] 4.2 Add routing/exclusion tests across backlog, pending queue, NEW-ISSUE, capacity, feedback/check, AGENT-LIST, adapter, registry, direct commands, comments, and legacy paths; verify no monitor issue reaches a worker and no cross-project state changes.
- [x] 4.3 Add reconciliation tests for viewer changes, exact-one/zero/multiple assignment, reassignment, no-flap, single-write maximum, active/idle transitions, status-only mutation, write/read/auth errors, concurrent ticks, and bounded redaction; verify no permanent status ID cache.
- [x] 4.4 Add fresh-process E2E that changes monitor config while a watcher runs, proves next-tick adoption, and covers no configured monitor, add/remove/re-add, two unrelated working directories, direct monitor rejection, and P-NIN-24 status transitions; verify no same-account cross-folder locking is required.
- [x] 4.5 Add UTC+8 display tests including midnight/date rollover while asserting stored config/log state remains ISO UTC; verify host timezone changes do not affect output.
- [x] 4.6 Update root, user, developer, setup, and `docs/SECURITY.md`; verify documented commands/config paths/status/error behavior exactly match the implementation and explicitly exclude NIN-330+ monitor UI/scheduling scope beyond this sequence.
- [x] 4.7 Run strict builds, all ADPC/watcher/adversarial/E2E suites, npm audits, OpenSpec strict, shell/package checks, and changed-file review; verify OpenSpec tasks and Linear evidence are complete before parent acceptance.

## Workflow follow-up

- Stop after this NIN-331 planning commit; do not start sections 2–4 without separate implementation approval.
- Review the plan, then apply NIN-332 first. Do not start NIN-333 until NIN-332 exclusion/config evidence is verified, and do not start NIN-334 until NIN-333 reconciliation evidence is verified.
- Archive this change only after NIN-332–NIN-334 are verified and stakeholder review is satisfied; archive is not authorized by this planning request.
