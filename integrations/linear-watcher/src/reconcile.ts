import type { Registry, LinearIssue } from './types.js';
import type { MonitorBoundary } from './monitor.js';
import { runLinear } from './linear.js';
import { parseIssues, parseJson } from './validate.js';
import { DEFAULT_BUSY_TTL_MS, projectBusy, staleActiveAgents } from './dispatch.js';

export type MonitorStatus = 'Agent-idle' | 'Agent-working';
export interface ReconcileResult { attempted: boolean; changed: boolean; issueId: string | null; status: MonitorStatus | null; warning: string | null }

/** A `working` claim older than this is reported as suspicious; the monitor never turns it into `idle` by guessing. */
export const DEFAULT_STALE_WARN_MS = 10 * 60_000;

export async function reconcileMonitor(
  cwd: string,
  boundary: MonitorBoundary,
  registry: Registry,
  projectId: string,
  dispatched: number,
  dryRun: boolean,
  busyTtlMs: number = DEFAULT_BUSY_TTL_MS,
  staleWarnMs: number = DEFAULT_STALE_WARN_MS
): Promise<ReconcileResult> {
  let issues: LinearIssue[];
  try {
    // `--assignee me`, not the viewer's UUID: the CLI resolves a UUID through a separate `user(id:)` entity
    // lookup and reports *any* failure of that lookup as `NOT_FOUND — User '<uuid>' not found.` (linear-cli
    // 0.1.0 `core/resolvers.js:101-108`, `core/errors.js:123-124`), with no retry for a 404. A one-second edge
    // blip therefore read as "the viewer does not exist" in the tick summary, while `me` does no second lookup
    // and reuses the authenticated viewer the rest of the tick already trusts.
    const raw = await runLinear(cwd, ['issue', 'list', '--assignee', 'me', '--project', boundary.projectId, '--limit', '250', '--sort', 'created', '--json'], 'linear monitor issue list');
    issues = parseIssues(parseJson(raw, 'linear monitor issue list')).filter((issue) => issue.projectId === boundary.projectId || issue.projectId === boundary.providerProjectId);
  } catch (error) { return warning(redact(error)); }
  if (issues.length !== 1) return warning(`expected exactly one monitor issue for current viewer, found ${issues.length}`);
  const issue = issues[0]!;
  // The card reports the registry: `active` is the agent's self-report, so a run that already released its
  // claim reads as idle. `dispatched > 0` deliberately no longer forces `Agent-working`.
  const nowMs = Date.now();
  const status: MonitorStatus = projectBusy(registry, projectId, nowMs, busyTtlMs) ? 'Agent-working' : 'Agent-idle';
  // Watchdog half: a claim that stays `working` past the warn threshold is either genuinely long or wedged.
  // The monitor only reports that suspicion; freeing the slot stays an explicit, evidence-backed operation.
  const suspects = staleActiveAgents(registry, projectId, nowMs, Math.min(staleWarnMs, busyTtlMs));
  const staleWarning = suspects.length === 0
    ? null
    : suspects.map((agent) => {
        const workingForMs = nowMs - Date.parse(agent.updatedAt);
        return `stale working claim: agent=${agent.sessionId} issues=${agent.issueIds.join(',')} workingFor=${Number.isFinite(workingForMs) ? Math.round(workingForMs / 60_000) : 'unknown'}m`;
      }).join('; ');
  if (staleWarning) console.error(`linear-watcher: STALE_WORKING_ALERT ${staleWarning}`);
  if (issue.status === status) return { attempted: true, changed: false, issueId: issue.identifier, status, warning: staleWarning };
  if (dryRun) return { attempted: true, changed: true, issueId: issue.identifier, status, warning: staleWarning };
  try {
    await runLinear(cwd, ['issue', 'status', issue.identifier, status, '--json'], 'linear monitor status update');
    return { attempted: true, changed: true, issueId: issue.identifier, status, warning: staleWarning };
  } catch (error) { return warning(redact(error), issue.identifier, status); }
}
function warning(message: string, issueId: string | null = null, status: MonitorStatus | null = null): ReconcileResult { return { attempted: true, changed: false, issueId, status, warning: message }; }
function redact(error: unknown): string { const text = error instanceof Error ? error.message : 'unknown monitor error'; return text.replace(/(token|secret|password|authorization)=[^\s]+/gi, '$1=<redacted>').slice(0, 500); }
