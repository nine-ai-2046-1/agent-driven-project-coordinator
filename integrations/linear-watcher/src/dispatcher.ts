import { DEFAULT_BUSY_TTL_MS, DEFAULT_DISPATCH_TIMEOUT_MS, SessionMissingError, dispatchOpenCode, isFreshActive, type Dispatch } from './dispatch.js';
import { readRegularFile } from './process.js';
import { releaseClaim } from './release.js';
import { runDoubaoCard, type DoubaoRunRequest } from './doubao-run.js';
import { timingsForDispatch } from './locks.js';
import { buildBrief } from './brief.js';
import type { LinearComment, LinearIssue, Registry } from './types.js';
import { join } from 'node:path';

/**
 * §4.1's abstraction: `poll()` decides *what* to dispatch, a `Dispatcher` decides *how* to reach a worker.
 *
 * The two implementations differ in more than a binary name — OpenCode addresses a session by id and takes
 * one command token as its message, Doubao needs a self-contained brief and owns its own record — so the
 * interface deliberately carries the card, not just the message. What stays shared is the outcome
 * vocabulary, which is what the tick acts on.
 */
export type Harness = 'opencode' | 'doubao';

export interface CardContext {
  /** Watcher workspace: holds `locks/` and `agent-registry.json`. */
  workspaceDir: string;
  /** The repo the worker runs in (`-C`). */
  projectWorkspace: string;
  projectId: string;
  identifier: string;
  dispatch: Dispatch;
  issue?: LinearIssue;
  comment?: LinearComment;
  /** The whole thread, so the brief can name every job still open (NIN-844). */
  comments?: LinearComment[];
  cardStatus?: string;
  registry: Registry;
  nowMs: number;
  busyTtlMs: number;
  dryRun: boolean;
  timeoutMs: number;
  cliVersion?: string;
  /** Test seams: the doubao adapter passes these straight into `runDoubaoCard`. */
  runDoubao?: DoubaoRunRequest['run'];
  listing?: DoubaoRunRequest['listing'];
}

export type CardOutcome =
  | { kind: 'dispatched'; via: string; note?: string; unconfirmed?: boolean }
  | { kind: 'deferred'; reason: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'dry-run'; command: string[]; decision: string[] };

export interface Dispatcher {
  readonly harness: Harness;
  run(context: CardContext): Promise<CardOutcome>;
}

/**
 * Ordered dispatch targets. A *fresh* active record wins, then the configured coordinator session,
 * then any other non-deactivated record, and only then a stale active record.
 *
 * The ordering matters: a stale active record is no longer a capacity claim, so it must not outrank the
 * configured coordinator to the point where a deleted worker session makes every poll throw before any
 * work or monitor update happens (observed shape of NIN-389).
 */
export async function dispatchCandidates(
  registry: Registry,
  projectId: string,
  workspaceDir: string,
  issueId?: string,
  nowMs: number = Date.now(),
  busyTtlMs: number = DEFAULT_BUSY_TTL_MS
): Promise<string[]> {
  const agents = registry.agents.filter((agent) => agent.projectId === projectId);
  const freshActive = agents.filter((agent) => isFreshActive(agent, nowMs, busyTtlMs));
  // Idle records and expired `active` records are kept apart on purpose: an expired claim is *not* a live
  // target, so it must never be tried ahead of an agent that is merely idle and still exists.
  const idleAgents = agents.filter((agent) => agent.status !== 'deactivated' && agent.status !== 'active');
  const staleActive = agents.filter((agent) => agent.status === 'active' && !isFreshActive(agent, nowMs, busyTtlMs));
  const ordered: string[] = [];
  const push = (sessionId: string | undefined): void => { if (sessionId && !ordered.includes(sessionId)) ordered.push(sessionId); };
  if (issueId) {
    const owner = agents.find((agent) => agent.issueIds.includes(issueId) && agent.status !== 'deactivated');
    if (owner && isFreshActive(owner, nowMs, busyTtlMs)) push(owner.sessionId);
  }
  for (const agent of freshActive) push(agent.sessionId);
  push(await readCoordinatorSession(workspaceDir));
  for (const agent of idleAgents) push(agent.sessionId);
  for (const agent of staleActive) push(agent.sessionId);
  if (issueId) {
    const owner = agents.find((agent) => agent.issueIds.includes(issueId) && agent.status !== 'deactivated');
    if (owner && !isFreshActive(owner, nowMs, busyTtlMs)) push(owner.sessionId);
  }
  return ordered;
}

async function readCoordinatorSession(workspaceDir: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readRegularFile(join(workspaceDir, '.project-coordinator', 'adpc-session.json'))) as { sessionId?: unknown };
    return typeof raw.sessionId === 'string' && raw.sessionId.length > 0 ? raw.sessionId : undefined;
  } catch { return undefined; }
}

/**
 * Only the timeout of *this* dispatch counts as unconfirmed. Anchored, because an error message that merely
 * quotes the phrase further in (a captured log tail, a wrapped cause) must not suppress a retry.
 */
export function isOwnOpencodeTimeout(message: string): boolean {
  return /^DISPATCH_TIMEOUT: opencode dispatch exceeded /.test(message);
}

