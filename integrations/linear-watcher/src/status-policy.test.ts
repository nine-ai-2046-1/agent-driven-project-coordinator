import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { poll } from './watcher.js';
import { emptyState } from './validate.js';

/**
 * These tests exist to pin the NIN-413 behaviour: every status a PM or team lead would actually use must
 * have a defined meaning, and the two states that used to be dead ends (`ReviewRejected`, and a card that
 * came back to `Backlog`) must produce exactly one dispatch each.
 *
 * The fixture is *stateful on purpose*: `issues.json` and `comments.json` are read by the fake `linear` on
 * every call, so a test can move a card and run a second tick without rebuilding the world.
 */

interface Issue { identifier: string; status: string; statusType?: string; createdAt?: string; title?: string; projectId?: string;
  /** Defaults to the viewer: the `--assignee me` listing is what most tests model. */
  assigneeId?: string;
  /** Set to `'viewer'` to make the fake `linear` answer `--creator me` with this card. */
  creatorId?: string }
interface Comment { id: string; body: string; createdAt: string; author: { id: string } }

interface Fixture {
  root: string;
  project: string;
  options: Parameters<typeof poll>[0];
  dispatchLog: () => Promise<string>;
  setIssues: (issues: Issue[]) => Promise<void>;
  setComments: (comments: Record<string, Comment[]>) => Promise<void>;
  readState: () => Promise<Record<string, unknown>>;
  writeState: (state: unknown) => Promise<void>;
}

async function fixture(initial: { issues: Issue[]; comments?: Record<string, Comment[]> }): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'watcher-policy-'));
  const project = join(root, 'project');
  const bin = join(root, 'bin');
  const issuesPath = join(root, 'issues.json');
  const commentsPath = join(root, 'comments.json');
  const log = join(root, 'dispatch.log');
  const statePath = join(root, 'state.json');
  await mkdir(join(project, '.linear'), { recursive: true });
  await mkdir(bin);
  await writeFile(join(project, '.linear', 'auth.json'), '{}');
  await writeFile(issuesPath, JSON.stringify(initial.issues.map(normalize)));
  await writeFile(commentsPath, JSON.stringify(initial.comments ?? {}));
  await writeFile(join(root, 'agent-registry.json'), JSON.stringify({
    version: 1, workspace: root,
    agents: [{ projectId: 'P-NIN-22', issueIds: [], sessionId: 'ses_worker', status: 'idle', updatedAt: '2026-01-01T00:00:00Z' }]
  }));
  const linear = `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
const read = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };
if (a[0] === 'auth' && a[1] === 'whoami') console.log(JSON.stringify({ ok: true, data: { account: { id: 'viewer', name: 'V' }, workspace: { id: 'ws', name: 'W', urlKey: 'nineai' } } }));
else if (a[0] === 'issue') {
  if (process.env.FAKE_LINEAR_FAIL_CREATOR && a.includes('--creator')) { console.error('boom: creator listing down'); process.exit(1); }
  let list = read(${JSON.stringify(issuesPath)}, []);
  // The two real listings the watcher makes: --assignee me and --creator me. Honouring both lets a test
  // put the viewer on either side of a hand-off card.
  if (a.includes('--creator')) list = list.filter((i) => i.creatorId === 'viewer');
  if (a.includes('--assignee')) list = list.filter((i) => (i.assigneeId === undefined ? 'viewer' : i.assigneeId) === 'viewer');
  console.log(JSON.stringify({ issues: list, pageInfo: { hasNextPage: false } }));
}
else if (a[0] === 'comment') {
  const issue = a[a.indexOf('--issue') + 1];
  console.log(JSON.stringify({ comments: read(${JSON.stringify(commentsPath)}, {})[issue] ?? [] }));
} else console.log('{}');
`;
  const opencode = `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'session' && a[1] === 'list') { console.log(JSON.stringify([{ id: 'ses_worker' }])); process.exit(0); }
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
`;
  await writeFile(join(bin, 'linear'), linear, { mode: 0o700 });
  await writeFile(join(bin, 'opencode'), opencode, { mode: 0o700 });
  await chmod(join(bin, 'linear'), 0o700);
  await chmod(join(bin, 'opencode'), 0o700);
  return {
    root, project,
    options: { projectDir: project, workspaceDir: root, statePath, lockPath: join(root, 'watch.lock'), monitorConfigPath: join(root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false },
    dispatchLog: async () => readFile(log, 'utf8').catch(() => ''),
    setIssues: async (issues) => writeFile(issuesPath, JSON.stringify(issues.map(normalize))),
    setComments: async (comments) => writeFile(commentsPath, JSON.stringify(comments)),
    readState: async () => JSON.parse(await readFile(statePath, 'utf8')),
    writeState: async (state) => writeFile(statePath, JSON.stringify(state))
  };
}

