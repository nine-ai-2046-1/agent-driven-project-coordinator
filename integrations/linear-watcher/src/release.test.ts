import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registryPath, releaseClaim, releaseClaimInRegistry, writeBackRefusal } from './release.js';
import type { Registry } from './types.js';

function registryWith(overrides: Partial<Registry['agents'][number]> = {}): Registry {
  return {
    version: 1,
    workspace: '/tmp/ws',
    agents: [{ projectId: 'P-NIN-27', issueIds: ['NIN-397'], sessionId: 'ses_test1', status: 'active', updatedAt: '2026-12-05T11:00:00.000Z', ...overrides }]
  };
}

const runStartedAtMs = Date.parse('2026-12-05T11:00:00.000Z');
const nowMs = Date.parse('2026-12-05T11:00:31.000Z');

test('releases the claim written by this run and records the exit', () => {
  const next = releaseClaimInRegistry(registryWith(), 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'completed', exitCode: 0 }, nowMs);
  assert.ok(next);
  assert.equal(next.agents[0]!.status, 'idle');
  assert.equal(next.agents[0]!.updatedAt, new Date(nowMs).toISOString());
  assert.deepEqual(next.agents[0]!.lastRun, { reason: 'completed', exitCode: 0, at: new Date(nowMs).toISOString() });
});

test('leaves a claim alone when a later run already refreshed it', () => {
  const stale = registryWith({ updatedAt: '2026-12-05T10:40:00.000Z' });
  assert.equal(releaseClaimInRegistry(stale, 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'completed' }, nowMs), null);
});

test('leaves an idle or deactivated record alone', () => {
  assert.equal(releaseClaimInRegistry(registryWith({ status: 'idle' }), 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'error' }, nowMs), null);
  assert.equal(releaseClaimInRegistry(registryWith({ status: 'deactivated' }), 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'error' }, nowMs), null);
});

test('does not touch a record from another project or session', () => {
  assert.equal(releaseClaimInRegistry(registryWith(), 'P-NIN-22', 'ses_test1', runStartedAtMs, { kind: 'completed' }, nowMs), null);
  assert.equal(releaseClaimInRegistry(registryWith(), 'P-NIN-27', 'ses_other', runStartedAtMs, { kind: 'completed' }, nowMs), null);
});

test('timeout releases with exit code 124', () => {
  const next = releaseClaimInRegistry(registryWith(), 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'timeout', exitCode: 124 }, nowMs);
  assert.equal(next?.agents[0]!.status, 'idle');
  assert.equal(next?.agents[0]!.lastRun?.reason, 'timeout');
  assert.equal(next?.agents[0]!.lastRun?.exitCode, 124);
});

test('releases the record that covers this issue even when a different session holds it', () => {
  // Real shape: the watcher dispatches into adpc-session, while the blocking record was appended by the worker.
  const next = releaseClaimInRegistry(
    registryWith({ sessionId: 'ses_worker', issueIds: ['NIN-397', 'NIN-398'], updatedAt: '2026-12-05T11:00:20.000Z' }),
    'P-NIN-27',
    'ses_coordinator',
    runStartedAtMs,
    { kind: 'completed', exitCode: 0 },
    nowMs,
    'NIN-397'
  );
  assert.equal(next?.agents[0]!.status, 'idle');
  assert.equal(next?.agents[0]!.lastRun?.reason, 'completed');
});

test('issue anchoring does not release a record covering a different issue', () => {
  assert.equal(
    releaseClaimInRegistry(registryWith({ sessionId: 'ses_worker', issueIds: ['NIN-399'] }), 'P-NIN-27', 'ses_coordinator', runStartedAtMs, { kind: 'completed' }, nowMs, 'NIN-397'),
    null
  );
});

// --- the write-back: a v1 document must not be written over a file it only partly understood -------------------

