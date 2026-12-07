#!/usr/bin/env node
/**
 * A/B harness for the status-policy change (NIN-413).
 *
 * Runs two *built* copies of the watcher (each one's `dist/`) against the same fixture and the same
 * timeline of Linear states, and prints what each one dispatched per tick. Nothing is stubbed inside the
 * watcher itself: both runs import the real `poll()` from their own build, and the only fakes are the
 * `linear` / `opencode` binaries on PATH.
 *
 * Usage:
 *   node scripts/ab-status-policy.mjs --old /path/to/0.1.3/dist --new ./dist
 *
 * Exit code 1 when the two runs produce the same dispatch log, i.e. when the change proves nothing.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PROJECT_ID = 'P-NIN-22';
const CARD = 'NIN-402';

/** The NIN-402 timeline, verbatim: a done card gets a human correction and is rejected afterwards. */
const TIMELINE = [
  { label: 'Backlog, no comment', status: 'Backlog', comments: [] },
  { label: 'InProgress + human comment', status: 'InProgress', comments: [['c0', 'human', 'start here']] },
  { label: 'ReadyForReview + own delivery note', status: 'ReadyForReview', comments: [['c0', 'human', 'start here'], ['c1', 'viewer', 'delivery note']] },
  { label: 'ReviewRejected + human correction', status: 'ReviewRejected', comments: [['c0', 'human', 'start here'], ['c1', 'viewer', 'delivery note'], ['c2', 'human', 'I meant the global config, not project level']] },
  { label: 'ReviewRejected, nothing changed', status: 'ReviewRejected', comments: [['c0', 'human', 'start here'], ['c1', 'viewer', 'delivery note'], ['c2', 'human', 'I meant the global config, not project level']] },
  { label: 'Backlog again (re-open)', status: 'Backlog', comments: [['c0', 'human', 'start here'], ['c1', 'viewer', 'delivery note'], ['c2', 'human', 'I meant the global config, not project level']] },
  { label: 'Done + human comment', status: 'Done', comments: [['c0', 'human', 'start here'], ['c1', 'viewer', 'delivery note'], ['c2', 'human', 'I meant the global config, not project level'], ['c3', 'human', 'typo in the title']] }
];

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

function issueRecord(status) {
  return {
    id: CARD, uuid: CARD, identifier: CARD, title: 'Change opencode model',
    createdAt: '2026-12-06T01:00:00Z', status,
    statusType: { Backlog: 'backlog', InProgress: 'started', ReadyForReview: 'started', ReviewRejected: 'unstarted', Done: 'completed' }[status] ?? 'unstarted',
    projectId: PROJECT_ID, project: 'P'
  };
}

