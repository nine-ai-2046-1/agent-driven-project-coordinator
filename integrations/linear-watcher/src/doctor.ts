import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { listDoubaoSessions, type SessionListing } from './doubao-dispatch.js';
import { DEFAULT_LOCK_TIMINGS, defaultProcessProbe, staleReason, type LockTimings, type LockToken, type ProcessProbe } from './locks.js';
import { readRegistry } from './registry-store.js';

/**
 * `adpc doctor` is read-only in P1 (§9.2): it reports and exits non-zero, it never repairs. Every check
 * below is a statement about a file or a listing, so it can say *what* it saw; nothing here can change it.
 */
export const TESTED_FLOOR = '2.39.1';

export type Severity = 'error' | 'warning';

export interface DoctorFinding {
  code: string;
  severity: Severity;
  subject: string;
  detail: string;
}

export interface ScopeRecord {
  kind: 'all' | 'project';
  projectId?: string;
  explicit?: boolean;
}

export interface DoctorInputs {
  workspaceDir: string;
  host: string;
  /** Injected so the check can be unit-tested; absent means "fetch it from the CLI". */
  listing?: SessionListing;
  binary?: string;
  timeoutMs?: number;
  floorVersion?: string;
  /** What the watcher recorded, and what its argv says now. A widening without `--all-projects` is a finding. */
  recordedScope?: ScopeRecord;
  argvScope?: ScopeRecord;
  now?: () => number;
  timings?: LockTimings;
  probe?: ProcessProbe;
}

export interface DoctorReport {
  ok: boolean;
  findings: DoctorFinding[];
  /** The recipe printed when a record belongs to another machine (§7.2). */
  migrationRecipe?: string;
}

const MIGRATION_RECIPE = [
  'The record was written on another machine, so this one refuses to dispatch it.',
  '1. On the old machine: finish or stop the watcher there, so no run is in flight.',
  '2. Copy agent-registry.json and the .bak beside it to this machine, unchanged.',
  '3. Edit the record\'s `host` to this machine\'s hostname only after step 1 is true;',
  '   the session id itself stays valid — the conversation lives on the server, not on disk.',
  '4. Do not "adopt" a record while both machines may still run: that is a duplicate session.'
].join('\n');

function parseVersion(value: string): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function below(actual: string, floor: string): boolean {
  const a = parseVersion(actual);
  const b = parseVersion(floor);
  // An unparseable version is not "assume new enough": the floor exists because older builds were tested to
  // fail, so a version this code cannot read is reported rather than trusted.
  if (a === null) return true;
  if (b === null) return false;
  for (let index = 0; index < 3; index++) {
    if (a[index]! !== b[index]!) return a[index]! < b[index]!;
  }
  return false;
}

async function readLockToken(path: string): Promise<{ token: LockToken; mtimeMs: number } | null> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockToken>;
    // Validate the same four fields the lock module needs: a token missing `pid` or `host` would make the
    // staleness check throw halfway through the report instead of producing a finding.
    if (typeof parsed?.lockId !== 'string' || typeof parsed.pid !== 'number' || typeof parsed.host !== 'string' || typeof parsed.acquiredAt !== 'string') return null;
    const info = await stat(path);
    return { token: parsed as LockToken, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

/** Both the workspace root and a `locks/` subdirectory: the path has moved between versions. */
async function lockFiles(workspaceDir: string): Promise<string[]> {
  const files: string[] = [];
  for (const dir of [workspaceDir, join(workspaceDir, 'locks')]) {
    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const entry of entries) {
      if (entry.endsWith('.lock') || entry.endsWith('.lock.reclaim')) files.push(join(dir, entry));
    }
  }
  return files;
}

/** The scope the registry believes: every record with a session speaks for its own project. */
function deriveRecordedScope(agents: { projectId: string; sessionId: string | null }[]): ScopeRecord | undefined {
  const projects = [...new Set(agents.filter((agent) => agent.sessionId !== null).map((agent) => agent.projectId))];
  if (projects.length === 0) return undefined;
  return { kind: 'project', projectId: projects.join(',') };
}