/** A v2 file as the Doubao adapter writes it: the v1 fields, the marker, and the per-record v2 fields. */
function v2File(): Record<string, unknown> {
  return {
    version: 1,
    schemaVersion: 2,
    workspace: '/tmp/ws',
    agents: [
      {
        projectId: 'P-NIN-27',
        projectRef: 'NIN',
        issueIds: ['NIN-397'],
        sessionId: 'ses_healthy',
        state: 'active',
        status: 'active',
        harness: 'doubao',
        title: 'healthy card',
        host: 'mac',
        workspace: '/tmp/ws',
        createdAt: '2026-12-05T10:00:00.000Z',
        updatedAt: '2026-12-05T11:00:05.000Z',
        lastRun: { dispatchId: 'd-1', attempt: 1, briefHash: 'h', startedAt: '2026-12-05T10:50:00.000Z', endedAt: null, exitCode: null, isError: null, subtype: null, denials: 0, verdict: 'ok', contextTrust: 'clean', errorCode: null },
        contextBaselineAt: null,
        pending: null
      },
      {
        // In flight (PR #46): no id yet, so the v1 reader drops it.
        projectId: 'P-NIN-27',
        issueIds: ['NIN-500'],
        sessionId: null,
        state: 'active',
        status: 'active',
        harness: 'doubao',
        pending: { phase: 'intent', kind: 'spawn', dispatchId: 'd-2', attempt: 1, briefHash: 'h2', startedAt: '2026-12-05T11:00:10.000Z', host: 'mac', pid: 42, sessionId: null }
      }
    ]
  };
}

