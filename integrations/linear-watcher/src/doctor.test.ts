import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runDoctor, TESTED_FLOOR } from './doctor.js';
import type { SessionListing } from './doubao-dispatch.js';
import { writeRegistry, type RegistryRecordV2, type RegistryV2 } from './registry-store.js';
import { hostname } from 'node:os';

const host = hostname();

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'adpc-doctor-'));
  await mkdir(root, { recursive: true });
  return root;
}

const record = (over: Partial<RegistryRecordV2> = {}): RegistryRecordV2 => ({
  projectId: 'P-NIN-22', projectRef: '', issueIds: ['NIN-123'], sessionId: '38459709161696514', previousSessionId: null,
  title: 't', state: 'active', status: 'idle', harness: 'doubao', cliVersion: TESTED_FLOOR, host, workspace: '/tmp/repo',
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  lastRun: { dispatchId: 'd', attempt: 1, briefHash: 'h', startedAt: '', endedAt: '', exitCode: 0, isError: false, subtype: 'success', denials: 0, verdict: 'success', contextTrust: 'clean', errorCode: null },
  contextBaselineAt: null, pending: null, ...over
});

const listing = (ids: string[]): SessionListing => ({ complete: true, sessions: ids.map((sessionId) => ({ sessionId, title: 't', cwd: null, updatedAt: null })) });

async function seed(dir: string, agents: RegistryRecordV2[]): Promise<void> {
  const registry: RegistryV2 = { version: 1, schemaVersion: 2, workspace: dir, agents };
  await writeRegistry(join(dir, 'agent-registry.json'), registry);
}

test('a healthy registry with one live session has nothing to report', async () => {
  const dir = await workspace();
  try {
    await seed(dir, [record()]);
    const report = await runDoctor({ workspaceDir: dir, host, listing: listing(['38459709161696514']) });
    assert.deepEqual(report.findings, []);
    assert.equal(report.ok, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a missing session is an error, not a warning', async () => {
  const dir = await workspace();
  try {
    await seed(dir, [record()]);
    const report = await runDoctor({ workspaceDir: dir, host, listing: listing([]) });
    assert.equal(report.ok, false);
    assert.equal(report.findings[0]?.code, 'SESSION_ABSENT');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('two records on one id are reported once with both owners', async () => {
  const dir = await workspace();
  try {
    await seed(dir, [record(), record({ issueIds: ['NIN-456'] })]);
    const report = await runDoctor({ workspaceDir: dir, host, listing: listing(['38459709161696514']) });
    const duplicate = report.findings.find((finding) => finding.code === 'DUPLICATE_SESSION');
    assert.ok(duplicate);
    assert.match(duplicate.detail, /NIN-123/);
    assert.match(duplicate.detail, /NIN-456/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an unverified record is reported with the evidence collected', async () => {
  const dir = await workspace();
  try {
    // A record that really lacks a required field: the defect is derived on read, never trusted from the file.
    await seed(dir, [record({ state: 'unverified', workspace: '' })]);
    const report = await runDoctor({ workspaceDir: dir, host, listing: listing(['38459709161696514']) });
    const unverified = report.findings.find((finding) => finding.code === 'UNVERIFIED');
    assert.match(unverified?.detail ?? '', /missing workspace/);
    assert.match(unverified?.detail ?? '', /verdict success/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an overdue pending and a stale lock are both surfaced', async () => {
  const dir = await workspace();
  try {
    const old = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    await seed(dir, [record({ pending: { phase: 'intent', kind: 'spawn', dispatchId: 'd', attempt: 2, briefHash: 'h', startedAt: old, host, pid: 1, sessionId: null } })]);
    const deadPid = 999_999;
    const lockFile = join(dir, 'workspace.lock');
    await writeFile(lockFile, JSON.stringify({ lockId: 'x', pid: deadPid, pidStartedAt: null, host, issueId: null, acquiredAt: old, heartbeatAt: old }));
    // The heartbeat is the file's mtime, so an old token on a fresh file is a beating owner, not a stale one.
    const past = new Date(Date.now() - 3 * 60 * 60_000);
    await utimes(lockFile, past, past);
    const report = await runDoctor({ workspaceDir: dir, host, listing: listing([]) });
    assert.ok(report.findings.some((finding) => finding.code === 'PENDING_OVERDUE'));
    const stale = report.findings.find((finding) => finding.code === 'LOCK_STALE');
    assert.match(stale?.detail ?? '', /heartbeat-silent-and-process-gone/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a record from another machine prints the migration recipe', async () => {
  const dir = await workspace();
  try {
    await seed(dir, [record({ host: 'another-mac' })]);
    const report = await runDoctor({ workspaceDir: dir, host, listing: listing(['38459709161696514']) });
    assert.ok(report.findings.some((finding) => finding.code === 'HOST_MISMATCH'));
    assert.match(report.migrationRecipe ?? '', /copy agent-registry\.json/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an unreadable listing degrades the session check instead of aborting the report', async () => {
  const dir = await workspace();
  try {
    await seed(dir, [record()]);
    const report = await runDoctor({ workspaceDir: dir, host, listing: { complete: false, reason: 'next_cursor present' } });
    assert.ok(report.findings.some((finding) => finding.code === 'LISTING_UNREADABLE'));
    assert.equal(report.findings.some((finding) => finding.code === 'SESSION_ABSENT'), false, 'no claim without a listing');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a version below the floor and a widening scope are errors', async () => {
  const dir = await workspace();
  try {
    await seed(dir, [record({ cliVersion: '2.38.0' })]);
    const report = await runDoctor({
      workspaceDir: dir, host, listing: listing(['38459709161696514']),
      recordedScope: { kind: 'project', projectId: 'P-NIN-22' },
      argvScope: { kind: 'all' }
    });
    assert.ok(report.findings.some((finding) => finding.code === 'VERSION_BELOW_FLOOR'));
    assert.ok(report.findings.some((finding) => finding.code === 'SCOPE_EXPANDED'));
    assert.equal(report.ok, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an explicit --all-projects is not a widening', async () => {
  const dir = await workspace();
  try {
    await seed(dir, [record()]);
    const report = await runDoctor({
      workspaceDir: dir, host, listing: listing(['38459709161696514']),
      recordedScope: { kind: 'project', projectId: 'P-NIN-22' },
      argvScope: { kind: 'all', explicit: true }
    });
    assert.equal(report.findings.some((finding) => finding.code === 'SCOPE_EXPANDED'), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a registry that is not schema v2 fails closed', async () => {
  const dir = await workspace();
  try {
    await writeFile(join(dir, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: dir, agents: [] }));
    const report = await runDoctor({ workspaceDir: dir, host, listing: listing([]) });
    assert.equal(report.ok, false);
    assert.ok(report.findings.some((finding) => finding.code.startsWith('REGISTRY_')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