function normalize(issue: Issue): Record<string, unknown> {
  return {
    id: issue.identifier, uuid: issue.identifier, identifier: issue.identifier,
    title: issue.title ?? issue.identifier, createdAt: issue.createdAt ?? '2026-01-01T00:00:00Z',
    status: issue.status, statusType: issue.statusType ?? 'unstarted',
    projectId: issue.projectId ?? 'P-NIN-22', project: issue.projectId === '' ? '' : 'P',
    // Only sent when a test wants a card that is not the viewer's: absent means "assigned to me", which is
    // how the `--assignee me` listing reads on the wire.
    ...(issue.assigneeId === undefined ? {} : { assigneeId: issue.assigneeId }),
    ...(issue.creatorId === undefined ? {} : { creatorId: issue.creatorId })
  };
}

const human = (id: string, body: string): Comment => ({ id, body, createdAt: '2026-12-07T00:00:00Z', author: { id: 'human' } });
const count = (log: string, pattern: RegExp): number => (log.match(pattern) ?? []).length;

async function withPath<T>(f: Fixture, run: () => Promise<T>): Promise<T> {
  const old = process.env.PATH;
  process.env.PATH = `${join(f.root, 'bin')}:${old}`;
  try { return await run(); } finally { process.env.PATH = old; await rm(f.root, { recursive: true, force: true }); }
}

test('ReviewRejected + comment dispatches REVISION exactly once (the NIN-402 dead end)', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-402', status: 'ReviewRejected' }],
    comments: { 'NIN-402': [human('c1', '我意思係整個 opencode 都會用到個新嘅模型')] }
  });
  await withPath(f, async () => {
    const first = await poll(f.options);
    assert.equal(first.dispatches, 1, 'a rejected card with a human comment is work, not a dead end');
    assert.match(await f.dispatchLog(), /REVISION NIN-402/);
    const saved = await f.readState();
    assert.equal((saved['processedComments'] as Record<string, string>)['NIN-402'], 'c1', 'the rejection comment is consumed');
    assert.equal((saved['lastSeenStatus'] as Record<string, string>)['NIN-402'], 'ReviewRejected');

    const second = await poll(f.options);
    assert.equal(second.dispatches, 0, 'the same rejection must not be delivered twice');
    assert.equal(count(await f.dispatchLog(), /REVISION NIN-402/g), 1);
  });
});

test('ReadyForReview alone stays silent: the reviewer must not be spammed by every finished card', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-500', status: 'ReadyForReview' }],
    // The worker's own completion note is authored by the viewer and is therefore never an instruction.
    comments: { 'NIN-500': [human('c1', 'done'), { id: 'c2', body: 'delivery note', createdAt: '2026-12-07T00:00:01Z', author: { id: 'viewer' } }] }
  });
  await withPath(f, async () => {
    const result = await poll(f.options);
    assert.equal(result.dispatches, 0);
    assert.equal(await f.dispatchLog(), '');
  });
});

test('a human comment on ReadyForReview is a note to humans, not work; Done is inert too (0.1.5)', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-501', status: 'ReadyForReview' }, { identifier: 'NIN-502', status: 'Done' }],
    comments: { 'NIN-501': [human('c1', 'LGTM 睇過 OK')], 'NIN-502': [human('c2', 'typo in the title')] }
  });
  await withPath(f, async () => {
    const result = await poll(f.options);
    assert.equal(result.dispatches, 0, 'a comment is not an instruction until the card is actually moved back');
    const log = await f.dispatchLog();
    assert.doesNotMatch(log, /NIN-501/, 'LGTM must not spin the worker up again');
    assert.doesNotMatch(log, /NIN-502/, 'a closed card must never become a work ticket');
  });
});

test('entering ReviewRejected dispatches even without a comment (the rejection itself is the instruction)', async () => {
  const f = await fixture({ issues: [{ identifier: 'NIN-503', status: 'ReadyForReview' }] });
  await withPath(f, async () => {
    assert.equal((await poll(f.options)).dispatches, 0);
    await f.setIssues([{ identifier: 'NIN-503', status: 'ReviewRejected' }]);
    assert.equal((await poll(f.options)).dispatches, 1);
    assert.match(await f.dispatchLog(), /REVISION NIN-503/);
    assert.equal((await poll(f.options)).dispatches, 0, 'the transition is observed once, not on every tick');
  });
});

