import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CHAT_NAME_LIMIT,
  DoubaoListingDeferred,
  chatNameFor,
  classifyDoubaoRun,
  dispatchDoubao,
  doubaoBrief,
  extractCodes,
  parseSessionListing,
  planChatRename,
  planDoubaoDispatch
} from './doubao-dispatch.js';
import { SessionMissingError } from './dispatch.js';

const sessionRow = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ session_id: id, title: `t-${id}`, updated_at: '2026-12-15T23:05:27+08:00', ...extra });
const listBody = (rows: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: { type: 'session_list', count: rows.length, sessions: rows, ...extra } });

const envelope = (over: Record<string, unknown> = {}): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '38460857792752130', result: { type: 'text', content: 'done' }, tool_calls: [], ...over });

/** A fake `doubao` whose behaviour is read from files next to the script. */
async function fakeDoubao(root: string): Promise<string> {
  const path = join(root, 'doubao');
  const script = `#!/bin/sh
dir=$(dirname "$0")
echo "$@" >> "$dir/calls.log"
case "$*" in
  *--list*) cat "$dir/list.json"; exit 0 ;;
esac
cat > "$dir/stdin.txt"
cat "$dir/envelope.json"
exit "$(cat "$dir/exit.txt" 2>/dev/null || echo 0)"
`;
  await writeFile(path, script);
  await chmod(path, 0o700);
  return path;
}

test('the session list is read from .result.sessions and never from the top level', () => {
  const complete = parseSessionListing(listBody([sessionRow('38460857792752130', { cwd: '/tmp/ws' })]));
  assert.equal(complete.complete, true);
  if (!complete.complete) return;
  assert.deepEqual(complete.sessions.map((entry) => [entry.sessionId, entry.cwd]), [['38460857792752130', '/tmp/ws']]);
  // A top-level read would look exactly like "every session disappeared" (probe 20).
  const topLevelOnly = parseSessionListing(JSON.stringify({ type: 'result', sessions: [sessionRow('38460857792752130')] }));
  assert.equal(topLevelOnly.complete, false);
});

test('an incomplete listing is never evidence that a session is gone', () => {
  for (const body of [
    listBody([sessionRow('38460857792752130')], { next_cursor: 'eyJzY29wZSI6ImFsbC…' }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: { type: 'session_list', sessions: [] } }),
    JSON.stringify({ type: 'result', is_error: false, result: { type: 'session_list' } }),
    JSON.stringify({ type: 'result', is_error: false, result: { type: 'text', content: 'nope' } }),
    'not json at all',
    listBody([{ session_id: 'ses_not-a-doubao-id' }])
  ]) {
    const listing = parseSessionListing(body);
    assert.equal(listing.complete, false, body);
  }
});

test('a failure is classified by numeric code first, then by the interruption message', () => {
  const gone = classifyDoubaoRun(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['数据不存在（错误码 712017001）'] }), 1);
  assert.equal(gone.verdict, 'session-missing');
  assert.deepEqual(gone.codes, ['712017001']);
  assert.equal(gone.sessionId, null, 'a gone id never echoes a session id');

  const deleted = classifyDoubaoRun(JSON.stringify({ subtype: 'error_during_execution', is_error: true, errors: ['违反约束条件（错误码 712017004）'] }), 1);
  assert.equal(deleted.verdict, 'session-missing');

  const preempted = classifyDoubaoRun(JSON.stringify({ subtype: 'error_during_execution', is_error: true, errors: ['The response was interrupted and is incomplete.'] }), 1);
  assert.equal(preempted.verdict, 'preempted');

  // No code, no interruption message: side effects unknown, so the record must not auto-retry (§3.2.1).
  const unknown = classifyDoubaoRun(JSON.stringify({ subtype: 'error_during_execution', is_error: true, errors: ['something new the CLI grew'] }), 1);
  assert.equal(unknown.verdict, 'unverified');
});

