import { chmod, copyFile, rename, stat, unlink } from 'node:fs/promises';
import { atomicWriteJson, readJsonFile } from './process.js';

/**
 * Schema v2 of `agent-registry.json` (design §2.1).
 *
 * The v1 file (`{version:1, workspace, agents:[{projectId, issueIds, sessionId, status, updatedAt}]}`)
 * stays readable by the OpenCode watcher, so a v2 write keeps `version: 1` and the v1 fields intact and
 * adds `schemaVersion: 2` plus the per-record fields the Doubao adapter needs. A reader that *requires*
 * v2 (this module) refuses a file without the marker instead of guessing: the registry is the only truth
 * for session identity, so an unmarked file is a migration, not a hit.
 */
export const REGISTRY_SCHEMA_VERSION = 2;

export type SessionState = 'active' | 'unverified' | 'orphaned' | 'retired';
export type RegistryStatusV2 = 'active' | 'idle' | 'deactivated';
/** First statement of intent, then the confirmed existence of an id — never a single fuzzy "running". */
export type PendingPhase = 'intent' | 'spawned';

export interface RegistryRun {
  dispatchId: string;
  attempt: number;
  briefHash: string;
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  isError: boolean | null;
  subtype: string | null;
  denials: number;
  /** Verdict name from the matrix in §3.2. A free string so a new row does not need a schema change. */
  verdict: string;
  contextTrust: 'clean' | 'suspect' | 'external-activity' | 'unknown';
  errorCode: string | null;
}

/**
 * One delivered brief, kept as history rather than only as `lastRun`.
 *
 * `lastRun` alone made the duplicate guard blind to A→B→A: the card runs brief A, then B, then A again, and
 * only B is visible, so A is dispatched a second time. Six entries is enough to cover that shape and small
 * enough that the registry stays hand-readable.
 */
export interface RegistryBriefRun {
  briefHash: string;
  verdict: string;
  at: string;
  cardStatus: string | null;
}

/** How many briefs a record remembers. Bounded so a long-lived card cannot grow the registry without limit. */
export const MAX_RECENT_RUNS = 12;

export interface RegistryPending {
  phase: PendingPhase;
  kind: 'spawn' | 'resume';
  dispatchId: string;
  attempt: number;
  briefHash: string;
  startedAt: string;
  host: string;
  pid: number | null;
  sessionId: string | null;
}

export interface RegistryRecordV2 {
  projectId: string;
  projectRef: string;
  issueIds: string[];
  sessionId: string | null;
  /** Kept for 90 days so a retired conversation stays auditable (§2.1 rule 7). */
  previousSessionId: string | null;
  /** When `previousSessionId` was retained; the retention clock runs from here, not from `updatedAt`. */
  previousSessionAt?: string | null;
  title: string;
  state: SessionState;
  status: RegistryStatusV2;
  harness: 'doubao';
  cliVersion: string;
  host: string;
  workspace: string;
  createdAt: string;
  updatedAt: string;
  lastRun: RegistryRun | null;
  /** `updated_at` of the session as re-read *after* the run, never `lastRun.endedAt` (§2.1 rule 3). */
  contextBaselineAt: string | null;
  pending: RegistryPending | null;
  /**
   * How many runs in a row were preempted. The gate is the reason this is stored rather than derived: a
   * preempted run keeps its `pending`, so `lastRun.attempt` alone cannot say whether the *last two* runs both
   * lost the session to another writer.
   */
  consecutivePreempted?: number;
  /** The card status at the last settled run: a duplicate brief is only a duplicate on an unchanged card. */
  lastCardStatus?: string | null;
  /** Briefs this card already delivered, oldest first. The duplicate guard reads this, not just `lastRun`. */
  recentRuns?: RegistryBriefRun[];
  /** How many entries of a written `recentRuns` could not be read; the guard is that much blinder. */
  recentRunsDropped?: number;
  /** Required fields this record failed to carry; a non-empty list makes the record `unverified`. */
  defects?: string[];
}

export interface RegistryV2 {
  version: 1;
  schemaVersion: typeof REGISTRY_SCHEMA_VERSION;
  workspace: string;
  agents: RegistryRecordV2[];
}

export type RegistryReadResult =
  | { ok: true; registry: RegistryV2; existed: boolean }
  | { ok: false; reason: 'invalid-json' | 'not-a-record' | 'schema-version' | 'agents-not-a-list'; detail: string };