async function fixture(root, status, comments) {
  const project = join(root, 'project');
  const bin = join(root, 'bin');
  const issuesPath = join(root, 'issues.json');
  const commentsPath = join(root, 'comments.json');
  await mkdir(join(project, '.linear'), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(project, '.linear', 'auth.json'), '{}');
  await writeFile(issuesPath, JSON.stringify([issueRecord(status)]));
  await writeFile(commentsPath, JSON.stringify({
    [CARD]: comments.map(([id, author, body], index) => ({
      id, body, createdAt: `2026-12-06T0${index + 1}:00:00Z`, author: { id: author === 'viewer' ? 'viewer' : 'human' }
    }))
  }));
  await writeFile(join(root, 'agent-registry.json'), JSON.stringify({
    version: 1, workspace: root,
    agents: [{ projectId: PROJECT_ID, issueIds: [], sessionId: 'ses_worker', status: 'idle', updatedAt: '2026-01-01T00:00:00Z' }]
  }));
  await writeFile(join(bin, 'linear'), `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
const read = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };
if (a[0] === 'auth' && a[1] === 'whoami') console.log(JSON.stringify({ ok: true, data: { account: { id: 'viewer', name: 'V' }, workspace: { id: 'ws', name: 'W', urlKey: 'nineai' } } }));
else if (a[0] === 'me') console.log(JSON.stringify({ id: 'viewer' }));
else if (a[0] === 'issue') {
  // The fake must honour --status exactly like the real CLI: the 0.1.3 blindness being measured *is*
  // the status filter, so a fake that returned everything would hide the very difference under test.
  const all = read(${JSON.stringify(issuesPath)}, []);
  const at = a.indexOf('--status');
  const issues = at === -1 ? all : all.filter((issue) => issue.status === a[at + 1]);
  console.log(JSON.stringify({ issues, pageInfo: { hasNextPage: false } }));
}
else if (a[0] === 'comment') {
  const issue = a[a.indexOf('--issue') + 1];
  console.log(JSON.stringify({ comments: read(${JSON.stringify(commentsPath)}, {})[issue] ?? [] }));
} else console.log('{}');
`, { mode: 0o700 });
  await writeFile(join(bin, 'opencode'), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'session' && a[1] === 'list') { console.log(JSON.stringify([{ id: 'ses_worker' }])); process.exit(0); }
require('node:fs').appendFileSync(${JSON.stringify(join(root, 'dispatch.log'))}, JSON.stringify(a) + '\\n');
`, { mode: 0o700 });
  await chmod(join(bin, 'linear'), 0o700);
  await chmod(join(bin, 'opencode'), 0o700);
  return {
    project,
    bin,
    issuesPath,
    commentsPath,
    logPath: join(root, 'dispatch.log'),
    statePath: join(root, 'state.json'),
    lockPath: join(root, 'watch.lock')
  };
}

async function run(buildDir) {
  const { poll } = await import(pathToFileURL(join(buildDir, 'watcher.js')).href);
  const root = await mkdtemp(join(tmpdir(), 'adpc-ab-'));
  const oldPath = process.env.PATH;
  const steps = [];
  try {
    const first = await fixture(root, TIMELINE[0].status, TIMELINE[0].comments);
    process.env.PATH = `${first.bin}:${oldPath}`;
    let seen = 0;
    for (const step of TIMELINE) {
      await writeFile(first.issuesPath, JSON.stringify([issueRecord(step.status)]));
      await writeFile(first.commentsPath, JSON.stringify({
        [CARD]: step.comments.map(([id, author, body], index) => ({
          id, body, createdAt: `2026-12-06T0${index + 1}:00:00Z`, author: { id: author === 'viewer' ? 'viewer' : 'human' }
        }))
      }));
      const result = await poll({
        projectDir: first.project, workspaceDir: root, statePath: first.statePath,
        lockPath: first.lockPath, monitorConfigPath: join(root, 'missing-config.json'),
        projectId: PROJECT_ID, dryRun: false
      });
      const raw = await readFile(first.logPath, 'utf8').catch(() => '');
      const lines = raw.trim().split('\n').filter(Boolean).slice(seen);
      seen += lines.length;
      const messages = lines.map((line) => { try { const argv = JSON.parse(line); return argv[argv.length - 1]; } catch { return line; } });
      steps.push({ label: step.label, status: step.status, dispatches: result.dispatches, messages });
    }
    const state = JSON.parse(await readFile(first.statePath, 'utf8'));
    return { steps, state };
  } finally {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
  }
}

function messageKind(message) {
  return String(message ?? '').split(' ')[0];
}

async function main() {
  const oldDir = resolve(arg('--old', ''));
  const newDir = resolve(arg('--new', './dist'));
  const before = await run(oldDir);
  const after = await run(newDir);

  const rows = TIMELINE.map((step, index) => {
    const a = before.steps[index]?.messages ?? [];
    const b = after.steps[index]?.messages ?? [];
    return `| ${step.label} | ${a.length ? a.join(', ') : '—'} | ${b.length ? b.join(', ') : '—'} | ${a.length === b.length ? (a.join() === b.join() ? 'same' : 'changed') : (b.length ? '**fixed**' : '**regressed**')} |`;
  });

  const totalBefore = before.steps.reduce((sum, step) => sum + step.messages.length, 0);
  const totalAfter = after.steps.reduce((sum, step) => sum + step.messages.length, 0);

  console.log('| tick | 0.1.3 (before) | this branch (after) | verdict |');
  console.log('| --- | --- | --- | --- |');
  for (const row of rows) console.log(row);
  console.log('');
  console.log(`total dispatches: before=${totalBefore} after=${totalAfter}`);
  console.log(`before kinds: ${JSON.stringify(before.steps.flatMap((step) => step.messages.map(messageKind)))}`);
  console.log(`after  kinds: ${JSON.stringify(after.steps.flatMap((step) => step.messages.map(messageKind)))}`);
  console.log(`before state.backlogDispatched=${JSON.stringify(before.state.backlogDispatched ?? null)}`);
  console.log(`after  state.backlogDispatched=${JSON.stringify(after.state.backlogDispatched ?? null)}`);

  const sameLog = JSON.stringify(before.steps.map((step) => step.messages)) === JSON.stringify(after.steps.map((step) => step.messages));
  if (sameLog) {
    console.error('ab-status-policy: the two builds behaved identically; this proves nothing');
    process.exitCode = 1;
  }
}

await main();