test('rejected -> Backlog re-queues the card, while a card that never left Backlog is not re-run (G3)', async () => {
  const f = await fixture({ issues: [{ identifier: 'NIN-504', status: 'Backlog' }] });
  await withPath(f, async () => {
    assert.equal((await poll(f.options)).dispatches, 1);
    await f.setIssues([{ identifier: 'NIN-504', status: 'Backlog' }]);
    assert.equal((await poll(f.options)).dispatches, 0, 'sitting in Backlog is not a new instruction');

    await f.setIssues([{ identifier: 'NIN-504', status: 'InProgress' }]);
    await poll(f.options);
    await f.setIssues([{ identifier: 'NIN-504', status: 'ReviewRejected' }]);
    assert.equal((await poll(f.options)).dispatches, 1, 'rejection is dispatched');
    await f.setIssues([{ identifier: 'NIN-504', status: 'Backlog' }]);
    assert.equal((await poll(f.options)).dispatches, 1, 'putting it back in Backlog queues it again');
    const log = await f.dispatchLog();
    assert.equal(count(log, /NEW-ISSUE P-NIN-22/g), 2, 'the reopen is a second queue event, not a silent burn');
  });
});

test('a queued card that leaves Backlog is pruned instead of being dispatched later (cancel works)', async () => {
  const f = await fixture({ issues: [{ identifier: 'NIN-505', status: 'Backlog' }] });
  await withPath(f, async () => {
    await f.writeState({ ...emptyState(), pendingNewIssues: { 'P-NIN-22': ['NIN-505'] } });
    await f.setIssues([{ identifier: 'NIN-505', status: 'Todo' }]);
    const result = await poll(f.options);
    assert.equal(result.dispatches, 0);
    assert.equal(result.queued, 0, 'the queue is rebuilt from the live snapshot every tick');
    assert.equal(await f.dispatchLog(), '');
  });
});

test('upgrading from 0.1.3 seeds the new queue gate, so the whole Backlog is not re-dispatched once', async () => {
  const f = await fixture({ issues: [{ identifier: 'NIN-506', status: 'Backlog' }] });
  await withPath(f, async () => {
    // Exactly the 0.1.3 state shape: dispatchedNewIssues populated, backlogDispatched/lastSeenStatus absent.
    await f.writeState({ version: 1, processedComments: {}, pendingNewIssues: {}, dispatchedNewIssues: ['NIN-506'], observedBusyCounts: {} });
    const result = await poll(f.options);
    assert.equal(result.dispatches, 0, 'an upgrade must not re-run work that was already delivered');
    assert.equal(await f.dispatchLog(), '');
  });
});

/**
 * The "lazy" path a PM actually uses by hand: read the delivery, write what is wrong as a comment, and drag
 * the card from ReadyForReview back to InProgress. It worked on 0.1.3 and it must keep working — the
 * ReviewRejected route is the formal one, not a replacement.
 */
test('comment + flip ReadyForReview to InProgress is still exactly one FEEDBACK', async () => {
  const f = await fixture({ issues: [{ identifier: 'NIN-600', status: 'ReadyForReview' }] });
  await withPath(f, async () => {
    await f.setComments({ 'NIN-600': [human('c1', '仲有 VM 個 case 未 cover，補埋')] });
    await f.setIssues([{ identifier: 'NIN-600', status: 'InProgress', statusType: 'started' }]);
    const result = await poll(f.options);
    assert.equal(result.dispatches, 1, 'a human note plus a move to InProgress is work, not a dead end');
    assert.equal(count(await f.dispatchLog(), /FEEDBACK NIN-600/g), 1);
  });
});

test('a note left on ReadyForReview waits for the flip, then delivers exactly once (0.1.5)', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-601', status: 'ReadyForReview' }],
    comments: { 'NIN-601': [human('c1', '個 sorting 仲係錯，再改')] }
  });
  await withPath(f, async () => {
    const first = await poll(f.options);
    assert.equal(first.dispatches, 0, 'the note alone is not an instruction: ReadyForReview is a reading zone');
    await f.setIssues([{ identifier: 'NIN-601', status: 'InProgress', statusType: 'started' }]);
    const second = await poll(f.options);
    assert.equal(second.dispatches, 1, 'the flip turns the pending note into work');
    await poll(f.options);
    assert.equal(count(await f.dispatchLog(), /FEEDBACK NIN-601/g), 1, 'and only once');
  });
});

