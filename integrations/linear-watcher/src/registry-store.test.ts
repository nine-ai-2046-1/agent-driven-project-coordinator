import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  REGISTRY_SCHEMA_VERSION,
  clearPending,
  PENDING_CLOCK_SKEW_TOLERANCE_MS,
  pendingAgeMs,
  pendingOverdue,
  readRegistry,
  recordForIdentifier,
  withPending,
  writeRegistry,
  type RegistryBriefRun,
  type RegistryRecordV2,
  type RegistryV2
} from './registry-store.js';

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'adpc-registry-'));
  await mkdir(root, { recursive: true });
  return root;
}

const record = (over: Partial<RegistryRecordV2> = {}): RegistryRecordV2 => ({
  projectId: 'P-NIN-22',
  projectRef: 'project-coordinator-ddf9e34f7582',
  issueIds: ['NIN-123'],
  sessionId: '38459709161696514',
  previousSessionId: null,
  title: '[P-NIN-22] NIN-123 — NEW-ISSUE',
  state: 'active',
  status: 'idle',
  harness: 'doubao',
  cliVersion: '2.39.1',
  host: 'macbook-air',
  workspace: '/tmp/repo',
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  lastRun: {
    dispatchId: 'd-1', attempt: 1, briefHash: 'sha256:aa', startedAt: new Date(0).toISOString(),
    endedAt: new Date(0).toISOString(), exitCode: 0, isError: false, subtype: 'success', denials: 0,
    verdict: 'success', contextTrust: 'clean', errorCode: null
  },
  contextBaselineAt: null,
  pending: null,
  ...over
});

const registry = (agents: RegistryRecordV2[]): RegistryV2 => ({ version: 1, schemaVersion: REGISTRY_SCHEMA_VERSION, workspace: '/tmp/ws', agents });