async function withRegistryFile(file: unknown, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(`${tmpdir()}/adpc-release-`);
  try {
    await writeFile(registryPath(dir), `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function captureLogs<T>(run: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const realError = console.error;
  console.error = (message?: unknown) => { logs.push(String(message)); };
  try {
    return { result: await run(), logs };
  } finally {
    console.error = realError;
  }
}

test('a v2 file with an in-flight record survives the release byte for byte', async () => {
  await withRegistryFile(v2File(), async (dir) => {
    const before = await readFile(registryPath(dir), 'utf8');
    const { result, logs } = await captureLogs(() => releaseClaim(dir, 'P-NIN-27', 'ses_healthy', Date.parse('2026-12-05T11:00:05.000Z'), { kind: 'completed', exitCode: 0 }, 'NIN-397'));
    assert.equal(result, 'skipped');
    assert.equal(await readFile(registryPath(dir), 'utf8'), before, 'the file must be untouched');
    const written = JSON.parse(before) as Record<string, unknown>;
    assert.equal(written['schemaVersion'], 2, 'the v2 marker must survive');
    assert.equal((written['agents'] as Record<string, unknown>[])[1]!['sessionId'], null, 'the in-flight record must survive');
    assert.ok((written['agents'] as Record<string, unknown>[])[1]!['pending'], 'its pending intent must survive');
    assert.ok(logs.some((line) => /RELEASE_SKIPPED .*reason=v2-registry/.test(line)), logs.join('\n'));
  });
});

test('a v1 file that lost a record to the reader is not written back either', async () => {
  // No marker: a v1 file, but one of its records has no id yet, so the reader dropped it. Counting raw records
  // against parsed ones is the only way to see that here — the marker cannot.
  const file = {
    version: 1,
    workspace: '/tmp/ws',
    agents: [
      { projectId: 'P-NIN-27', issueIds: ['NIN-397'], sessionId: 'ses_healthy', status: 'active', updatedAt: '2026-12-05T11:00:05.000Z' },
      { projectId: 'P-NIN-27', issueIds: ['NIN-500'], sessionId: null, status: 'active', updatedAt: '2026-12-05T11:00:10.000Z' }
    ]
  };
  await withRegistryFile(file, async (dir) => {
    const before = await readFile(registryPath(dir), 'utf8');
    const { result, logs } = await captureLogs(() => releaseClaim(dir, 'P-NIN-27', 'ses_healthy', Date.parse('2026-12-05T11:00:05.000Z'), { kind: 'completed', exitCode: 0 }, 'NIN-397'));
    assert.equal(result, 'skipped');
    assert.equal(await readFile(registryPath(dir), 'utf8'), before);
    assert.ok(logs.some((line) => /reason=records-dropped kind=completed raw=2 parsed=1/.test(line)), logs.join('\n'));
  });
});

test('a release whose own target is the dropped record writes nothing', async () => {
  // The pure half: the record is not in the parsed view, so nothing is released.
  assert.equal(releaseClaimInRegistry({ version: 1, workspace: '/tmp/ws', agents: [] }, 'P-NIN-27', 'ses_coordinator', runStartedAtMs, { kind: 'completed' }, nowMs, 'NIN-397'), null);
  const file = {
    version: 1,
    workspace: '/tmp/ws',
    agents: [
      { projectId: 'P-NIN-27', issueIds: ['NIN-397'], sessionId: 'ses_other', status: 'active', updatedAt: '2026-12-05T11:00:00.000Z' },
      { projectId: 'P-NIN-27', issueIds: ['NIN-500'], sessionId: null, status: 'active', updatedAt: '2026-12-05T11:00:10.000Z' }
    ]
  };
  await withRegistryFile(file, async (dir) => {
    const before = await readFile(registryPath(dir), 'utf8');
    // Anchored on the in-flight card: the record that would answer it was dropped, so no claim is released and
    // an unrelated healthy record is never a stand-in for it.
    const { result, logs } = await captureLogs(() => releaseClaim(dir, 'P-NIN-27', 'ses_coordinator', Date.parse('2026-12-05T11:00:00.000Z'), { kind: 'completed', exitCode: 0 }, 'NIN-500'));
    assert.equal(result, 'skipped');
    assert.equal(await readFile(registryPath(dir), 'utf8'), before);
    assert.ok(logs.some((line) => /reason=claim-changed kind=completed/.test(line)), logs.join('\n'));
  });
});

test('a plain v1 file is still released in place', async () => {
  await withRegistryFile(registryWith({ updatedAt: '2026-12-05T11:00:05.000Z' }), async (dir) => {
    const { result } = await captureLogs(() => releaseClaim(dir, 'P-NIN-27', 'ses_test1', Date.parse('2026-12-05T11:00:05.000Z'), { kind: 'completed', exitCode: 0 }, 'NIN-397'));
    assert.equal(result, 'released');
    const written = JSON.parse(await readFile(registryPath(dir), 'utf8')) as Registry;
    assert.equal(written.agents[0]!.status, 'idle');
    assert.equal(written.agents[0]!.lastRun?.reason, 'completed');
  });
});

test('a write that lands between the read and the write-back is the one that survives', async () => {
  // NIN-627: the window NIN-625 left open. The release reads, decides, and writes; a harness adapter write in
  // between used to be deleted by that write. `beforeWrite` is the second writer, placed where it hurts.
  await withRegistryFile(registryWith({ updatedAt: '2026-12-05T11:00:05.000Z' }), async (dir) => {
    const adapterWrote = {
      version: 1,
      workspace: '/tmp/ws',
      agents: [
        { projectId: 'P-NIN-27', issueIds: ['NIN-397'], sessionId: 'ses_test1', status: 'active', updatedAt: '2026-12-05T11:00:06.000Z' },
        { projectId: 'P-NIN-27', issueIds: ['NIN-500'], sessionId: 'ses_doubao', status: 'active', updatedAt: '2026-12-05T11:00:07.000Z' }
      ]
    };
    const theirs = `${JSON.stringify(adapterWrote, null, 2)}\n`;
    const { result, logs } = await captureLogs(() =>
      releaseClaim(dir, 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'completed', exitCode: 0 }, 'NIN-397', {
        beforeWrite: async () => { await writeFile(registryPath(dir), theirs, 'utf8'); }
      })
    );
    assert.equal(result, 'skipped');
    assert.equal(await readFile(registryPath(dir), 'utf8'), theirs, "the other writer's version must be the one on disk");
    const onDisk = JSON.parse(theirs) as Registry;
    assert.equal(onDisk.agents.length, 2, 'the record the other writer added is not dropped');
    assert.equal(onDisk.agents[0]!.status, 'active', 'nor released by a write that lost');
    const line = logs.find((entry) => entry.includes('RELEASE_SKIPPED'));
    assert.ok(line, logs.join('\n'));
    assert.match(line, /reason=registry-raced kind=completed/);
    assert.match(line, /read=\[mtime=\S+ size=\d+\] now=\[mtime=\S+ size=\d+\]/, 'both identities are printed');
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes('.tmp-')), [], 'no temporary is left behind');
  });
});

test('a registry deleted between the read and the write-back is not recreated', async () => {
  await withRegistryFile(registryWith({ updatedAt: '2026-12-05T11:00:05.000Z' }), async (dir) => {
    const { result, logs } = await captureLogs(() =>
      releaseClaim(dir, 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'completed', exitCode: 0 }, 'NIN-397', {
        beforeWrite: async () => { await rm(registryPath(dir)); }
      })
    );
    assert.equal(result, 'skipped');
    const line = logs.find((entry) => entry.includes('RELEASE_SKIPPED'));
    assert.ok(line, logs.join('\n'));
    assert.match(line, /reason=registry-raced .*now=\[absent\]/);
    await assert.rejects(() => readFile(registryPath(dir), 'utf8'), { code: 'ENOENT' }, 'a deleted registry stays deleted');
  });
});

test('a registry that is not there is unreadable, not a crash', async () => {
  const dir = await mkdtemp(`${tmpdir()}/adpc-release-`);
  try {
    const { result, logs } = await captureLogs(() => releaseClaim(dir, 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'completed' }, 'NIN-397'));
    assert.equal(result, 'skipped');
    const line = logs.find((entry) => entry.includes('RELEASE_SKIPPED'));
    assert.ok(line, logs.join('\n'));
    assert.match(line, /reason=registry-unreadable code=ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a hostile marker value cannot forge a log line or flood the log', async () => {
  const forged = `2\nlinear-watcher: REGISTRY_RELEASED session=someone-else issue=NIN-1 kind=completed exit=0\n${'x'.repeat(5000)}`;
  const file = { ...v2File(), schemaVersion: forged };
  await withRegistryFile(file, async (dir) => {
    const { result, logs } = await captureLogs(() => releaseClaim(dir, 'P-NIN-27', 'ses_healthy', Date.parse('2026-12-05T11:00:05.000Z'), { kind: 'completed', exitCode: 0 }, 'NIN-397'));
    assert.equal(result, 'skipped');
    const line = logs.find((entry) => entry.includes('RELEASE_SKIPPED'));
    assert.ok(line, logs.join('\n'));
    assert.ok(!line.includes('\n'), 'the value must not carry a newline into the log');
    assert.ok(!logs.some((entry) => /^linear-watcher: REGISTRY_RELEASED session=someone-else/.test(entry)), 'no forged line');
    assert.ok(line.length < 240, `bounded line, got ${line.length}`);
  });
});

test('the refusal is decided from the marker first, then from the record count', () => {
  const parsed = registryWith();
  assert.equal(writeBackRefusal(registryWith(), parsed), null);
  assert.equal(writeBackRefusal({ version: 1, workspace: '/tmp/ws', agents: [] }, parsed), null, 'a shorter file is not a dropped record');
  assert.equal(writeBackRefusal({ version: 1, schemaVersion: 2, workspace: '/tmp/ws', agents: parsed.agents }, parsed)?.reason, 'v2-registry');
  const dropped = writeBackRefusal({ version: 1, workspace: '/tmp/ws', agents: [parsed.agents[0], { sessionId: null }] }, parsed);
  assert.equal(dropped?.reason, 'records-dropped');
  assert.equal(dropped?.detail, 'raw=2 parsed=1');
  // Not a record at all: `parseRegistry` already refused it, so there is nothing to add here.
  assert.equal(writeBackRefusal([], parsed), null);
  assert.equal(writeBackRefusal(null, parsed), null);
});