test('moving a card to InProgress with no note is not an instruction', async () => {
  const f = await fixture({ issues: [{ identifier: 'NIN-602', status: 'ReadyForReview' }] });
  await withPath(f, async () => {
    await f.setIssues([{ identifier: 'NIN-602', status: 'InProgress', statusType: 'started' }]);
    const result = await poll(f.options);
    assert.equal(result.dispatches, 0, 'only a human note or a rejection starts work; a status drag alone does not');
  });
});

test('one projectless card does not stop the tick: the others still dispatch, and the card is named', async () => {
  const f = await fixture({
    issues: [
      { identifier: 'NIN-900', status: 'Backlog', createdAt: '2026-01-01T00:00:00Z', projectId: '' },
      { identifier: 'NIN-901', status: 'Backlog', createdAt: '2026-01-02T00:00:00Z' }
    ]
  });
  await withPath(f, async () => {
    const logged: string[] = [];
    const realError = console.error;
    console.error = (message?: unknown) => { logged.push(String(message)); };
    try {
      const result = await poll(f.options);
      assert.equal(result.dispatches, 1, 'the card with a project is still dispatched');
    } finally { console.error = realError; }
    assert.match(await f.dispatchLog(), /NEW-ISSUE P-NIN-22/, 'the card that has a project is the one dispatched');
    // The skipped card never enters a queue, so it cannot be dispatched on a later tick either.
    const saved = await f.readState();
    assert.deepEqual((saved['pendingNewIssues'] as Record<string, string[]>)['P-NIN-22'], []);
    const line = logged.find((entry) => entry.includes('ISSUE_NO_PROJECT'));
    assert.ok(line !== undefined, 'the skipped card is reported, not silently dropped');
    assert.match(line, /ISSUE_NO_PROJECT NIN-900/);
    assert.match(line, /linear issue project set/, 'the report says how to fix it');
  });
});

test('a projectless card never sits in a queue, not even a fake empty-project one', async () => {
  const f = await fixture({
    issues: [
      { identifier: 'NIN-900', status: 'Backlog', createdAt: '2026-01-01T00:00:00Z', projectId: '' },
      { identifier: 'NIN-901', status: 'Backlog', createdAt: '2026-01-02T00:00:00Z' }
    ]
  });
  await withPath(f, async () => {
    const logged: string[] = [];
    const realError = console.error;
    console.error = (message?: unknown) => { logged.push(String(message)); };
    try { await poll(f.options); } finally { console.error = realError; }
    const saved = await f.readState();
    const pending = saved['pendingNewIssues'] as Record<string, string[]>;
    // The empty key is what a projectless card *would* look like if it were queued at all: pin its absence, not just
    // the good card's queue, or a regression could queue it under `''` and the dispatch path would find it.
    assert.equal(Object.hasOwn(pending, ''), false, 'no empty project key is created');
    assert.deepEqual(pending['P-NIN-22'], [], 'the good card was dispatched, so its queue is empty again');
    for (const queue of Object.values(pending)) assert.equal(queue.includes('NIN-900'), false, 'the stray card is in no queue');
    assert.equal(logged.filter((line) => line.includes('ISSUE_NO_PROJECT')).length, 1);
  });
});

test('a card that loses its project after being queued is dropped from the queue, not dispatched from it', async () => {
  const f = await fixture({
    issues: [
      { identifier: 'NIN-901', status: 'Backlog', createdAt: '2026-01-01T00:00:00Z' },
      { identifier: 'NIN-902', status: 'Backlog', createdAt: '2026-01-02T00:00:00Z' }
    ]
  });
  await withPath(f, async () => {
    const first = await poll(f.options);
    assert.equal(first.dispatches, 1, 'one card per tick, so NIN-902 stays queued');
    assert.equal(count(await f.dispatchLog(), /NEW-ISSUE/g), 1);
    let saved = await f.readState();
    assert.deepEqual((saved['pendingNewIssues'] as Record<string, string[]>)['P-NIN-22'], ['NIN-902'], 'the second card is waiting its turn');

    // The card loses its project between ticks. Its queue entry was built from a listing that said otherwise, and the
    // stale path re-dispatches from a fallback record, so the entry has to go with the project.
    await f.setIssues([
      { identifier: 'NIN-901', status: 'InProgress', createdAt: '2026-01-01T00:00:00Z' },
      { identifier: 'NIN-902', status: 'Backlog', createdAt: '2026-01-02T00:00:00Z', projectId: '' }
    ]);
    const second = await poll(f.options);
    assert.equal(second.dispatches, 0, 'a card with no project is not work the queue can hand out');
    assert.equal(count(await f.dispatchLog(), /NEW-ISSUE/g), 1, 'no second NEW-ISSUE is run');
    saved = await f.readState();
    assert.deepEqual((saved['pendingNewIssues'] as Record<string, string[]>)['P-NIN-22'], [], 'the stale entry is dropped');
  });
});

