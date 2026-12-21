import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_BUSY_TTL_MS, DEFAULT_DISPATCH_TIMEOUT_MS, commentDispatch, feedbackRoleAllows, nextNewIssueDispatch, nextScopedDispatch, queueNewIssues, queueScopedIssues, revisionDispatch, staleActiveAgents, type CardSides, type Dispatch } from './dispatch.js';
import { dispatcherFor, type CardContext, type Harness } from './dispatcher.js';
import { getIssuesCreatedByViewer, getLatestComment, getScopedIssues, validateProjectAuth } from './linear.js';
import { acquireLock, atomicWriteJson, readJsonFile, withDeadline } from './process.js';
import { DEFAULT_STATUS_POLICY, type Options, type Registry, type WatcherState } from './types.js';
import { loadValidatedState, parseRegistry } from './validate.js';
import { filterMonitorIssues, loadMonitorBoundary } from './monitor.js';
import { reconcileMonitor, type ReconcileResult } from './reconcile.js';
import { checkVersionOnce } from './version-policy.js';
import { postProgressNote } from './watcher-notes.js';
import { readRuntimeConfig, resolveDispatchTimeoutMs, type RuntimeConfig } from './timeout-policy.js';

/** `version` is present only for the Doubao harness, so a caller can tell "refused" from "waiting on a floor". */
export interface PollResult { dispatches: number; queued: number; deferred: boolean; monitor?: ReconcileResult; version?: string }

/**
 * The last creator-listing failure, held in memory rather than in the state file: it is a liveness note about
 * this process, not a fact about the board, so a restart is allowed to report it again. Kept module-level so a
 * listing that stays broken does not write the same line every tick.
 */
let authoredListingProblem: string | undefined;

