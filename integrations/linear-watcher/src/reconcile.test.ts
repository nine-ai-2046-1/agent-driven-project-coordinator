import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reconcileMonitor } from './reconcile.js';
import type { Registry } from './types.js';

/** Live `active` records must be fresh or the TTL liveness policy treats them as stale. */
const freshStamp = (offsetMs = 0): string => new Date(Date.now() - offsetMs).toISOString();

const boundary = { projectId: 'P-NIN-24', providerProjectId: 'c4edb311-f863-4ac9-a1d6-09af2cd916f1' };
const registry = (active = false): Registry => ({ version: 1, workspace: '/workspace', agents: active ? [{ projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_w', status: 'active', updatedAt: freshStamp() }] : [] });
async function fixture(issues: unknown[], failStatus = false) {
  const root = await mkdtemp(join(tmpdir(), 'monitor-reconcile-')); const bin = join(root, 'bin'); const calls = join(root, 'calls'); await mkdir(bin);
  const script = `#!/usr/bin/env node\nconst fs=require('fs'); const a=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(a)+'\\n'); if(a[0]==='issue'&&a[1]==='list') console.log(JSON.stringify({issues:${JSON.stringify(issues)},pageInfo:{hasNextPage:false}})); ${failStatus ? "else if(a[0]==='issue'&&a[1]==='status') process.exit(9);" : ''}\n`;
  await writeFile(join(bin, 'linear'), script, { mode: 0o700 }); await chmod(join(bin, 'linear'), 0o700); return { root, bin, calls };
}
const issue = (status: string, identifier = 'NIN-200') => ({ id: identifier, uuid: identifier, identifier, title: 'monitor', createdAt: '2026-01-01T00:00:00Z', status, statusType: 'started', projectId: 'P-NIN-24', project: 'Monitor' });

test('working/idle reconcile is status-only and avoids same-status writes', async () => {
  const f = await fixture([issue('Agent-idle')]); const old = process.env.PATH; process.env.PATH = `${f.bin}:${old}`;
  try {
    // The card follows the registry self-report, not the fact that a dispatch happened in this tick.
    const result = await reconcileMonitor(f.root, boundary, registry(true), 'P-NIN-22', 0, false);
    assert.deepEqual(result, { attempted: true, changed: true, issueId: 'NIN-200', status: 'Agent-working', warning: null });
    const args = (await readFile(f.calls, 'utf8')).trim().split('\n').map((x) => JSON.parse(x)); assert.deepEqual(args.at(-1), ['issue','status','NIN-200','Agent-working','--json']);
    // A tick that dispatched but whose run already released its claim reads as idle: no stale Agent-working.
    const released = await reconcileMonitor(f.root, boundary, registry(false), 'P-NIN-22', 1, false);
    assert.equal(released.status, 'Agent-idle');
    assert.equal(released.changed, false);
  } finally { process.env.PATH = old; await rm(f.root, { recursive: true, force: true }); }
});

test('same desired status is a no-op and dry-run performs no write', async () => {
  const f = await fixture([issue('Agent-idle')]); const old = process.env.PATH; process.env.PATH = `${f.bin}:${old}`;
  try {
    const idle = await reconcileMonitor(f.root, boundary, registry(), 'P-NIN-22', 0, false); assert.equal(idle.changed, false);
    const dry = await reconcileMonitor(f.root, boundary, registry(true), 'P-NIN-22', 0, true); assert.equal(dry.changed, true);
    const lines = (await readFile(f.calls, 'utf8')).trim().split('\n').map((x) => JSON.parse(x)); assert.equal(lines.filter((x) => x[1] === 'status').length, 0);
  } finally { process.env.PATH = old; await rm(f.root, { recursive: true, force: true }); }
});

test('zero or multiple assigned tickets and update failures are warnings', async () => {
  for (const items of [[], [issue('Agent-idle'), issue('Agent-idle', 'NIN-201')]]) {
    const f = await fixture(items); const old = process.env.PATH; process.env.PATH = `${f.bin}:${old}`;
    try { const result = await reconcileMonitor(f.root, boundary, registry(), 'P-NIN-22', 0, false); assert.match(result.warning ?? '', /exactly one/); assert.equal(result.changed, false); } finally { process.env.PATH = old; await rm(f.root, { recursive: true, force: true }); }
  }
  const failed = await fixture([issue('Agent-idle')], true); const old = process.env.PATH; process.env.PATH = `${failed.bin}:${old}`;
  try { const result = await reconcileMonitor(failed.root, boundary, registry(true), 'P-NIN-22', 0, false); assert.match(result.warning ?? '', /failed/); assert.equal(result.changed, false); } finally { process.env.PATH = old; await rm(failed.root, { recursive: true, force: true }); }
});

test('stale active worker converges the monitor back to Agent-idle (NIN-389 regression)', async () => {
  const f = await fixture([issue('Agent-working')]); const old = process.env.PATH; process.env.PATH = `${f.bin}:${old}`;
  try {
    const stale: Registry = { version: 1, workspace: '/workspace', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_w', status: 'active', updatedAt: freshStamp(45 * 60_000) }] };
    const result = await reconcileMonitor(f.root, boundary, stale, 'P-NIN-22', 0, false);
    assert.equal(result.status, 'Agent-idle');
    assert.equal(result.changed, true);
    // The watchdog reports the suspicion; it does not pretend the claim never existed.
    assert.match(result.warning ?? '', /stale working claim/);
    const args = (await readFile(f.calls, 'utf8')).trim().split('\n').map((x) => JSON.parse(x)); assert.deepEqual(args.at(-1), ['issue','status','NIN-200','Agent-idle','--json']);
  } finally { process.env.PATH = old; await rm(f.root, { recursive: true, force: true }); }
});

// The viewer is addressed as `me`, never by UUID. A UUID makes the CLI do a second `user(id:)` entity lookup and
// relabel *any* failure of it as `NOT_FOUND — User '<uuid>' not found.` (linear-cli 0.1.0), which is how three
// ticks on 2026-12-18 reported a missing viewer during a plain network blip. `me` costs no extra round trip.
test('the monitor card is asked for as `me`, not as a viewer UUID', async () => {
  const f = await fixture([issue('Agent-idle')]); const old = process.env.PATH; process.env.PATH = `${f.bin}:${old}`;
  try {
    await reconcileMonitor(f.root, boundary, registry(), 'P-NIN-22', 0, false);
    const args = (await readFile(f.calls, 'utf8')).trim().split('\n').map((x) => JSON.parse(x));
    const list = args.find((x) => x[0] === 'issue' && x[1] === 'list')!;
    assert.deepEqual(list, ['issue','list','--assignee','me','--project','P-NIN-24','--limit','250','--sort','created','--json']);
    assert.equal(args.some((x) => x.includes('viewer-1')), false);
  } finally { process.env.PATH = old; await rm(f.root, { recursive: true, force: true }); }
});