test('ISSUE_NO_PROJECT is announced once per change, and again only if the set really changes', async () => {
  const f = await fixture({ issues: [{ identifier: 'NIN-900', status: 'Backlog', createdAt: '2026-01-01T00:00:00Z', projectId: '' }] });
  await withPath(f, async () => {
    const tick = async () => {
      const logged: string[] = [];
      const realError = console.error;
      console.error = (message?: unknown) => { logged.push(String(message)); };
      try { await poll(f.options); } finally { console.error = realError; }
      return logged.filter((line) => line.includes('ISSUE_NO_PROJECT'));
    };
    assert.equal((await tick()).length, 1, 'the first sighting is announced');
    assert.equal((await tick()).length, 0, 'the same card on the next tick is not a new fact');
    assert.deepEqual((await f.readState())['projectlessReported'], ['NIN-900']);

    // Fixed: the note is cleared, so a later breakage is announced again rather than staying silent for ever.
    await f.setIssues([{ identifier: 'NIN-900', status: 'Backlog', createdAt: '2026-01-01T00:00:00Z' }]);
    assert.equal((await tick()).length, 0);
    assert.equal(Object.hasOwn(await f.readState(), 'projectlessReported'), false);

    await f.setIssues([{ identifier: 'NIN-900', status: 'Backlog', createdAt: '2026-01-01T00:00:00Z', projectId: '' }]);
    const again = await tick();
    assert.equal(again.length, 1, 'a card that breaks again is announced again');
    assert.match(again[0] ?? '', /ISSUE_NO_PROJECT NIN-900/);
  });
});

/**
 * The hand-off statuses (2026-12-17). Before this, `ReviewHaveFeedback` and `AssigneeHaveFeedback` were in
 * none of the three lists: a reviewer could write a page of instructions on NIN-563 / NIN-575 and no worker
 * was ever woken, while every other status in the same board behaved normally. The gate is not "is there a
 * comment" but "does this viewer owe the answer", because the same status means opposite things depending on
 * which end of the hand-off you are on.
 */
test('ReviewHaveFeedback on a card someone else filed wakes the assignee, once', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-563', status: 'ReviewHaveFeedback' }],
    comments: { 'NIN-563': [human('c1', '呢個 datetime 要再 check 下')] }
  });
  await withPath(f, async () => {
    const first = await poll(f.options);
    assert.equal(first.dispatches, 1, 'the reviewer wrote instructions; the assignee owns the answer');
    assert.match(await f.dispatchLog(), /FEEDBACK NIN-563/);
    assert.equal((await f.readState())['processedComments'] && ((await f.readState())['processedComments'] as Record<string, string>)['NIN-563'], 'c1');

    const second = await poll(f.options);
    assert.equal(second.dispatches, 0, 'the same comment is one instruction, not a heartbeat');
    assert.equal(count(await f.dispatchLog(), /FEEDBACK NIN-563/g), 1);
  });
});

test('ReviewHaveFeedback on a card the viewer filed and someone else holds stays silent: the assignee owes that answer', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-570', status: 'ReviewHaveFeedback', assigneeId: 'human', creatorId: 'viewer' }],
    comments: { 'NIN-570': [human('c1', 'accepted with a note')] }
  });
  await withPath(f, async () => {
    const result = await poll(f.options);
    assert.equal(result.dispatches, 0, 'someone else is holding the card; the feedback is addressed to them, not the filer');
    assert.equal(await f.dispatchLog(), '');
  });
});