async function loadRegistry(workspaceDir: string): Promise<Registry> {
  const path = join(workspaceDir, 'agent-registry.json');
  // Reading a FIFO (or a directory) can block forever before the read's own error surfaces, and this
  // happens under the poll lock, so every poll-path read goes through the descriptor-checked reader.
  try {
    return parseRegistry(await readJsonFile(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { version: 1, workspace: workspaceDir, agents: [] };
    }
    throw error;
  }
}

function removeDispatched(state: WatcherState, projectId: string, issueId: string): void {
  state.pendingNewIssues[projectId] = (state.pendingNewIssues[projectId] ?? []).filter((id) => id !== issueId);
  if (!state.dispatchedNewIssues.includes(issueId)) state.dispatchedNewIssues.push(issueId);
  state.backlogDispatched[issueId] = true;
}

/**
 * Installing 0.1.4 over 0.1.3: `dispatchedNewIssues` already holds every card ever queued, but the new
 * `backlogDispatched` gate starts empty, which would re-dispatch the whole Backlog once. Seeding it from the
 * legacy audit trail on the first tick keeps the upgrade silent; afterwards the two fields diverge on purpose
 * (the map is cleared when a card leaves the queue, the array never is).
 */
/** How much is waiting, across whatever scope this tick read. */
function queuedCount(state: WatcherState): number {
  return Object.values(state.pendingNewIssues).reduce((sum, queue) => sum + queue.length, 0);
}

const DEFERRED_CAP = 3;

function seedLegacyDispatched(state: WatcherState): void {
  // `backlogSeeded` is the one-shot marker, not "the map happens to be empty": the map empties again
  // whenever the last queued card leaves Backlog, and re-seeding there would resurrect the old gate.
  if (state.backlogSeeded) return;
  for (const issueId of state.dispatchedNewIssues) state.backlogDispatched[issueId] = true;
  state.backlogSeeded = true;
}

export async function poll(options: Options): Promise<PollResult> {
  const auth = await validateProjectAuth(options.projectDir);
  // Path resolution is a syscall too: bound it so an unresponsive mount cannot freeze the tick.
  const workspaceDir = await withDeadline(realpath(options.workspaceDir), 30_000, 'realpath workspace');
  const projectDir = auth.dir;
  const viewer = auth.viewer;
  const registry = await loadRegistry(workspaceDir);
  const state = await loadValidatedState(options.statePath);
  // 3.1: no project id means the whole scope. The scope is resolved once, here, and everything below reads
  // it instead of `options.projectId`, so there is exactly one place that decides what this tick looks at.
  const scope: { kind: 'all' } | { kind: 'project'; projectId: string } = options.projectId === undefined ? { kind: 'all' } : { kind: 'project', projectId: options.projectId };
  const scopeKey = scope.kind === 'project' ? scope.projectId : 'all assigned issues';
  const listed = await getScopedIssues(projectDir, options.projectId);
  // A projectless card is skipped, not fatal. The queue is per project, so the card has nowhere to go, but one such
  // card used to throw out of the parser and abort the whole tick: every card in scope silently stopped being
  // dispatched and the only trace was `POLL_ERROR issues[0].projectId must be a non-empty string`. Name it once per
  // change instead, with the command that fixes it, and keep dispatching the rest.
  const projectless = listed.filter((issue) => issue.projectId === '');
  const projectlessIds = projectless.map((issue) => issue.identifier).sort();
  // Once per change, not once per poll: an unowned card that stays unowned is the normal state for as long as nobody
  // fixes it, and a line every tick is how a real error gets buried. The key is the set, so a new stray card is
  // announced, and a set that empties out clears the note — fix one and break it again and you hear about it twice.
  if (projectlessIds.length > 0) {
    const reported = state.projectlessReported ?? [];
    if (projectlessIds.length !== reported.length || projectlessIds.some((id, index) => id !== reported[index])) {
      console.error(`linear-watcher: ISSUE_NO_PROJECT ${projectlessIds.join(',')} — not dispatched: the watcher queues per project, so the card needs one (linear issue project set <id> <project>)`);
      state.projectlessReported = projectlessIds;
    }
  } else if (state.projectlessReported !== undefined) {
    delete state.projectlessReported;
  }
  const issues = listed.filter((issue) => issue.projectId !== '');
  const policy = options.statusPolicy ?? DEFAULT_STATUS_POLICY;
  const monitor = await loadMonitorBoundary(options.monitorConfigPath);
  const monitorIds = new Set(issues.filter((issue) => monitor && (issue.projectId === monitor.projectId || issue.projectId === monitor.providerProjectId)).map((issue) => issue.identifier));
  // A card that was queued while it had a project and lost it afterwards must not be dispatched out of the queue:
  // the entry was built from a listing that said something different, and the stale-pending path below would
  // otherwise re-dispatch it from the fallback record — exactly the card the filter just refused to queue.
  if (projectlessIds.length > 0) {
    const stray = new Set(projectlessIds);
    for (const [projectId, queue] of Object.entries(state.pendingNewIssues)) state.pendingNewIssues[projectId] = queue.filter((id) => !stray.has(id));
  }
  if (monitorIds.size > 0) {
    for (const [projectId, queue] of Object.entries(state.pendingNewIssues)) state.pendingNewIssues[projectId] = queue.filter((id) => !monitorIds.has(id));
    for (const issueId of monitorIds) { delete state.processedComments[issueId]; delete state.lastSeenStatus[issueId]; }
  }
  // `--dry-run` promises a rehearsal: it may read the state to decide, but it must not write it. Before this,
  // every tick end re-baselined `lastSeenStatus` and consumed `backlogSeeded` / `versionWarnings` on disk,
  // without taking the lock — so a rehearsal could silently swallow a status transition a live watcher was
  // meant to dispatch, and could race a live writer. Every persistence site goes through `persist()`.
  const persist = async (): Promise<void> => { if (!options.dryRun) await atomicWriteJson(options.statePath, state); };

  const visible = filterMonitorIssues(issues, monitor);
  // 3.9: the monitor project is excluded by the issue's own project, which covers both scopes; the old
  // equality check only fired when the watcher happened to be watching that exact project.
  if (scope.kind === 'project' && monitor?.projectId === scope.projectId) {
    state.pendingNewIssues[scope.projectId] = [];
    await persist();
    return { dispatches: 0, queued: 0, deferred: false };
  }
  let dispatches = 0;
  const nowMs = Date.now();
  const busyTtlMs = options.busyTtlMs ?? DEFAULT_BUSY_TTL_MS;
  // Re-read every tick, not once at start: raising the dispatch budget must not require a restart. A bad or
  // unreadable file is reported and ignored — a watcher that dies because its config was mid-edit is worse
  // than one that keeps yesterday's timeout for one more tick.
  const runtime: RuntimeConfig = await readRuntimeConfig(workspaceDir);
  // Once per change, not once per tick: a runtime file that stays broken for an hour must not write a line
  // every poll, and a fixed file must clear the complaint so the next breakage is announced again.
  if (runtime.problem) {
    if (state.runtimeConfigProblem !== runtime.problem) {
      console.error(`linear-watcher: TIMEOUT_CONFIG_IGNORED ${runtime.problem}`);
      state.runtimeConfigProblem = runtime.problem;
    }
  } else if (state.runtimeConfigProblem !== undefined) {
    delete state.runtimeConfigProblem;
  }

  for (const stale of staleActiveAgents(registry, scope.kind === 'project' ? scope.projectId : (visible[0]?.projectId ?? scopeKey), nowMs, busyTtlMs)) {
    console.error(`linear-watcher: REGISTRY_STALE agent=${stale.sessionId} issues=${stale.issueIds.join(',')} updatedAt=${stale.updatedAt} ttlMs=${busyTtlMs} — treated as not busy so the queue keeps moving`);
  }

  seedLegacyDispatched(state);
  if (scope.kind === 'project') queueNewIssues(state, scope.projectId, visible, policy);
  else queueScopedIssues(state, visible, policy);

  const harness: Harness = options.harness ?? 'opencode';
  const dispatcher = dispatcherFor(harness);
  // 2.14: below the tested floor nothing is dispatched; above it the operator is told once per new version
  // instead of once per tick, which is the difference between a notice and a log flood.
  const version = harness === 'doubao' ? await checkVersionOnce(state, options) : null;
  if (version?.below === true) {
    await persist();
    return { dispatches: 0, queued: queuedCount(state), deferred: true, ...(version.version === null ? {} : { version: version.version }) };
  }

  const runCard = async (issue: typeof visible[number], event: Dispatch, comment?: Awaited<ReturnType<typeof getLatestComment>>): Promise<boolean> => {
    // Per card, because the card that needs three hours is the one that says so (label `timeout:3h`), and the
    // cards behind it should not inherit that budget.
    const timeout = resolveDispatchTimeoutMs({
      ...(issue.labels === undefined ? {} : { labels: issue.labels }),
      runtime,
      ...(options.dispatchTimeoutMs === undefined ? {} : { optionMs: options.dispatchTimeoutMs }),
      defaultMs: DEFAULT_DISPATCH_TIMEOUT_MS
    });
    if (timeout.source === 'label' || timeout.source === 'runtime') {
      console.error(`linear-watcher: dispatch timeout ${String(timeout.ms)}ms for ${issue.identifier} (${timeout.source})`);
    }
    // Logged once per change, not once per tick: a card that keeps a bad label must not write a line every
    // poll (the same rule the CLI-version notice follows). The text of the complaint is the key, so a fixed
    // label is announced again only if it breaks again in a different way.
    if (timeout.ignored) {
      state.timeoutConfigIgnored = state.timeoutConfigIgnored ?? {};
      if (state.timeoutConfigIgnored[issue.identifier] !== timeout.ignored) {
        console.error(`linear-watcher: TIMEOUT_CONFIG_IGNORED ${issue.identifier} — ${timeout.ignored}`);
        state.timeoutConfigIgnored[issue.identifier] = timeout.ignored;
      }
    } else if (state.timeoutConfigIgnored?.[issue.identifier] !== undefined) {
      delete state.timeoutConfigIgnored[issue.identifier];
    }
    const context: CardContext = {
      workspaceDir,
      projectWorkspace: projectDir,
      // The card's own project, not the watcher's scope: a record is keyed by the project the issue is in.
      projectId: issue.projectId,
      identifier: issue.identifier,
      dispatch: event,
      issue,
      ...(comment === undefined ? {} : { comment }),
      cardStatus: issue.status,
      registry,
      nowMs,
      busyTtlMs,
      dryRun: options.dryRun,
      timeoutMs: timeout.ms,
      ...(version?.version == null ? {} : { cliVersion: version.version })
    };
    const outcome = await dispatcher.run(context);
    switch (outcome.kind) {
      case 'dispatched':
        if (outcome.note) {
          console.error(`linear-watcher: ${issue.identifier} ${outcome.note}`);
          // A note that names a code is a fact the card owns (e.g. the context was used by someone else); the
          // rest are diagnostics for whoever reads the log.
          if (harness === 'doubao') await postProgressNote(projectDir, issue.identifier, outcome.note, { dryRun: options.dryRun, memory: state });
        }
        return true;
      case 'dry-run':
        console.log(JSON.stringify({ ok: true, dryRun: true, issue: issue.identifier, command: outcome.command, decision: outcome.decision }));
        return true;
      case 'deferred':
        console.error(`linear-watcher: deferring ${issue.identifier} — ${outcome.reason}`);
        // 3.7: a card that defers forever is invisible without this. One note at the cap, then the counter
        // resets, so the next three ticks are silent again instead of one comment per tick.
        state.consecutiveDeferred = state.consecutiveDeferred ?? {};
        state.consecutiveDeferred[issue.identifier] = (state.consecutiveDeferred[issue.identifier] ?? 0) + 1;
        if (state.consecutiveDeferred[issue.identifier]! >= DEFERRED_CAP) {
          state.consecutiveDeferred[issue.identifier] = 0;
          if (harness === 'doubao') await postProgressNote(projectDir, issue.identifier, `DEFERRED_CAP: deferred ${String(DEFERRED_CAP)} ticks in a row — ${outcome.reason}`, { dryRun: options.dryRun, memory: state });
        }
        return false;
      case 'refused':
        console.error(`linear-watcher: refusing ${issue.identifier} — ${outcome.reason}`);
        // §2.3.1: the refusal can be a fact the card owes the operator, and only the caller can write it.
        if (harness === 'doubao') await postProgressNote(projectDir, issue.identifier, outcome.reason, { dryRun: options.dryRun, memory: state });
        else if (/no worker session/.test(outcome.reason)) throw new Error(outcome.reason);
        return false;
    }
  };

  // The viewer's own cards are a second, narrower read of the same scope, and only the hand-off statuses need
  // it. It is never queued: an authored card sitting in `Backlog` belongs to whoever it was assigned to.
  //
  // It also must never be able to take the tick down. This listing is a side channel for the creator side of
  // the hand-off, while the main loop (queue / feedback / revision) is the reason the watcher runs at all: a CLI
  // failure or the 20-page cap thrown here used to abort the whole tick from a point *before* every loop, so one
  // bad read stopped every assigned card. Degrade instead — report it, treat the creator side as empty for this
  // tick, and let the next tick try again. The gate is one-sided per role, so an empty authored set can only
  // miss creator-side wake-ups; it cannot mis-route the assignee side.
  let authored: Awaited<ReturnType<typeof getIssuesCreatedByViewer>> = [];
  try {
    authored = await getIssuesCreatedByViewer(projectDir, scope.kind === 'project' ? scope.projectId : undefined);
    authoredListingProblem = undefined;
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    if (authoredListingProblem !== problem) {
      console.error(`linear-watcher: AUTHORED_LISTING_UNAVAILABLE ${problem} — creator-side wake-ups skipped this tick (an empty authored set also mutes creator-gated cards in the assigned listing; they retry next tick)`);
      authoredListingProblem = problem;
    }
  }
  const authoredIds = new Set(authored.map((issue) => issue.identifier));
  const assignedIds = new Set(visible.map((issue) => issue.identifier));
  const sidesOf = (issue: typeof visible[number]): CardSides => ({
    assignee: issue.assigneeId === undefined ? assignedIds.has(issue.identifier) : issue.assigneeId === viewer.id,
    creator: authoredIds.has(issue.identifier)
  });

  /** The comment half of the loop, shared by "assigned to me" and "filed by me" cards. */
  const runFeedback = async (issue: typeof visible[number]): Promise<boolean> => {
    const comment = await getLatestComment(projectDir, issue.identifier);
    const event = commentDispatch(issue.identifier, viewer.id, comment, state.processedComments[issue.identifier]);
    if (!event) return false;
    if (!await runCard(issue, event, comment)) return false;
    if (comment && comment.author.id !== viewer.id) state.processedComments[issue.identifier] = comment.id;
    dispatches++;
    await persist();
    return true;
  };

  for (const issue of visible) {
    const previousStatus = state.lastSeenStatus[issue.identifier];
    const revision = revisionDispatch(issue, previousStatus, policy);
    // A comment is only an instruction on a status we accept feedback for; on a `Todo`, `Done` or
    // `Canceled` card a comment must stay inert, or every closed card becomes a work ticket.
    if (!revision && !policy.feedback.includes(issue.status)) continue;
    // The hand-off statuses are two-way conversations, so the status alone does not say whether this viewer
    // owes an answer — who wrote the card does (`feedbackRoles`). Ungated statuses keep the old behaviour.
    if (!revision && !feedbackRoleAllows(policy.feedbackRoles?.[issue.status], sidesOf(issue))) continue;
    const comment = await getLatestComment(projectDir, issue.identifier);
    let event = revision;
    if (event) {
      // The rejection usually carries the "why" as a comment. Consume it now so the same instruction is
      // not delivered a second time as FEEDBACK on the next tick.
      if (comment && comment.author.id !== viewer.id) state.processedComments[issue.identifier] = comment.id;
    } else {
      event = commentDispatch(issue.identifier, viewer.id, comment, state.processedComments[issue.identifier]);
    }
    if (!event) continue;
    if (await runCard(issue, event, comment)) {
      if (comment && comment.author.id !== viewer.id) state.processedComments[issue.identifier] = comment.id;
      // Record the observed status together with the dispatch it caused: a throw later in the tick must not
      // leave the transition unrecorded, or the same REVISION is delivered twice.
      state.lastSeenStatus[issue.identifier] = issue.status;
      dispatches++;
      if (state.consecutiveDeferred) delete state.consecutiveDeferred[issue.identifier];
      // Persist immediately: a later failure in this poll (comment fetch, monitor
      // reconcile) must not lose the record of a dispatch that already happened,
      // or the next tick will deliver the same issue twice.
      await persist();
    }
  }

  // The creator side of the hand-off. These cards are assigned to a person, so they never appear in the
  // `--assignee me` listing above; only the statuses whose gate names the creator are read here, and a card
  // that is also assigned to the viewer is skipped because the loop above already owns that direction.
  //
  // The same entry filters as the assigned path, for the same reasons: a projectless card has nowhere to be
  // queued or dispatched, and the monitor project is the reconciler's own bookkeeping, not work. Running this
  // loop unfiltered meant an authored card could be dispatched straight past both — and a projectless one
  // would be refused, leave its comment unprocessed, and be retried every tick forever.
  for (const issue of filterMonitorIssues(authored.filter((candidate) => candidate.projectId !== ''), monitor)) {
    if (assignedIds.has(issue.identifier)) continue;
    if (!policy.feedback.includes(issue.status)) continue;
    // Which statuses this loop reads is a scope decision (only the ones addressed to the creator); who owes the
    // answer is the same gate as the assigned loop, so that rule lives in exactly one place.
    if (policy.feedbackRoles?.[issue.status] !== 'creator') continue;
    if (!feedbackRoleAllows('creator', sidesOf(issue))) continue;
    await runFeedback(issue);
  }

  const event = scope.kind === 'project'
    ? nextNewIssueDispatch(registry, state, scope.projectId, nowMs, busyTtlMs)
    : nextScopedDispatch(registry, state, Object.keys(state.pendingNewIssues), nowMs, busyTtlMs);
  if (event?.issueId) {
    const issue = visible.find((candidate) => candidate.identifier === event.issueId) ?? { identifier: event.issueId, projectId: event.projectId } as typeof visible[number];
    // A queued card whose status could not be read this tick is *not* dispatched: the queue says it was in the
    // queue status when we last saw it, and this tick has no evidence either way. Dispatching blind could start
    // work on a card that was closed or moved in the meantime; it stays at the head of its project's queue and
    // is looked at again next tick.
    if (issue.statusUnknown) {
      console.error(`linear-watcher: ${event.issueId} stays queued — its status could not be read this tick (partial linear-cli response)`);
    } else {
      const comment = harness === 'doubao' ? await getLatestComment(projectDir, event.issueId) : undefined;
      if (await runCard(issue, event, comment)) {
        removeDispatched(state, event.projectId, event.issueId);
        dispatches++;
        await persist();
      } else {
        console.error(`linear-watcher: ${event.issueId} stays queued — the dispatcher refused or deferred it`);
      }
    }
  }

  const visibleIds = new Set(visible.map((issue) => issue.identifier));
  // `lastSeenStatus` is the memory that keeps a transition from being delivered twice, so an unreadable status
  // must not overwrite it with an empty string: the card stays "seen" (it keeps its entry) and its recorded
  // status simply goes un-refreshed until the read succeeds.
  for (const issue of visible) if (!issue.statusUnknown) state.lastSeenStatus[issue.identifier] = issue.status;
  for (const issueId of Object.keys(state.lastSeenStatus)) if (!visibleIds.has(issueId)) delete state.lastSeenStatus[issueId];
  await persist();
  const queued = queuedCount(state);
  const result: PollResult = { dispatches, queued, deferred: queued > 0 };
  if (options.everyMs) result.monitor = monitor
    ? await reconcileMonitor(projectDir, viewer, monitor, registry, scope.kind === 'project' ? scope.projectId : monitor.projectId, dispatches, options.dryRun, busyTtlMs)
    : { attempted: false, changed: false, issueId: null, status: null, warning: 'monitor not configured' };
  return result;
}

/** Re-exported so the existing tests keep one import for "which candidates, in which order". */
export { dispatchCandidates } from './dispatcher.js';

export async function pollWithLock(options: Options): Promise<PollResult> {
  // A dry run must not take the poll lock: taking it would fail against a live watcher (so a rehearsal could
  // not even run) and would create-then-delete a lock file when nothing was running. Reading and deciding
  // without the lock is the weaker but honest promise — it is exactly why the state write is skipped too.
  if (options.dryRun) return await poll(options);
  const release = await acquireLock(options.lockPath);
  try { return await poll(options); }
  finally { await release(); }
}