test('a v1 file without the marker is refused, not guessed at', async () => {
  const dir = await workspace();
  try {
    const path = join(dir, 'agent-registry.json');
    await writeFile(path, JSON.stringify({ version: 1, workspace: dir, agents: [] }));
    const read = await readRegistry(path);
    assert.equal(read.ok, false);
    assert.equal(read.ok === false && read.reason, 'schema-version');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a truncated file fails closed with the JSON reason', async () => {
  const dir = await workspace();
  try {
    const path = join(dir, 'agent-registry.json');
    await writeFile(path, '{"schemaVersion":2,"agents":[');
    const read = await readRegistry(path);
    assert.equal(read.ok, false);
    assert.equal(read.ok === false && read.reason, 'invalid-json');
    assert.match(read.ok === false ? read.detail : '', /invalid JSON/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a missing file is an empty registry, not an error', async () => {
  const dir = await workspace();
  try {
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.equal(read.ok, true);
    assert.equal(read.ok && read.existed, false);
    assert.deepEqual(read.ok && read.registry.agents, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a hand-edited record missing a required field becomes unverified, not a hit', async () => {
  const dir = await workspace();
  try {
    const path = join(dir, 'agent-registry.json');
    const handEdited = { ...record(), host: '' };
    await writeFile(path, JSON.stringify({ version: 1, schemaVersion: 2, workspace: dir, agents: [handEdited] }));
    const read = await readRegistry(path);
    assert.equal(read.ok, true);
    const parsed = read.ok ? read.registry.agents[0] : undefined;
    assert.equal(parsed?.state, 'unverified');
    assert.deepEqual(parsed?.defects, ['host']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a write leaves a .bak of the previous file, a 0600 mode and still-readable v1 fields', async () => {
  const dir = await workspace();
  try {
    const path = join(dir, 'agent-registry.json');
    await writeFile(path, JSON.stringify({ version: 1, workspace: dir, agents: [] }));
    await writeRegistry(path, registry([record()]));
    const mode = (await stat(path)).mode & 0o777;
    assert.equal(mode, 0o600);
    const backup = JSON.parse(await readFile(`${path}.bak`, 'utf8')) as { version?: number };
    assert.equal(backup.version, 1, 'the previous version is what the backup holds');
    const live = JSON.parse(await readFile(path, 'utf8')) as { version: number; schemaVersion: number; agents: { projectId: string }[] };
    assert.equal(live.version, 1, 'the OpenCode watcher must still read version 1');
    assert.equal(live.schemaVersion, 2);
    assert.equal(live.agents[0]?.projectId, 'P-NIN-22');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('pending is written before the call and cleared only by a verdict', async () => {
  const dir = await workspace();
  try {
    const path = join(dir, 'agent-registry.json');
    const intent = withPending(record(), {
      phase: 'intent', kind: 'spawn', dispatchId: 'd-2', attempt: 2, briefHash: 'sha256:bb',
      startedAt: new Date(1_000).toISOString(), host: 'macbook-air', pid: null, sessionId: null
    });
    assert.equal(intent.pending?.phase, 'intent');
    assert.equal(intent.updatedAt, new Date(1_000).toISOString());
    const spawned = withPending(intent, { ...intent.pending!, phase: 'spawned', sessionId: '38459709161696514' });
    assert.equal(spawned.pending?.phase, 'spawned');
    const cleared = clearPending(spawned, new Date(2_000).toISOString());
    assert.equal(cleared.pending, null);
    assert.equal('pending' in cleared, true, 'the field stays present as null so the shape does not drift');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an overdue pending is the crash window and is never described as retryable', () => {
  const pending = {
    phase: 'spawned' as const, kind: 'spawn' as const, dispatchId: 'd-3', attempt: 1, briefHash: 'sha256:cc',
    startedAt: new Date(10_000).toISOString(), host: 'h', pid: 1, sessionId: null
  };
  const withMarker = withPending(record(), pending);
  assert.equal(pendingOverdue(withMarker, 10_000 + 60_000, 60_000), false);
  assert.equal(pendingOverdue(withMarker, 10_000 + 60_001, 60_000), true);
  assert.equal(pendingOverdue(record(), 10_000 + 999_999, 60_000), false, 'no marker, nothing overdue');
  const broken = withPending(record(), { ...pending, startedAt: 'yesterday' });
  assert.equal(pendingOverdue(broken, 0, 60_000), true, 'an unparseable start is treated as overdue');
});

test('lookup is exact: another card in the same project is a different conversation', () => {
  const other = record({ issueIds: ['NIN-999'], projectId: 'P-NIN-22', sessionId: '38459709161696599' });
  const mine = record();
  const only = registry([other, mine]);
  assert.equal(recordForIdentifier(only, 'P-NIN-22', 'NIN-123')?.sessionId, mine.sessionId);
  // The owner's first live run: the second card was worked inside the first card's chat, because a NEW-ISSUE
  // used to fall back to "any record of this project". One conversation per card now.
  assert.equal(recordForIdentifier(only, 'P-NIN-22', 'NIN-555'), null, 'a new card never borrows the project chat');
  assert.equal(recordForIdentifier(only, 'P-NIN-22', 'NIN-555', 'control'), null, 'nor does an unknown control event');
  assert.equal(recordForIdentifier(only, 'P-NIN-99', 'NIN-555'), null);
});

test('a future startedAt inside the clock-skew tolerance counts as just started, not as overdue (Muse round 2)', () => {
  const now = Date.parse('2026-12-16T02:00:00.000Z');
  const pending = (startedAt: string) => ({ phase: 'spawned' as const, kind: 'spawn' as const, dispatchId: 'd-1', attempt: 1, briefHash: 'sha256:' + 'a'.repeat(64), startedAt, host: 'h', pid: null, sessionId: null });
  // A few seconds ahead is a clock, not a crash: answering Infinity refused a run the moment it began.
  assert.equal(pendingAgeMs(pending(new Date(now + 30_000).toISOString()), now), 0);
  assert.equal(pendingAgeMs(pending(new Date(now + PENDING_CLOCK_SKEW_TOLERANCE_MS).toISOString()), now), 0);
  // Beyond that the age really is unknown, and unknown resolves to "old" so the card moves through the exits.
  assert.equal(pendingAgeMs(pending(new Date(now + PENDING_CLOCK_SKEW_TOLERANCE_MS + 1).toISOString()), now), Number.POSITIVE_INFINITY);
  assert.equal(pendingAgeMs(pending('not-a-date'), now), Number.POSITIVE_INFINITY);
});

test('a recentRuns field that is not an array is damage, not absence', async () => {
  const dir = await workspace();
  try {
    const base = (): RegistryRecordV2 => ({
      projectId: 'P-NIN-22', projectRef: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: null, previousSessionId: null,
      title: 'card', state: 'active', status: 'active', harness: 'doubao', cliVersion: '2.39.1', host: 'h', workspace: dir,
      createdAt: '2026-12-16T00:00:00Z', updatedAt: '2026-12-16T00:00:00Z',
      lastRun: { dispatchId: 'd-1', attempt: 1, briefHash: 'sha256:' + 'a'.repeat(64), startedAt: '2026-12-16T00:00:00Z', endedAt: null, exitCode: null, isError: null, subtype: null, denials: 0, verdict: 'success', contextTrust: 'clean', errorCode: null },
      contextBaselineAt: null, pending: null
    });
    await writeRegistry(join(dir, 'agent-registry.json'), { version: 1, schemaVersion: REGISTRY_SCHEMA_VERSION, workspace: dir, agents: [base()] });
    const raw = JSON.parse(await readFile(join(dir, 'agent-registry.json'), 'utf8')) as RegistryV2;
    // Someone edited the file by hand and left an object where the array used to be.
    raw.agents[0]!.recentRuns = { briefHash: 'sha256:' + 'c'.repeat(64) } as unknown as RegistryBriefRun[];
    await writeFile(join(dir, 'agent-registry.json'), JSON.stringify(raw), 'utf8');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.ok(read.ok);
    const record = read.registry.agents[0]!;
    assert.equal(record.recentRunsDropped, 1, 'a non-array history is reported as one lost entry, not as no history');
    assert.equal(record.recentRuns?.length, 1, 'lastRun still gives the guard one proof');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('junk history entries are counted instead of vanishing without a trace', async () => {
  const dir = await workspace();
  try {
    const base = (): RegistryRecordV2 => ({
      projectId: 'P-NIN-22', projectRef: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: null, previousSessionId: null,
      title: 'card', state: 'active', status: 'active', harness: 'doubao', cliVersion: '2.39.1', host: 'h', workspace: dir,
      createdAt: '2026-12-16T00:00:00Z', updatedAt: '2026-12-16T00:00:00Z',
      lastRun: { dispatchId: 'd-1', attempt: 1, briefHash: 'sha256:' + 'a'.repeat(64), startedAt: '2026-12-16T00:00:00Z', endedAt: null, exitCode: null, isError: null, subtype: null, denials: 0, verdict: 'success', contextTrust: 'clean', errorCode: null },
      contextBaselineAt: null, pending: null
    });
    await writeRegistry(join(dir, 'agent-registry.json'), { version: 1, schemaVersion: REGISTRY_SCHEMA_VERSION, workspace: dir, agents: [base()] });
    // Hand-damage the history: one good entry, two that cannot be read.
    const raw = JSON.parse(await readFile(join(dir, 'agent-registry.json'), 'utf8')) as RegistryV2;
    raw.agents[0]!.recentRuns = [
      { briefHash: 'sha256:' + 'b'.repeat(64), verdict: 'success', at: '2026-12-16T00:00:00Z', cardStatus: 'Backlog' },
      { briefHash: '', verdict: 'success', at: '', cardStatus: null },
      'not-an-object'
    ] as unknown as RegistryBriefRun[];
    await writeFile(join(dir, 'agent-registry.json'), JSON.stringify(raw), 'utf8');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.ok(read.ok);
    const record = read.registry.agents[0]!;
    assert.equal(record.recentRuns?.length, 1, 'the readable entry survives');
    assert.equal(record.recentRunsDropped, 2, 'the loss is countable, not silent');
    // A damaged history is a weaker guard, not a defective session: the card must still be resumable.
    assert.equal(record.state, 'active');
    assert.equal(record.defects, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