test('AssigneeHaveFeedback on a card the viewer filed wakes the creator, even though it is not assigned to them', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-576', status: 'AssigneeHaveFeedback', assigneeId: 'human', creatorId: 'viewer' }],
    comments: { 'NIN-576': [human('c1', 'reviewed: two shoulds, details inside')] }
  });
  await withPath(f, async () => {
    const first = await poll(f.options);
    assert.equal(first.dispatches, 1, 'a reply to a request the viewer filed is the viewer\'s to read');
    assert.match(await f.dispatchLog(), /FEEDBACK NIN-576/);
    assert.equal((await poll(f.options)).dispatches, 0, 'and only once');

    // The card is not the viewer's work: it must never be queued as NEW-ISSUE, whatever its status becomes.
    await f.setIssues([{ identifier: 'NIN-576', status: 'Backlog', assigneeId: 'human', creatorId: 'viewer' }]);
    const after = await poll(f.options);
    assert.equal(after.dispatches, 0);
    assert.equal(after.queued, 0, 'a card assigned to a person is not the agent\'s queue item');
    assert.doesNotMatch(await f.dispatchLog(), /NEW-ISSUE/);
  });
});

test('AssigneeHaveFeedback on a card assigned to the viewer stays silent: that direction is the assignee path', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-571', status: 'AssigneeHaveFeedback' }],
    comments: { 'NIN-571': [human('c1', 'assignee wrote this')] }
  });
  await withPath(f, async () => {
    const result = await poll(f.options);
    assert.equal(result.dispatches, 0, 'the assignee already owns the card through ReviewHaveFeedback/InProgress');
    assert.equal(await f.dispatchLog(), '');
  });
});

test('ReviewAccepted is read like any feedback status: a comment there is still an instruction', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-574', status: 'ReviewAccepted' }],
    comments: { 'NIN-574': [human('c1', 'accepted — but move the doc section too')] }
  });
  await withPath(f, async () => {
    assert.equal((await poll(f.options)).dispatches, 1);
    assert.match(await f.dispatchLog(), /FEEDBACK NIN-574/);
  });
});

/**
 * The gate is one-sided (see `feedbackRoleAllows`): "the viewer is the assignee" / "the viewer filed it", not
 * "the viewer is on this side and not the other". The exclusive version went silent whenever the viewer had
 * filed the card *and* taken it, which is the same hole as the original NIN-563/575 bug — an outside reviewer
 * telling the card's owner to change something is exactly the instruction the gate exists to deliver.
 */
test('a card the viewer filed and took still hears an outside comment', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-577', status: 'ReviewHaveFeedback', creatorId: 'viewer' }],
    comments: { 'NIN-577': [human('c1', 'the second half is wrong, redo it')] }
  });
  await withPath(f, async () => {
    const result = await poll(f.options);
    assert.equal(result.dispatches, 1, 'the viewer holds the card; someone else wrote the instruction');
    assert.match(await f.dispatchLog(), /FEEDBACK NIN-577/);
    assert.equal((await poll(f.options)).dispatches, 0, 'and once per comment');
  });
});

test('a card the viewer filed and took is woken by AssigneeHaveFeedback too, exactly once', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-578', status: 'AssigneeHaveFeedback', creatorId: 'viewer' }],
    comments: { 'NIN-578': [human('c1', 'handing it back with questions')] }
  });
  await withPath(f, async () => {
    const result = await poll(f.options);
    assert.equal(result.dispatches, 1, 'both loops name this card; the assigned loop owns it');
    assert.equal(count(await f.dispatchLog(), /FEEDBACK NIN-578/g), 1);
  });
});

/**
 * The creator listing is a side channel. Before, it sat on the tick's critical path with no try/catch: a CLI
 * failure or the 20-page cap aborted everything, including the assigned loop that is the reason the watcher
 * runs. Degrading to "no creator side this tick" is the only failure mode it is allowed to have.
 */
test('a creator listing that fails does not take the assigned loop down with it', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-563', status: 'ReviewHaveFeedback' }],
    comments: { 'NIN-563': [human('c1', 'recheck the datetime')] }
  });
  await withPath(f, async () => {
    process.env.FAKE_LINEAR_FAIL_CREATOR = '1';
    try {
      assert.equal((await poll(f.options)).dispatches, 1, 'the assigned loop still runs');
      assert.match(await f.dispatchLog(), /FEEDBACK NIN-563/);
    } finally {
      delete process.env.FAKE_LINEAR_FAIL_CREATOR;
    }
  });
});

test('an authored card without a project is not dispatched on the creator side', async () => {
  const f = await fixture({
    issues: [{ identifier: 'NIN-579', status: 'AssigneeHaveFeedback', assigneeId: 'human', creatorId: 'viewer', projectId: '' }],
    comments: { 'NIN-579': [human('c1', 'no project, so nowhere to run')] }
  });
  await withPath(f, async () => {
    assert.equal((await poll(f.options)).dispatches, 0, 'nothing is queued per project, so there is nowhere to run it');
    assert.equal(await f.dispatchLog(), '');
  });
});
