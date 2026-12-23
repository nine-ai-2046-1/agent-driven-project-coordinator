import { realpath } from 'node:fs/promises';
import { fsGuard, runWithTimeout } from './process.js';
import type { LinearComment, LinearIssue, Registry, RegistryAgent, StatusPolicy, WatcherState } from './types.js';

/** Raised when the resolved session is absent: a stale record must not kill the poll. */
export class SessionMissingError extends Error {
  constructor(readonly sessionId: string, message: string) { super(message); this.name = 'SessionMissingError'; }
}

export interface Dispatch { issueId?: string; projectId: string; message: string; kind: 'new-issue' | 'control' }

/** One job took 9m27s on a real machine; 30m leaves head-room without blocking the queue forever. */
export const DEFAULT_BUSY_TTL_MS = 30 * 60_000;
/**
 * 60 minutes, not 15. Real Doubao work includes provisioning and long builds: a card that legitimately needs
 * 40 minutes used to be killed mid-flight (and then needed a settle plus a re-dispatch), which costs far more
 * than waiting. The watcher is serial, so the cost of this default is latency for the cards behind — that is
 * why three layers exist on top of it: `--dispatch-timeout`, `watcher-runtime.json` (re-read every tick, no
 * restart), and a per-card `timeout:<duration>` label.
 */
export const DEFAULT_DISPATCH_TIMEOUT_MS = 60 * 60_000;

export function compareIssues(a: LinearIssue, b: LinearIssue): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || numericIdentifier(a.identifier) - numericIdentifier(b.identifier) || a.identifier.localeCompare(b.identifier);
}
function numericIdentifier(id: string): number { return Number(id.split('-').at(-1)) || 0; }

export function matchingAgents(registry: Registry, projectId: string): RegistryAgent[] {
  return registry.agents.filter((agent) => agent.projectId === projectId);
}

/**
 * An `active` record only blocks dispatch while it is fresh. Nothing in code ever clears `active`
 * — only the agent's own writes do — so an unbounded flag silently starves the project queue.
 * An unparseable timestamp is treated as stale: a blocking signal must fail open.
 */
export const MAX_CLOCK_SKEW_MS = 60_000;

export function isFreshActive(agent: RegistryAgent, nowMs: number, ttlMs: number): boolean {
  if (agent.status !== 'active') return false;
  const updatedAt = Date.parse(agent.updatedAt);
  if (Number.isNaN(updatedAt)) return false;
  const age = nowMs - updatedAt;
  // A claim dated in the future is a corrupt clock, not a longer lease: `age` stays negative however much
  // wall time passes, so accepting it would restore the very starvation this change removes. Allow only the
  // skew a genuinely concurrent heartbeat can produce.
  if (age < -MAX_CLOCK_SKEW_MS) return false;
  return age <= ttlMs;
}

export function staleActiveAgents(registry: Registry, projectId: string, nowMs: number, ttlMs: number): RegistryAgent[] {
  return matchingAgents(registry, projectId).filter((agent) => agent.status === 'active' && !isFreshActive(agent, nowMs, ttlMs));
}

/** Discovery calls live on the dispatch path too: a hung `session list` must not stall the poll. */
async function bounded(command: string, args: string[], cwd: string, label: string, timeoutMs: number): Promise<string> {
  const result = await runWithTimeout(command, args, cwd, timeoutMs);
  if (result.timedOut) throw new Error(`DISPATCH_TIMEOUT: ${label} exceeded ${timeoutMs}ms; child was terminated`);
  if (result.code !== 0) throw new Error(`${label} failed (${result.code}): ${result.stderr.trim() || 'no diagnostic'}`);
  return result.stdout;
}

export function projectBusy(registry: Registry, projectId: string, nowMs: number = Date.now(), ttlMs: number = DEFAULT_BUSY_TTL_MS): boolean {
  return matchingAgents(registry, projectId).some((agent) => isFreshActive(agent, nowMs, ttlMs));
}
export function mainSession(registry: Registry, projectId: string): string {
  const active = matchingAgents(registry, projectId).filter((agent) => agent.status === 'active');
  if (active.length !== 1) throw new Error(`expected one active main session for ${projectId}, found ${active.length}`);
  return active[0]!.sessionId;
}

/**
 * Which side of the hand-off the viewer sits on, for one card.
 *
 * `assignee` is read from the card's own `assigneeId` when the CLI reports it, and otherwise from "this card
 * came out of the `--assignee me` listing" — the listing is the same fact, just measured one level up.
 */
export interface CardSides {
  assignee: boolean;
  creator: boolean;
}