export async function runDoctor(inputs: DoctorInputs): Promise<DoctorReport> {
  const now = inputs.now ?? Date.now;
  const timings = inputs.timings ?? DEFAULT_LOCK_TIMINGS;
  const probe = inputs.probe ?? defaultProcessProbe;
  const floor = inputs.floorVersion ?? TESTED_FLOOR;
  const findings: DoctorFinding[] = [];
  let migrationRecipe: string | undefined;

  const read = await readRegistry(join(inputs.workspaceDir, 'agent-registry.json'));
  if (!read.ok) {
    findings.push({ code: `REGISTRY_${read.reason.toUpperCase().replace(/-/g, '_')}`, severity: 'error', subject: 'agent-registry.json', detail: read.detail });
  }
  const agents = read.ok ? read.registry.agents : [];

  // One id, one record: two records claiming a conversation means two cards share a transcript.
  const bySession = new Map<string, string[]>();
  for (const agent of agents) {
    if (agent.sessionId === null) continue;
    bySession.set(agent.sessionId, [...(bySession.get(agent.sessionId) ?? []), agent.issueIds.join('+') || '(no issue)']);
  }
  for (const [sessionId, owners] of bySession) {
    if (owners.length > 1) findings.push({ code: 'DUPLICATE_SESSION', severity: 'error', subject: sessionId, detail: `claimed by ${owners.join(', ')}` });
  }

  const listing = inputs.listing ?? await listDoubaoSessions(inputs.binary ?? 'doubao', inputs.workspaceDir, inputs.timeoutMs ?? 20_000).catch((error: unknown) => ({ complete: false as const, reason: (error as Error).message }));
  if (!listing.complete) {
    findings.push({ code: 'LISTING_UNREADABLE', severity: 'warning', subject: '--list --all', detail: `session existence was not checked: ${listing.reason}` });
  } else {
    const known = new Set(listing.sessions.map((session) => session.sessionId));
    for (const agent of agents) {
      if (agent.sessionId !== null && !known.has(agent.sessionId)) {
        findings.push({ code: 'SESSION_ABSENT', severity: 'error', subject: agent.sessionId, detail: `${agent.issueIds.join(', ')} refers to an id the listing does not have` });
      }
    }
  }

  for (const agent of agents) {
    if (agent.state === 'unverified') {
      const evidence = [
        agent.defects?.length ? `missing ${agent.defects.join(', ')}` : null,
        agent.lastRun ? `last verdict ${agent.lastRun.verdict}` : 'no verdict recorded',
        agent.pending ? `pending ${agent.pending.phase} from ${agent.pending.startedAt}` : null
      ].filter((part) => part !== null);
      findings.push({ code: 'UNVERIFIED', severity: 'warning', subject: agent.issueIds.join(', ') || '(no issue)', detail: evidence.join('; ') });
    }
    if (agent.pending !== null) {
      const since = Date.parse(agent.pending.startedAt);
      if (Number.isNaN(since) || now() - since > (timings.dispatchTimeoutMs)) {
        findings.push({ code: 'PENDING_OVERDUE', severity: 'error', subject: agent.issueIds.join(', ') || '(no issue)', detail: `${agent.pending.phase} since ${agent.pending.startedAt}, past the dispatch timeout` });
      }
    }
    if (agent.cliVersion !== '' && below(agent.cliVersion, floor)) {
      findings.push({ code: 'VERSION_BELOW_FLOOR', severity: 'error', subject: agent.issueIds.join(', ') || '(no issue)', detail: `${agent.cliVersion} is below the tested floor ${floor}` });
    }
    if (agent.host !== '' && agent.host !== inputs.host) {
      findings.push({ code: 'HOST_MISMATCH', severity: 'error', subject: agent.issueIds.join(', ') || '(no issue)', detail: `written on ${agent.host}, this machine is ${inputs.host}` });
      migrationRecipe = MIGRATION_RECIPE;
    }
  }

  for (const file of await lockFiles(inputs.workspaceDir)) {
    if (file.endsWith('.reclaim')) {
      findings.push({ code: 'RECLAIM_LEFT_BEHIND', severity: 'warning', subject: file, detail: 'a reclaimer died holding the mutex; reclaim clears it after 3 heartbeats' });
      continue;
    }
    const held = await readLockToken(file);
    if (held === null) {
      findings.push({ code: 'LOCK_UNREADABLE', severity: 'warning', subject: file, detail: 'the lock file is not an owner token' });
      continue;
    }
    const reason = staleReason(held.token, held.mtimeMs, now(), timings, probe, inputs.host);
    if (reason !== null) {
      findings.push({ code: 'LOCK_STALE', severity: 'warning', subject: file, detail: `${reason}, holder pid ${String(held.token.pid)}` });
    }
  }

  // Scope: a widening without `--all-projects` is the one mechanical protection against an unrelated card
  // being dispatched, so it has to be visible here and not only in the start path (§2.2).
  //
  // `recordedScope` is derived from the records when the caller did not pass it: the scope the *registry*
  // believes is what the next dispatch will act on, and that is the thing argv has to agree with.
  const recordedScope = inputs.recordedScope ?? deriveRecordedScope(agents);
  if (recordedScope && inputs.argvScope) {
    const recorded = recordedScope;
    const argv = inputs.argvScope;
    if (recorded.kind === 'project' && argv.kind === 'all' && argv.explicit !== true) {
      findings.push({ code: 'SCOPE_EXPANDED', severity: 'error', subject: 'scope', detail: 'the record says one project, argv says all and did not pass --all-projects' });
    } else if (recorded.kind === 'project' && argv.kind === 'project' && recorded.projectId !== argv.projectId) {
      findings.push({ code: 'SCOPE_MISMATCH', severity: 'error', subject: 'scope', detail: `recorded ${String(recorded.projectId)}, argv ${String(argv.projectId)}` });
    }
  }

  return {
    ok: findings.length === 0,
    findings: findings.sort((a, b) => a.code.localeCompare(b.code) || a.subject.localeCompare(b.subject)),
    ...(migrationRecipe === undefined ? {} : { migrationRecipe })
  };
}
