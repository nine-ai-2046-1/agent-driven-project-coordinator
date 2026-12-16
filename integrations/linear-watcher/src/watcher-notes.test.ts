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
    const memory: { notes?: Record<string, Record<string, string>> } = {};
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
    const memory: { notes?: Record<string, Record<string, string>> } = {};
    const posted = await postProgressNote(stub.dir, 'NIN-540', 'UNVERIFIED: listing unreadable', { dryRun: true, memory });
    assert.equal(posted, true);
    await assert.rejects(readFile(stub.log, 'utf8'), { code: 'ENOENT' });
    assert.equal(memory.notes, undefined, 'a dry run must not consume the note: the real tick still has to post it');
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

test('two codes taking turns do not defeat the six-hour window, and a failed status move does not re-post (review should 5)', async () => {
  const stub = await linearStub();
  try {
    const memory: { notes?: Record<string, Record<string, string>> } = {};
    const now = Date.parse('2026-12-16T00:00:00Z');
    assert.equal(await postProgressNote(stub.dir, 'NIN-540', 'DEFERRED_CAP: busy', { dryRun: false, now, memory }), true);
    assert.equal(await postProgressNote(stub.dir, 'NIN-540', 'UNVERIFIED: listing unreadable', { dryRun: false, now: now + 60_000, memory }), true);
    assert.equal(await postProgressNote(stub.dir, 'NIN-540', 'DEFERRED_CAP: busy', { dryRun: false, now: now + 120_000, memory }), false, 'the first code keeps its own stamp');
    assert.equal(await postProgressNote(stub.dir, 'NIN-540', 'UNVERIFIED: listing unreadable', { dryRun: false, now: now + 180_000, memory }), false);
    // A status move that fails must not undo the comment stamp: the escalation comment is already on the card.
    const callsBefore = (await readFile(stub.log, 'utf8')).trim().split('\n').length;
    assert.equal(await postProgressNote(stub.dir, 'NIN-541', 'PREEMPTED_ESCALATE: two losses', { dryRun: false, now, memory }), true);
    assert.equal(await postProgressNote(stub.dir, 'NIN-541', 'PREEMPTED_ESCALATE: two losses', { dryRun: false, now: now + 60_000, memory }), false);
    const calls = (await readFile(stub.log, 'utf8')).trim().split('\n');
    assert.equal(calls.length, callsBefore + 2, 'one comment + one status call, and no repeat a minute later');
  } finally { stub.restore(); await rm(stub.dir, { recursive: true, force: true }); }
});
