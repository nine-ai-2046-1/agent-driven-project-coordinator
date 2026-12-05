import { join } from 'node:path';
import { atomicWriteJson, readJsonFile } from './process.js';
import { parseRegistry } from './validate.js';
import { MAX_CLOCK_SKEW_MS } from './dispatch.js';
import type { Registry, RegistryAgent } from './types.js';

/**
 * The end of a dispatch run is the only moment the watcher can *know* that a worker stopped, so it records
 * that fact itself. The agent still owns its own heartbeats; this write is a release of the claim the watcher
 * created (or the one the agent created for this run), never a replacement for agent self-reporting.
 */
export type RunOutcomeKind = 'completed' | 'timeout' | 'error';

export interface RunOutcome {
  kind: RunOutcomeKind;
  exitCode?: number;
}

export function registryPath(workspaceDir: string): string {
  return join(workspaceDir, 'agent-registry.json');
}

/**
 * Pure CAS overlay: only the record this run owns may be released, and only while it still looks like the
 * claim from that run. A newer claim (a later run in the same session) is left alone, so a late release can
 * never free a slot another dispatch is using.
 */
/** A record blocks this issue when it is the one dispatched (same session) or the one covering this issue. */
function ownsRun(agent: RegistryAgent, projectId: string, sessionId: string, issueId: string | undefined): boolean {
  if (agent.projectId !== projectId) return false;
  if (agent.sessionId === sessionId) return true;
  return issueId !== undefined && agent.issueIds.includes(issueId);
}

export function releaseClaimInRegistry(
  registry: Registry,
  projectId: string,
  sessionId: string,
  runStartedAtMs: number,
  outcome: RunOutcome,
  nowMs: number,
  issueId?: string
): Registry | null {
  // The registry is written by the agent side, so the session that holds the claim is often not the
  // session the watcher dispatched into (`adpc-session.json` vs the worker that appended a record). The
  // issue id is the stable anchor: releasing the record that covers this issue is still evidence-backed,
  // because this run is the one that just serviced it.
  const index = registry.agents.findIndex((agent) => agent.status === 'active' && ownsRun(agent, projectId, sessionId, issueId));
  if (index < 0) return null;
  const agent = registry.agents[index]!;
  if (agent.status !== 'active') return null;
  const claimAt = Date.parse(agent.updatedAt);
  if (Number.isNaN(claimAt)) return null;
  // The claim must belong to this run: written at or after the run started. A claim that predates this
  // run belongs to somebody else, and releasing it would be a guess.
  if (claimAt < runStartedAtMs - MAX_CLOCK_SKEW_MS) return null;
  const next: RegistryAgent = {
    ...agent,
    status: 'idle',
    updatedAt: new Date(nowMs).toISOString(),
    lastRun: { reason: outcome.kind, ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }), at: new Date(nowMs).toISOString() }
  };
  const agents = registry.agents.map((entry, i) => (i === index ? next : entry));
  return { ...registry, agents };
}

export async function releaseClaim(
  workspaceDir: string,
  projectId: string,
  sessionId: string,
  runStartedAtMs: number,
  outcome: RunOutcome,
  issueId?: string
): Promise<'released' | 'skipped'> {
  const path = registryPath(workspaceDir);
  let registry: Registry;
  try {
    registry = parseRegistry(await readJsonFile(path));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    console.error(`linear-watcher: RELEASE_SKIPPED session=${sessionId} reason=registry-unreadable code=${code ?? 'unknown'}`);
    return 'skipped';
  }
  const next = releaseClaimInRegistry(registry, projectId, sessionId, runStartedAtMs, outcome, Date.now(), issueId);
  if (!next) {
    console.error(`linear-watcher: RELEASE_SKIPPED session=${sessionId} issue=${issueId ?? 'n/a'} reason=claim-changed kind=${outcome.kind}`);
    return 'skipped';
  }
  await atomicWriteJson(path, next);
  console.error(`linear-watcher: REGISTRY_RELEASED session=${sessionId} issue=${issueId ?? 'n/a'} kind=${outcome.kind} exit=${outcome.exitCode ?? 'n/a'}`);
  return 'released';
}