const REQUIRED: (keyof RegistryRecordV2)[] = ['projectId', 'workspace', 'state', 'createdAt', 'host'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Rule 6: a record missing a required field is `unverified` with the missing names attached, not a hit. */
function normaliseRecord(raw: Record<string, unknown>): RegistryRecordV2 {
  const defects = REQUIRED.filter((key) => typeof raw[key] !== 'string' || raw[key] === '');
  if (!raw['lastRun'] || typeof (raw['lastRun'] as Record<string, unknown>)?.['dispatchId'] !== 'string') defects.push('lastRun');
  if (!Array.isArray(raw['issueIds']) || raw['issueIds'].length === 0) defects.push('issueIds');
  const state = raw['state'];
  // An unknown harness is a record this adapter may not resume: another harness's id is another CLI's id.
  if (typeof raw['harness'] === 'string' && raw['harness'] !== 'doubao') defects.push('harness');
  return {
    projectId: String(raw['projectId'] ?? ''),
    projectRef: String(raw['projectRef'] ?? ''),
    issueIds: Array.isArray(raw['issueIds']) ? raw['issueIds'].map(String) : [],
    sessionId: typeof raw['sessionId'] === 'string' ? raw['sessionId'] : null,
    previousSessionId: typeof raw['previousSessionId'] === 'string' ? raw['previousSessionId'] : null,
    previousSessionAt: typeof raw['previousSessionAt'] === 'string' ? raw['previousSessionAt'] : null,
    title: String(raw['title'] ?? ''),
    // A defective record is never `active`: it may not authorise a resume on its own.
    state: defects.length > 0 ? 'unverified' : (state as SessionState),
    status: (typeof raw['status'] === 'string' ? raw['status'] : 'idle') as RegistryStatusV2,
    harness: 'doubao',
    cliVersion: String(raw['cliVersion'] ?? ''),
    host: String(raw['host'] ?? ''),
    workspace: String(raw['workspace'] ?? ''),
    createdAt: String(raw['createdAt'] ?? ''),
    updatedAt: String(raw['updatedAt'] ?? ''),
    lastRun: (raw['lastRun'] as RegistryRun | null) ?? null,
    contextBaselineAt: typeof raw['contextBaselineAt'] === 'string' ? raw['contextBaselineAt'] : null,
    pending: (raw['pending'] as RegistryPending | null) ?? null,
    // A hand-edited negative streak would make the gate (`>= 2`) unreachable and let a card preempt forever,
    // so the value is clamped on read rather than trusted: the file is operator-writable by design.
    ...(typeof raw['lastCardStatus'] === 'string' ? { lastCardStatus: raw['lastCardStatus'] } : {}),
    ...(Number.isSafeInteger(raw['consecutivePreempted'])
      ? { consecutivePreempted: Math.max(0, raw['consecutivePreempted'] as number) }
      : {}),
    ...(defects.length > 0 ? { defects } : {}),
    // The history is the duplicate guard's only source. A record written before the history existed seeds it
    // from `lastRun` **once** — and the key is written from then on, so an explicitly emptied history (a human
    // running `clear-duplicate --all`) is not re-seeded on the next read.
    ...recentRunsFrom(raw),
  };
}

/**
 * The history half of a record, including how much of it was unreadable.
 *
 * Dropping a junk entry silently was the one gap left in the duplicate guard: a registry someone had edited by
 * hand lost briefs from the history and the only symptom was "the same brief was dispatched again". The count
 * is carried on the record (`recentRunsDropped`) so a reader can say it out loud; it is deliberately **not** a
 * `defect`, because a damaged history must not turn a healthy session into `unverified` — the guard loses a
 * proof, the card does not lose its conversation.
 */
function recentRunsFrom(raw: Record<string, unknown>): { recentRuns?: RegistryBriefRun[]; recentRunsDropped?: number } {
  if (Array.isArray(raw['recentRuns'])) {
    const parsed = parseRecentRuns(raw['recentRuns']);
    return { recentRuns: parsed.runs, ...(parsed.dropped > 0 ? { recentRunsDropped: parsed.dropped } : {}) };
  }
  // A field that exists and is not an array is damage, not absence: silently falling through to `lastRun`
  // would report a healthy record whose history has already been thrown away.
  const damaged = raw['recentRuns'] !== undefined;
  const lastRun = raw['lastRun'] as Record<string, unknown> | null;
  if (typeof lastRun?.['briefHash'] === 'string') {
    return {
      recentRuns: [{
        briefHash: String(lastRun['briefHash']),
        verdict: typeof lastRun['verdict'] === 'string' ? String(lastRun['verdict']) : 'unknown',
        at: typeof lastRun['endedAt'] === 'string' ? String(lastRun['endedAt']) : '',
        cardStatus: typeof raw['lastCardStatus'] === 'string' ? raw['lastCardStatus'] : null
      }],
      ...(damaged ? { recentRunsDropped: 1 } : {})
    };
  }
  return damaged ? { recentRuns: [], recentRunsDropped: 1 } : {};
}

/** Lenient on read: a malformed entry is dropped, not turned into a defective record — history is not identity. */
function parseRecentRuns(value: unknown[]): { runs: RegistryBriefRun[]; dropped: number } {
  const out: RegistryBriefRun[] = [];
  let dropped = 0;
  for (const entry of value) {
    if (!isRecord(entry)) { dropped++; continue; }
    if (typeof entry['briefHash'] !== 'string' || entry['briefHash'] === '') { dropped++; continue; }
    out.push({
      briefHash: entry['briefHash'],
      verdict: typeof entry['verdict'] === 'string' ? entry['verdict'] : 'unknown',
      at: typeof entry['at'] === 'string' ? entry['at'] : '',
      cardStatus: typeof entry['cardStatus'] === 'string' ? entry['cardStatus'] : null
    });
  }
  return { runs: out.slice(-MAX_RECENT_RUNS), dropped };
}

/**
 * Read the registry and fail closed. Every refusal is a written reason rather than an exception, because
 * the caller must be able to say *why* it refuses to dispatch instead of dying inside a poll tick.
 */
export async function readRegistry(path: string): Promise<RegistryReadResult> {
  let raw: unknown;
  try {
    raw = await readJsonFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, existed: false, registry: { version: 1, schemaVersion: REGISTRY_SCHEMA_VERSION, workspace: '', agents: [] } };
    }
    // A truncated file is the crash-mid-write case in §2.1 rule 1: refuse, do not repair.
    const message = (error as Error).message;
    if (/invalid JSON|Unexpected|JSON/.test(message)) return { ok: false, reason: 'invalid-json', detail: message };
    throw error;
  }
  if (!isRecord(raw)) return { ok: false, reason: 'not-a-record', detail: 'the registry is not a JSON object' };
  // The v1 marker is written alongside v2 (the OpenCode watcher reads it), so it has to be checked too: a
  // file claiming `version: 3` was written by something newer that may have changed the record meaning.
  if (raw['version'] !== undefined && raw['version'] !== 1) {
    return { ok: false, reason: 'schema-version', detail: `version ${String(raw['version'])} is not 1` };
  }
  const marker = raw['schemaVersion'];
  if (marker !== REGISTRY_SCHEMA_VERSION) {
    return { ok: false, reason: 'schema-version', detail: `schemaVersion ${String(marker)} is not ${REGISTRY_SCHEMA_VERSION}` };
  }
  const agents = raw['agents'];
  if (!Array.isArray(agents)) return { ok: false, reason: 'agents-not-a-list', detail: 'agents is not an array' };
  return {
    ok: true,
    existed: true,
    registry: {
      version: 1,
      schemaVersion: REGISTRY_SCHEMA_VERSION,
      workspace: String(raw['workspace'] ?? ''),
      agents: agents.map((entry) => (isRecord(entry) ? normaliseRecord(entry) : normaliseRecord({})))
    }
  };
}