test('success, degradation and forward compatibility follow the verdict matrix', () => {
  assert.equal(classifyDoubaoRun(envelope(), 0).verdict, 'success');
  const degraded = classifyDoubaoRun(envelope({ permission_denials: [{ prompt: 'rm -rf refused' }] }), 0);
  assert.equal(degraded.verdict, 'degraded');
  assert.deepEqual(degraded.denials, ['rm -rf refused']);
  const content = classifyDoubaoRun(envelope({ result: { type: 'text', content: 'MAGIC-WORKER-4471' } }), 0);
  assert.equal(content.content, 'MAGIC-WORKER-4471', 'result is an object, not a string');
  assert.equal(classifyDoubaoRun(envelope({ subtype: 'partial' }), 0).verdict, 'unverified', 'an unknown subtype is not success');
  assert.equal(classifyDoubaoRun(envelope(), 3).verdict, 'unverified', 'a bad exit with a success-shaped envelope disagrees with itself');
  assert.equal(classifyDoubaoRun('<html>', 0).verdict, 'unverified');
  assert.equal(classifyDoubaoRun('', 124, true).verdict, 'unverified', 'a killed child has no envelope');
});

test('codes are extracted numerically, never matched against the Chinese prose', () => {
  assert.deepEqual(extractCodes(['数据不存在（错误码 712017001）']), ['712017001']);
  assert.deepEqual(extractCodes(['错误码 712017004']), ['712017004']);
  assert.deepEqual(extractCodes(['数据不存在（错误码 712017001）', 'again 712017001']), ['712017001'], 'deduplicated');
  assert.deepEqual(extractCodes(['数据不存在（错误码提示）']), [], 'prose without a number yields no code');
});

