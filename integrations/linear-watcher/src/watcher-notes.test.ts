import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NOTE_REPEAT_WINDOW_MS, postProgressNote } from './watcher-notes.js';

/** A `linear` stub that records the argv it was handed, which is the only thing this module can get wrong. */
async function linearStub(): Promise<{ dir: string; log: string; restore: () => void }> {
  const dir = await mkdtemp(`${tmpdir()}/adpc-notes-`);
  const log = join(dir, 'calls.log');
  const bin = join(dir, 'linear');
  await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${log}\nexit 0\n`);
  await chmod(bin, 0o755);
  const original = process.env.PATH;
  process.env.PATH = `${dir}:${original}`;
  return { dir, log, restore: () => { process.env.PATH = original; } };
}

test('a CHECK-PROGRESS note is posted once per code and window, not once per tick', async () => {
  const stub = await linearStub();
  try {
    const memory: { notes?: Record<string, { code: string; at: string }> } = {};
    const now = Date.parse('2026-12-16T00:00:00Z');
    const posted = await postProgressNote(stub.dir, 'NIN-540', 'PROGRESS_UNREPORTED: 38459 moved past the baseline', { dryRun: false, now, memory });
    const again = await postProgressNote(stub.dir, 'NIN-540', 'PROGRESS_UNREPORTED: 38459 moved past the baseline', { dryRun: false, now: now + 60_000, memory });
    const later = await postProgressNote(stub.dir, 'NIN-540', 'PROGRESS_UNREPORTED: 38459 moved past the baseline', { dryRun: false, now: now + NOTE_REPEAT_WINDOW_MS + 1, memory });
    assert.equal(posted, true);
    assert.equal(again, false, 'the same fact is not re-posted a minute later');
    assert.equal(later, true, 'after the window it is allowed again');
    const calls = (await readFile(stub.log, 'utf8')).trim().split('\n');
    assert.equal(calls.length, 2);
    assert.match(calls[0] ?? '', /comment add --issue NIN-540 --body-file \S+ --json/);
  } finally { stub.restore(); await rm(stub.dir, { recursive: true, force: true }); }
});

test('an escalation posts the comment and moves the card to AssigneeHaveFeedback', async () => {
  const stub = await linearStub();
  try {
    const posted = await postProgressNote(stub.dir, 'NIN-540', 'PREEMPTED_ESCALATE: 2 consecutive preemptions; a human has to close or re-session the card', { dryRun: false });
    assert.equal(posted, true);
    const calls = (await readFile(stub.log, 'utf8')).trim().split('\n');
    assert.match(calls[0] ?? '', /comment add/);
    assert.match(calls[1] ?? '', /issue status NIN-540 AssigneeHaveFeedback --json/);
  } finally { stub.restore(); await rm(stub.dir, { recursive: true, force: true }); }
});

test('operator-facing refusals stay out of the card', async () => {
  const stub = await linearStub();
  try {
    for (const reason of ['HOST_MISMATCH: record belongs to another-mac', 'RECORD_DEFECTIVE: NIN-540 is missing host', 'REGISTRY_INVALID-JSON: bad bytes']) {
      assert.equal(await postProgressNote(stub.dir, 'NIN-540', reason, { dryRun: false }), false, reason);
    }
    await assert.rejects(readFile(stub.log, 'utf8'), { code: 'ENOENT' }, 'no Linear call at all');
  } finally { stub.restore(); await rm(stub.dir, { recursive: true, force: true }); }
});

test('a dry-run tick records the intent but writes nothing to Linear', async () => {
  const stub = await linearStub();
  try {
    const memory: { notes?: Record<string, { code: string; at: string }> } = {};
    const posted = await postProgressNote(stub.dir, 'NIN-540', 'UNVERIFIED: listing unreadable', { dryRun: true, memory });
    assert.equal(posted, true);
    await assert.rejects(readFile(stub.log, 'utf8'), { code: 'ENOENT' });
    assert.equal(memory.notes?.['NIN-540']?.code, 'UNVERIFIED', 'the memory still moves, so the next dry run is quiet');
  } finally { stub.restore(); await rm(stub.dir, { recursive: true, force: true }); }
});

test('the two new P2 codes reach the card, and DEFERRED_CAP does not escalate (3.5/2.12)', async () => {
  const stub = await linearStub();
  try {
    assert.equal(await postProgressNote(stub.dir, 'NIN-540', 'DEFERRED_CAP: NIN-540 deferred 3 ticks; something else keeps taking the workspace', { dryRun: false }), true);
    assert.equal(await postProgressNote(stub.dir, 'NIN-541', 'CONTEXT_EXTERNAL_ACTIVITY: session 38459 moved after baseline; the brief was delivered, but the context is shared', { dryRun: false }), true);
    const calls = (await readFile(stub.log, 'utf8')).trim().split('\n');
    assert.match(calls[0] ?? '', /comment add --issue NIN-540/);
    assert.doesNotMatch(calls.join('\n'), /issue status .*DEFERRED_CAP/s, 'a deferral is a fact, not a hand-off to a human');
    assert.match(calls.at(-1) ?? '', /comment add --issue NIN-541/);
    assert.doesNotMatch(calls.join('\n'), /issue status NIN-541/, 'external activity is reported, not escalated');
  } finally { stub.restore(); await rm(stub.dir, { recursive: true, force: true }); }
});