/**
 * Write the registry atomically: a `.bak` of the live file first (so a bad write is recoverable by hand),
 * then `.tmp` + fsync + rename via `atomicWriteJson`, then `0600`. The backup is best-effort for the case
 * where the file does not exist yet — a first write has nothing to back up.
 *
 * The backup is itself written through a temporary and renamed, and it carries the same `0600` as the live
 * file: a `.bak` that is half-copied, or world-readable, is a resume target with the wrong permissions.
 */
export async function writeRegistry(path: string, registry: RegistryV2): Promise<void> {
  const existing = await stat(path).catch(() => null);
  if (existing?.isFile()) {
    const backup = `${path}.bak`;
    const temporary = `${backup}.tmp.${String(process.pid)}`;
    try {
      await copyFile(path, temporary);
      await chmod(temporary, 0o600);
      await rename(temporary, backup);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      // A backup that cannot be taken does not authorise skipping the write, but it must be visible.
      throw new Error(`REGISTRY_BACKUP_FAILED: ${(error as Error).message}`);
    }
  }
  await atomicWriteJson(path, registry);
  await chmod(path, 0o600);
}

/** Pure: set the two-phase intent marker on one record. */
export function withPending(record: RegistryRecordV2, pending: RegistryPending): RegistryRecordV2 {
  return { ...record, pending, updatedAt: pending.startedAt };
}