test('spawn sends the brief on stdin and captures the new session id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'doubao-spawn-'));
  try {
    const binary = await fakeDoubao(root);
    await writeFile(join(root, 'list.json'), listBody([]));
    await writeFile(join(root, 'envelope.json'), envelope());
    const outcome = await dispatchDoubao({ message: 'BRIEF-MARKER-9911', workspaceDir: root, binary, timeoutMs: 10_000 });
    assert.equal(outcome.mode, 'spawn');
    assert.equal(outcome.verdict, 'success');
    assert.equal(outcome.result?.sessionId, '38460857792752130');
    assert.ok(!outcome.command.includes('--resume'), 'a first dispatch must not resume anything');
    assert.ok(outcome.command.includes('-p') && outcome.command.includes('-'));
    assert.match(await readFile(join(root, 'stdin.txt'), 'utf8'), /BRIEF-MARKER-9911/, 'the brief arrived on stdin');
    assert.doesNotMatch(outcome.command.join(' '), /BRIEF-MARKER-9911/, 'and never in argv');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a resume whose id is absent from a complete listing is refused before it runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'doubao-missing-'));
  try {
    const binary = await fakeDoubao(root);
    await writeFile(join(root, 'list.json'), listBody([sessionRow('11111111111111111')]));
    await writeFile(join(root, 'envelope.json'), envelope());
    await assert.rejects(dispatchDoubao({ message: 'x', workspaceDir: root, sessionId: '22222222222222222', binary, timeoutMs: 10_000 }), SessionMissingError);
    const calls = await readFile(join(root, 'calls.log'), 'utf8');
    assert.match(calls, /--list/);
    assert.doesNotMatch(calls, /--resume/, 'a missing id must not reach a resume call');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an unreadable listing defers the tick instead of judging the session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'doubao-defer-'));
  try {
    const binary = await fakeDoubao(root);
    await writeFile(join(root, 'list.json'), '{"result":{"type":"session_list","sessions":[{"session_id":"38460857792752130"}],"next_cursor":"more"}');
    await assert.rejects(dispatchDoubao({ message: 'x', workspaceDir: root, sessionId: '38460857792752130', binary, timeoutMs: 10_000 }), DoubaoListingDeferred);
    const calls = await readFile(join(root, 'calls.log'), 'utf8');
    assert.doesNotMatch(calls, /--resume/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a resume that answers from another session is reported, not accepted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'doubao-confused-'));
  try {
    const binary = await fakeDoubao(root);
    await writeFile(join(root, 'list.json'), listBody([sessionRow('38460857792752130')]));
    await writeFile(join(root, 'envelope.json'), envelope({ session_id: '99999999999999999' }));
    const outcome = await dispatchDoubao({ message: 'x', workspaceDir: root, sessionId: '38460857792752130', binary, timeoutMs: 10_000 });
    assert.equal(outcome.mode, 'resume');
    assert.equal(outcome.verdict, 'unverified');
    assert.match(outcome.result?.reason ?? '', /SESSION_CONFUSED/);
    assert.match(await readFile(join(root, 'calls.log'), 'utf8'), /--resume 38460857792752130/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('dry-run reports the decision and touches nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'doubao-dry-'));
  try {
    const binary = await fakeDoubao(root);
    await writeFile(join(root, 'list.json'), listBody([sessionRow('38460857792752130')]));
    const outcome = await dispatchDoubao({ message: 'x', workspaceDir: root, sessionId: '38460857792752130', binary, dryRun: true, timeoutMs: 10_000 });
    assert.equal(outcome.executed, false);
    assert.equal(outcome.verdict, 'dry-run');
    await assert.rejects(readFile(join(root, 'stdin.txt')), 'no brief was sent');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the brief names the role files and every skill it may need', () => {
  const brief = doubaoBrief({ projectId: 'P-NIN-22', message: 'NEW-ISSUE P-NIN-22', kind: 'new-issue', issueId: 'NIN-537' });
  assert.match(brief, /NEW-ISSUE P-NIN-22 \(issue NIN-537\)/);
  for (const path of ['~/.project-coordinator/WORKER.md', '~/.project-coordinator/COORDINATOR.md', '~/.agents/skills/pc-check-progress/SKILL.md', '~/.agents/skills/pc-feedback/SKILL.md']) {
    assert.ok(brief.includes(path), path);
  }
});

test('the plan carries -C and the permission profile, and only resumes when an id is given', () => {
  const spawn = planDoubaoDispatch({ message: 'x', workspaceDir: '/w' });
  assert.deepEqual(spawn.command.slice(0, 2), ['doubao', '-C']);
  assert.ok(spawn.command.includes('always_allow'));
  assert.ok(spawn.command.includes('--output-format') && spawn.command.includes('json'));
  const resume = planDoubaoDispatch({ message: 'x', workspaceDir: '/w', sessionId: '38460857792752130', binary: '/opt/homebrew/bin/doubao' });
  assert.deepEqual(resume.command.slice(0, 4), ['/opt/homebrew/bin/doubao', '--resume', '38460857792752130', '-C']);
});

test('the chat is named after the card, inside the CLI\'s 20-character ceiling', () => {
  assert.deepEqual(planChatRename({ sessionId: '38461022613229314', title: 'NIN-564 lock' }), ['doubao', 'rename', '38461022613229314', 'NIN-564 lock']);
  // Measured on 2.39.1: `doubao rename` rejects more than 20 characters (`invalid_arguments`, exit 2), counting
  // characters — a 20-character Chinese name is accepted, a 21-character one is not.
  assert.equal(CHAT_NAME_LIMIT, 20);
  assert.equal(chatNameFor('NIN-564', 'lock'), 'NIN-564 lock');
  assert.equal(chatNameFor('NIN-564', null), 'NIN-564', 'no card title, the identifier alone');
  assert.equal(chatNameFor('NIN-564', '   '), 'NIN-564');
  assert.equal([...chatNameFor('NIN-564', 'x'.repeat(200))].length, CHAT_NAME_LIMIT, 'never longer than the ceiling');
  assert.equal(chatNameFor('NIN-564', 'two\nlines\tand  spaces').includes('\n'), false, 'one line');
  // A code point is the unit, so an emoji is either kept whole or dropped whole.
  const emoji = chatNameFor('NIN-564', '😀'.repeat(30));
  assert.equal([...emoji].length, CHAT_NAME_LIMIT);
  assert.doesNotMatch(emoji, /\uFFFD/);
});