export const opencodeDispatcher: Dispatcher = {
  harness: 'opencode',
  async run(context: CardContext): Promise<CardOutcome> {
    const candidates = await dispatchCandidates(context.registry, context.projectId, context.workspaceDir, context.identifier, context.nowMs, context.busyTtlMs);
    if (candidates.length === 0) {
      // A control event (feedback / revision) with nobody to deliver it is a broken deployment and used to
      // throw; a queue event with nobody to deliver it is simply "wait", which the tick reports as deferred.
      if (context.dispatch.kind === 'control') return { kind: 'refused', reason: `no worker session is assigned to ${context.identifier}` };
      return { kind: 'deferred', reason: 'no live coordinator/worker session in agent-registry.json or .project-coordinator/adpc-session.json' };
    }
    for (const sessionId of candidates) {
      // The claim this run owns is released the moment the run ends, so the next tick can move immediately
      // instead of waiting out the whole busy TTL. The agent's own heartbeat still wins: the release is a CAS
      // that only touches a claim written at or after this run started.
      const runStartedAtMs = Date.now();
      try {
        const exitCode = await dispatchOpenCode(sessionId, context.dispatch, context.workspaceDir, context.dryRun, context.timeoutMs);
        if (!context.dryRun) await releaseClaim(context.workspaceDir, context.projectId, sessionId, runStartedAtMs, { kind: 'completed', exitCode }, context.identifier);
        return { kind: 'dispatched', via: sessionId };
      } catch (error) {
        if (error instanceof SessionMissingError) {
          console.error(`linear-watcher: SESSION_MISSING ${error.sessionId} — trying the next candidate`);
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        const timedOut = message.startsWith('DISPATCH_TIMEOUT:');
        if (!context.dryRun) await releaseClaim(context.workspaceDir, context.projectId, sessionId, runStartedAtMs, timedOut ? { kind: 'timeout', exitCode: 124 } : { kind: 'error' }, context.identifier);
        // A dispatch child that timed out has already been started, so it may well have delivered the work
        // before the deadline killed it. Retrying next tick would run the issue twice, which is the failure
        // mode that matters to an operator; every other failure still propagates.
        if (!timedOut || !isOwnOpencodeTimeout(message)) throw error;
        console.error(`linear-watcher: DISPATCH_UNCONFIRMED ${context.identifier} — ${message}; recorded as dispatched so the next tick does not run it twice`);
        return { kind: 'dispatched', via: sessionId, unconfirmed: true };
      }
    }
    return { kind: 'deferred', reason: 'SESSION_MISSING for every candidate session' };
  }
};

/**
 * The Doubao path owns its record, lock and CLI call in `runDoubaoCard()` (§2.1–§4), so this adapter's only
 * job is to turn a card into a brief and translate the outcome into the tick's shared vocabulary.
 */
export const doubaoDispatcher: Dispatcher = {
  harness: 'doubao',
  async run(context: CardContext): Promise<CardOutcome> {
    const message = buildBrief({
      dispatch: context.dispatch,
      ...(context.issue === undefined ? {} : { issue: context.issue }),
      ...(context.comment === undefined ? {} : { comment: context.comment }),
      ...(context.comments === undefined ? {} : { comments: context.comments })
    });
    const outcome = await runDoubaoCard({
      workspaceDir: context.workspaceDir,
      projectWorkspace: context.projectWorkspace,
      projectId: context.projectId,
      dispatch: { ...context.dispatch, message },
      identifier: context.identifier,
      ...(context.cliVersion === undefined ? {} : { cliVersion: context.cliVersion }),
      ...(context.cardStatus === undefined ? {} : { cardStatus: context.cardStatus }),
      dryRun: context.dryRun,
      timeoutMs: context.timeoutMs,
      // The lock has to be judged by the budget this card is actually allowed to use. Left at the default,
      // a legitimate 60-minute run was reclaimed by the `acquiredAt` backstop at minute 30 and two writers
      // shared the workspace. `timingsForDispatch` also shortens the heartbeat for short cards.
      lockOptions: { timings: timingsForDispatch(context.timeoutMs) },
      now: () => context.nowMs,
      ...(context.runDoubao === undefined ? {} : { run: context.runDoubao }),
      ...(context.listing === undefined ? {} : { listing: context.listing })
    });
    switch (outcome.outcome) {
      case 'dispatched':
        return { kind: 'dispatched', via: `${outcome.mode}:${outcome.sessionId ?? '(none)'}`, ...(outcome.note === undefined ? {} : { note: outcome.note }) };
      case 'deferred':
        return { kind: 'deferred', reason: outcome.reason };
      case 'refused':
        return { kind: 'refused', reason: outcome.reason };
      case 'dry-run':
        return { kind: 'dry-run', command: outcome.command, decision: outcome.decision };
    }
  }
};

export function dispatcherFor(harness: Harness): Dispatcher {
  if (harness === 'doubao') return doubaoDispatcher;
  if (harness === 'opencode') return opencodeDispatcher;
  // `copilot` / `cursor` are refused at the adapter layer; reaching here means the caller skipped the
  // capability check, which is a bug rather than a fallback.
  throw new Error(`HARNESS_UNSUPPORTED: ${String(harness)} has no dispatcher`);
}

export { DEFAULT_BUSY_TTL_MS, DEFAULT_DISPATCH_TIMEOUT_MS };
