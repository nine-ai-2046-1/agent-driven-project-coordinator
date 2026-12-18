import { join } from 'node:path';
import { atomicWriteJsonIf, describeIdentity, FileRacedError, readJsonSnapshot, type ReadSnapshot } from './process.js';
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

/** Why a release that *did* find its claim still must not be written back. */
export interface WriteBackRefusal {
  reason: 'v2-registry' | 'records-dropped';
  /** The numbers behind the refusal, printed with it so the operator does not have to re-read the file. */
  detail: string;
}

/**
 * One bounded, quoted rendering of a value that came from a file anyone can write.
 *
 * Printed raw, a `schemaVersion` of `"2\nlinear-watcher: REGISTRY_RELEASED session=…"` would forge a log line, and
 * a megabyte of it would flood the log. The registry is operator-writable by design, so this is a hostile value
 * until proven otherwise: `JSON.stringify` escapes the newline and the quotes, and the length is capped.
 */
function label(value: unknown): string {
  const raw = typeof value === 'string' ? value : (JSON.stringify(value) ?? typeof value);
  return JSON.stringify(raw.length > 40 ? `${raw.slice(0, 40)}…` : raw);
}

/**
 * The write-back is a v1 document — `{version, workspace, agents:[the v1 fields]}` — so anything the v1 reader
 * did not understand is deleted by writing it. That was harmless while `parseRegistry` threw on a file it only
 * partly understood (the release was skipped and the file survived). Since PR #46 it *drops* a record with no
 * `sessionId` instead, so the same write now silently deletes that record (and its `pending` intent), strips the
 * top-level `schemaVersion: 2` marker and every v2-only field, and leaves a file `registry-store.ts` refuses to
 * read. The most realistic way in is a workspace moved from the Doubao harness back to OpenCode, releasing while
 * a Doubao run is in flight.
 *
 * Refusing is the fix, not merging: `lastRun` alone is a different shape in the two schemas (`{reason, at}` here,
 * `RegistryRun` there), so a surgical rewrite would corrupt the v2 audit field just as quietly. The v1 serializer
 * is not the authority for a v2 file — this reader says so itself in `validate.ts` — so it declines to touch it
 * and the claim is settled by the v2 owner or the busy TTL instead.
 */
export function writeBackRefusal(raw: unknown, parsed: Registry): WriteBackRefusal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  // The marker is the v2 store's own claim of authorship; absent means "a v1 file", whatever its records look like.
  if (Object.prototype.hasOwnProperty.call(root, 'schemaVersion')) {
    return { reason: 'v2-registry', detail: `schemaVersion=${label(root['schemaVersion'])}` };
  }
  const rawAgents = Array.isArray(root['agents']) ? root['agents'].length : 0;
  if (rawAgents > parsed.agents.length) {
    return { reason: 'records-dropped', detail: `raw=${rawAgents} parsed=${parsed.agents.length}` };
  }
  return null;
}

export interface ReleaseOptions {
  /**
   * Injectable for tests, the way `loop.ts` injects `sleep`: runs after the decision and before the write-back, so
   * a test can put a second writer inside the read → write window on purpose. Nothing in production sets it — there
   * the window is narrowed by `atomicWriteJsonIf`, not by a hook, and a hook is exactly the thing that must not be
   * trusted to be absent.
   */
  beforeWrite?: () => Promise<void>;
}

export async function releaseClaim(
  workspaceDir: string,
  projectId: string,
  sessionId: string,
  runStartedAtMs: number,
  outcome: RunOutcome,
  issueId?: string,
  options: ReleaseOptions = {}
): Promise<'released' | 'skipped'> {
  const path = registryPath(workspaceDir);
  let registry: Registry;
  let raw: unknown;
  let snapshot: ReadSnapshot;
  try {
    const read = await readJsonSnapshot(path);
    raw = read.raw;
    snapshot = read.snapshot;
    registry = parseRegistry(raw);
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
  // Checked after the claim was found, so a release that has nothing to do keeps reporting `claim-changed`
  // rather than blaming the file for a claim that was never its own.
  const refusal = writeBackRefusal(raw, registry);
  if (refusal) {
    console.error(`linear-watcher: RELEASE_SKIPPED session=${sessionId} issue=${issueId ?? 'n/a'} reason=${refusal.reason} kind=${outcome.kind} ${refusal.detail}`);
    return 'skipped';
  }
  if (options.beforeWrite) await options.beforeWrite();
  try {
    // The registry has two writers (this release, and the harness adapter behind `registry-store.ts`), and this
    // one only owns one record's fields: it must not write at all unless the file is still the version it read.
    // Refusing costs the same as the v2 refusal — the claim waits for the adapter or the busy TTL — while writing
    // would silently delete whatever the other writer recorded in the meantime.
    await atomicWriteJsonIf(path, next, snapshot);
  } catch (error) {
    if (!(error instanceof FileRacedError)) throw error;
    // Both identities are printed: "raced" alone leaves the operator re-reading the file to find out which write
    // won, and the loser is the one thing this line exists to record.
    console.error(
      `linear-watcher: RELEASE_SKIPPED session=${sessionId} issue=${issueId ?? 'n/a'} reason=registry-raced kind=${outcome.kind} read=[${describeIdentity(error.expected)}] now=[${describeIdentity(error.actual)}]`
    );
    return 'skipped';
  }
  console.error(`linear-watcher: REGISTRY_RELEASED session=${sessionId} issue=${issueId ?? 'n/a'} kind=${outcome.kind} exit=${outcome.exitCode ?? 'n/a'}`);
  return 'released';
}