/**
 * The role gate for a gated feedback status. Each gate names the one side that has to *hear* the answer:
 * `assignee` → the viewer holds the card; `creator` → the viewer filed it. The test is one-sided on purpose.
 *
 * It used to be exclusive (`assignee && !creator`), on the theory that a viewer on both sides of a
 * self-filed-and-self-assigned card is "the writer talking to itself". The writer half is already handled one
 * layer down: `commentDispatch` drops a comment whose author is the viewer, so a note to self never reaches
 * here, and everything that does is someone else's instruction. Excluding the both-sides case therefore
 * silenced real instructions — an outside reviewer commenting on a card the viewer filed and took was exactly
 * the shape of the NIN-563/575 bug this gate was added for, only narrower. Inclusive also keeps the two
 * directions from double-dispatching: the authored loop skips anything in the assigned listing.
 */
export function feedbackRoleAllows(role: 'assignee' | 'creator' | undefined, sides: CardSides): boolean {
  if (role === 'assignee') return sides.assignee;
  if (role === 'creator') return sides.creator;
  return true;
}

export function commentDispatch(issueId: string, viewerId: string, comment: LinearComment | undefined, processedId: string | undefined, dispatchers?: readonly string[]): Dispatch | undefined {
  if (!comment || comment.author.id === viewerId || comment.id === processedId) return undefined;
  // A comment nobody owns is not an instruction. A comment written through the API can come back with no
  // author, and dispatching on those made the agent answer itself.
  if (comment.author.id === '') return undefined;
  // The worker posts as its own Linear user, so on a card that accepts feedback every worker reply used to look
  // like a fresh instruction and wake another worker — a ping-pong that only stops at the rate limit. When the
  // workspace names its dispatchers, only those users can start work.
  if (dispatchers !== undefined && dispatchers.length > 0 && !dispatchers.includes(comment.author.id)) return undefined;
  const body = comment.body.trim();
  const command = body === '[CHECK-PROGRESS]' ? 'CHECK-PROGRESS' : body === '[CHECK-AGENTS]' ? 'AGENT-LIST' : 'FEEDBACK';
  return { issueId, projectId: '', message: `${command} ${issueId}`, kind: 'control' };
}

/**
 * Entering a revision status is a human instruction ("this was rejected, do it again"), so it dispatches
 * once on entry even when the rejection carries no comment. `previous === status` on the next tick is what
 * keeps it from repeating: lastSeenStatus is persisted, so the transition is observed exactly once
 * (NIN-413 / G1: a rejected card used to be invisible forever).
 */
export function revisionDispatch(issue: LinearIssue, previousStatus: string | undefined, policy: StatusPolicy): Dispatch | undefined {
  if (!policy.revision.includes(issue.status)) return undefined;
  if (previousStatus === issue.status) return undefined;
  return { issueId: issue.identifier, projectId: '', message: `REVISION ${issue.identifier}`, kind: 'control' };
}

/**
 * Builds the queue from the live Backlog snapshot every tick.
 *
 * Two rules are load-bearing and both were missing before (NIN-413 / G3):
 *  - a queued identifier that is no longer in the queue status is *pruned*, so closing or un-assigning a
 *    card actually cancels it instead of dispatching it on a later tick;
 *  - `backlogDispatched` is cleared as soon as the card is seen outside the queue status, so a rejected
 *    card put back in Backlog is dispatched again — while a card that merely stayed in Backlog is not
 *    re-run on every tick.
 */
export function queueNewIssues(state: WatcherState, projectId: string, issues: LinearIssue[], policy: StatusPolicy): void {
  const live = new Set<string>();
  for (const issue of issues) {
    if (!policy.queue.includes(issue.status)) { delete state.backlogDispatched[issue.identifier]; continue; }
    live.add(issue.identifier);
  }
  const queued = new Set((state.pendingNewIssues[projectId] ?? []).filter((id) => live.has(id)));
  for (const issue of [...issues].sort(compareIssues)) {
    if (!policy.queue.includes(issue.status)) continue;
    if (state.backlogDispatched[issue.identifier]) continue;
    queued.add(issue.identifier);
  }
  state.pendingNewIssues[projectId] = [...queued].sort((a, b) => numericIdentifier(a) - numericIdentifier(b));
}

/**
 * The all-projects queue (3.4–3.6): every project is its own bucket, and one tick dispatches at most one
 * card. The buckets are visited in a rotation that starts where the last dispatch left off, so a busy or a
 * permanently queued project cannot starve the ones after it (3.7) — the old "stop at the first problem"
 * shape would have done exactly that the moment a second project was in scope.
 */