/** Pure: only a verdict clears the marker (§2.1 rule 2). */
export function clearPending(record: RegistryRecordV2, updatedAt: string): RegistryRecordV2 {
  const { pending: _dropped, ...rest } = record;
  return { ...rest, pending: null, updatedAt };
}

/**
 * A `pending` past the dispatch timeout is the crash window (§2.3.1). It is *overdue*, never "retryable":
 * the decision of what to do with it belongs to the caller, and for a spawn whose id is unknown the answer
 * is "do not retry blindly".
 */
/**
 * How long the attempt has been running, or `Infinity` when that cannot be established.
 *
 * A `startedAt` in the future is not "a run that just began": the clock moved, the record was written by
 * another machine, or someone edited it. Reading the negative age literally made a card defer forever, because
 * every tick saw a run younger than the 60 s grace.
 *
 * But answering `Infinity` for *any* future stamp was too blunt the other way: two hosts with a few seconds of
 * skew turned every fresh run into "overdue", so a card was refused as a crash window the moment it started.
 * Inside `PENDING_CLOCK_SKEW_TOLERANCE_MS` the skew is treated as "just started" (age 0); beyond it the age is
 * unknown, and unknown resolves to the conservative end — old — so the card goes through the overdue/unverified
 * exits instead of wedging.
 */
export const PENDING_CLOCK_SKEW_TOLERANCE_MS = 5 * 60_000;

export function pendingAgeMs(pending: RegistryPending, nowMs: number): number {
  const started = Date.parse(pending.startedAt);
  if (Number.isNaN(started)) return Number.POSITIVE_INFINITY;
  const age = nowMs - started;
  if (age < 0) return -age <= PENDING_CLOCK_SKEW_TOLERANCE_MS ? 0 : Number.POSITIVE_INFINITY;
  return age;
}

export function pendingOverdue(record: RegistryRecordV2, nowMs: number, dispatchTimeoutMs: number): boolean {
  if (!record.pending) return false;
  return pendingAgeMs(record.pending, nowMs) > dispatchTimeoutMs;
}

/** Pure: append one delivered brief to the bounded history the duplicate guard reads. */
export function rememberRun(record: RegistryRecordV2, run: RegistryBriefRun): RegistryRecordV2 {
  const history = [...(record.recentRuns ?? []), run].slice(-MAX_RECENT_RUNS);
  return { ...record, recentRuns: history };
}

/**
 * §2.1 rule 4, revised on the owner's first live run: **one conversation per card**, not per project.
 *
 * The original rule fell back to "any record of the same project" — one long-lived worker chat that every new
 * card resumed. On a real deployment that showed up as the second card being worked *inside the first card's
 * conversation*: the two briefs share one transcript (so the worker can act on the card it just read about
 * rather than the one it was sent), the chat cannot be read per card, the context only ever grows until it is
 * compacted, and a closed card cannot be house-kept without dragging its neighbours along.
 *
 * Only an exact `issueIds` hit is a hit now. Comments, review verdicts and revisions on a card still land in
 * the conversation that did the work, because that record carries the identifier; anything else spawns a fresh
 * conversation, and the registry ends up with one record per card.
 *
 * `projectId`/`kind` stay in the signature: every caller already has them, and the fact that neither one is
 * allowed to select a conversation is the whole point of the rule.
 */
export function recordForIdentifier(registry: RegistryV2, _projectId: string, identifier: string, _kind: 'new-issue' | 'control' = 'new-issue'): RegistryRecordV2 | null {
  return registry.agents.find((agent) => agent.issueIds.includes(identifier)) ?? null;
}