export function nextScopedDispatch(registry: Registry, state: WatcherState, projects: string[], nowMs: number = Date.now(), ttlMs: number = DEFAULT_BUSY_TTL_MS): Dispatch | undefined {
  const sorted = [...new Set(projects)].sort();
  const start = state.scopeCursor === undefined ? 0 : Math.max(0, sorted.indexOf(state.scopeCursor) + 1);
  const ordered = [...sorted.slice(start), ...sorted.slice(0, start)];
  for (const projectId of ordered) {
    const queue = state.pendingNewIssues[projectId] ?? [];
    if (queue.length === 0) continue;
    if (projectBusy(registry, projectId, nowMs, ttlMs)) {
      state.observedBusyCounts[projectId] = (state.observedBusyCounts[projectId] ?? 0) + 1;
      continue;
    }
    state.observedBusyCounts[projectId] = 0;
    state.scopeCursor = projectId;
    return { projectId, message: `NEW-ISSUE ${projectId}`, kind: 'new-issue', issueId: queue[0]! };
  }
  return undefined;
}

/**
 * Queue every issue in scope against **its own** project (3.5). The keys stay real project ids, so a scope
 * switch neither replays the Backlog nor loses `backlogDispatched`/`lastSeenStatus`.
 */
export function queueScopedIssues(state: WatcherState, issues: LinearIssue[], policy: StatusPolicy): void {
  const byProject = new Map<string, LinearIssue[]>();
  for (const issue of issues) {
    const bucket = byProject.get(issue.projectId);
    if (bucket) bucket.push(issue);
    else byProject.set(issue.projectId, [issue]);
  }
  for (const [projectId, list] of byProject) queueNewIssues(state, projectId, list, policy);
  // A project that left the scope keeps no queue: its ids would otherwise be dispatched the moment it came back.
  for (const projectId of Object.keys(state.pendingNewIssues)) if (!byProject.has(projectId)) state.pendingNewIssues[projectId] = [];
}

export function nextNewIssueDispatch(registry: Registry, state: WatcherState, projectId: string, nowMs: number = Date.now(), ttlMs: number = DEFAULT_BUSY_TTL_MS): Dispatch | undefined {
  if (projectBusy(registry, projectId, nowMs, ttlMs)) {
    state.observedBusyCounts[projectId] = (state.observedBusyCounts[projectId] ?? 0) + 1;
    return undefined;
  }
  state.observedBusyCounts[projectId] = 0;
  const queue = state.pendingNewIssues[projectId] ?? [];
  if (queue.length === 0) return undefined;
  return { projectId, message: `NEW-ISSUE ${projectId}`, kind: 'new-issue', issueId: queue[0]! };
}

export async function dispatchOpenCode(sessionId: string, dispatch: Dispatch, workspaceDir: string, dryRun: boolean, timeoutMs: number = DEFAULT_DISPATCH_TIMEOUT_MS): Promise<number> {
  if (dryRun) return 0;
  const rawSessions = await bounded('opencode', ['session', 'list', '--format', 'json'], workspaceDir, 'opencode session discovery', timeoutMs);
  let entries: unknown;
  try { entries = JSON.parse(rawSessions); } catch { throw new Error('opencode session list returned invalid JSON'); }
  const canonical = await fsGuard(realpath(workspaceDir), 'realpath workspace');
  let exists = false;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      if (rec['id'] !== sessionId) continue;
      if (rec['directory'] === undefined) { exists = true; break; }
      if (typeof rec['directory'] === 'string') {
        const entryDir = await fsGuard(realpath(rec['directory']), 'realpath session directory').catch(() => rec['directory'] as string);
        if (entryDir === canonical) { exists = true; break; }
      }
    }
  }
  if (!exists) {
    try {
      const exported = await bounded('opencode', ['session', 'export', sessionId], workspaceDir, 'opencode session export', timeoutMs);
      const data = JSON.parse(exported) as { info?: { id?: unknown; directory?: unknown } };
      if (data?.info?.id === sessionId) {
        if (typeof data.info.directory !== 'string') {
          exists = true;
        } else {
          const entryDir = await fsGuard(realpath(data.info.directory), 'realpath session directory').catch(() => data.info!.directory as string);
          if (entryDir === canonical) exists = true;
        }
      }
    } catch (error) {
      // A timeout is "we could not find out", not "the session is gone": swallowing it would let the caller
      // fall through to a stale candidate and dispatch into a session nobody is watching.
      if (error instanceof Error && error.message.startsWith('DISPATCH_TIMEOUT:')) throw error;
      /* export failed for any other reason -> treat as not existing */
    }
  }
  if (!exists) throw new SessionMissingError(sessionId, `OpenCode session ${sessionId} does not exist in ${canonical}; refusing to auto-create`);
  const result = await runWithTimeout('opencode', ['run', '--session', sessionId, dispatch.message], workspaceDir, timeoutMs);
  if (result.timedOut) throw new Error(`DISPATCH_TIMEOUT: opencode dispatch exceeded ${timeoutMs}ms; child was terminated`);
  if (result.code !== 0) throw new Error(`opencode dispatch failed (${result.code}): ${result.stderr.trim() || 'no diagnostic'}`);
  return result.code;
}
