import assert from 'node:assert/strict';
import test from 'node:test';
import { parseIssues, emptyState, parseArgs, parseDuration, parseRegistry, parseState } from './validate.js';
import { DEFAULT_STATUS_POLICY } from './types.js';

const defaults = { projectDir: '/project', workspaceDir: '/workspace', statePath: '/state.json', lockPath: '/lock', monitorConfigPath: '/missing-adpc-config.json', projectId: 'P-NIN-22' };

test('parses supported intervals and rejects invalid values', () => {
  assert.equal(parseDuration('5m'), 300_000);
  assert.equal(parseDuration('1d'), 86_400_000);
  for (const value of ['0m', '-1m', '5', 'abc', '31d']) assert.throws(() => parseDuration(value));
});

test('parses options without shell strings', () => {
  assert.deepEqual(parseArgs(['--every', '5m', '--dry-run', '--project-id', 'P-ENG-2'], defaults), {
    ...defaults, projectId: 'P-ENG-2', everyMs: 300_000, dryRun: true, statusPolicy: DEFAULT_STATUS_POLICY
  });
  assert.throws(() => parseArgs(['--project-id', 'NIN-1'], defaults));
});

test('status policy is overridable per deployment, so a renamed workflow is config not code', () => {
  const parsed = parseArgs(['--queue-status', 'Todo, Backlog', '--feedback-status', 'In Progress', '--revision-status', 'Rework'], defaults);
  assert.deepEqual(parsed.statusPolicy, {
    queue: ['Todo', 'Backlog'], feedback: ['In Progress'], revision: ['Rework'],
    // The role gates ship with the default policy and survive a name override: they are keyed by status name,
    // so they only take effect for the names that are actually in `feedback`.
    feedbackRoles: { ReviewHaveFeedback: 'assignee', AssigneeHaveFeedback: 'creator' }
  });
  assert.deepEqual(DEFAULT_STATUS_POLICY.queue, ['Backlog'], 'the shipped default is untouched by an override');
  assert.throws(() => parseArgs(['--queue-status', ''], defaults), /at least one status name/);

  // A workspace that renamed its hand-off statuses moves the gate with the name; without this the shipped map
  // matches nothing and the status is silent again, which is the whole bug this policy exists to close.
  const renamed = parseArgs(['--assignee-feedback-status', 'Awaiting Fix', '--creator-feedback-status', 'Awaiting Answer'], defaults);
  assert.equal(renamed.statusPolicy?.feedbackRoles?.['Awaiting Fix'], 'assignee');
  assert.equal(renamed.statusPolicy?.feedbackRoles?.['Awaiting Answer'], 'creator');
  assert.throws(() => parseArgs(['--creator-feedback-status', ''], defaults), /at least one status name/);
});

test('validates state and rejects corrupt structures', () => {
  assert.deepEqual(parseState(emptyState()), emptyState());
  assert.throws(() => parseState({ ...emptyState(), version: 9 }));
  assert.throws(() => parseState({ ...emptyState(), pendingNewIssues: { 'bad': [] } }));
});

test('validates registry records and rejects ambiguous data', () => {
  const valid = { version: 1, workspace: '/workspace', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_ok-1', status: 'active', updatedAt: '2026-01-01T00:00:00Z' }] };
  assert.equal(parseRegistry(valid).agents.length, 1);
  // The dispatcher writes the project id it was given, and on the default `--all-projects` path that is the
  // provider UUID. Refusing it made the first real dispatch poison the registry for every later tick.
  const uuidKey = parseRegistry({ ...valid, agents: [{ ...valid.agents[0], projectId: '60acdb6f-1711-4339-bfbc-7b2592a6d63c' }] });
  assert.equal(uuidKey.agents[0]?.projectId, '60acdb6f-1711-4339-bfbc-7b2592a6d63c');
  assert.throws(() => parseRegistry({ ...valid, agents: [{ ...valid.agents[0], projectId: 'not-a-project' }] }), /projectId is invalid/);
  // The Doubao harness reports numeric chat ids in the same field OpenCode fills with `ses_…`.
  const doubaoSession = parseRegistry({ ...valid, agents: [{ ...valid.agents[0], sessionId: '38461022613229314' }] });
  assert.equal(doubaoSession.agents[0]?.sessionId, '38461022613229314');
  assert.throws(() => parseRegistry({ ...valid, agents: [{ ...valid.agents[0], sessionId: '$(bad)' }] }));
});

test('a record with no session id yet is dropped, not fatal (in-flight dispatch)', () => {
  const healthy = { projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_ok-1', status: 'active', updatedAt: '2026-01-01T00:00:00Z' };
  const inFlight = { ...healthy, projectId: 'P-NIN-23', issueIds: ['NIN-604'], sessionId: null, status: 'idle', updatedAt: '2026-12-18T04:32:34.579Z' };
  const base = { version: 1, workspace: '/workspace' };
  // NIN-604 (2026-12-18) held `sessionId: null` for the whole 04:32→04:51 run: the intent was written before the
  // harness reported an id. Throwing here killed the entire tick (`registry.agents[7].sessionId must be a
  // non-empty string` on `adpc watcher dry-run`), so one in-flight card starved every other card.
  for (const sessionId of [null, undefined, '']) {
    const parsed = parseRegistry({ ...base, agents: [healthy, { ...inFlight, ...(sessionId === undefined ? {} : { sessionId }) }] });
    assert.deepEqual(parsed.agents.map((agent) => agent.issueIds.join('+')), ['NIN-1'], `sessionId ${JSON.stringify(sessionId)} drops only its own record`);
  }
  // A non-string id is a schema change, not "no id yet" — dropping it would silently forget a real session.
  assert.throws(() => parseRegistry({ ...base, agents: [{ ...healthy, sessionId: 42 }] }), /sessionId must be a non-empty string/);
});

test('registry accepts a non-ISO updatedAt so freshness can fail open at read time', () => {
  const parsed = parseRegistry({ version: 1, workspace: '/workspace', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_ok-1', status: 'active', updatedAt: 'garbage-timestamp' }] });
  assert.equal(parsed.agents[0]?.updatedAt, 'garbage-timestamp');
  const empty = parseRegistry({ version: 1, workspace: '/workspace', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_ok-1', status: 'active', updatedAt: '' }] });
  assert.equal(empty.agents[0]?.updatedAt, '', 'empty is corrupt, not fatal: freshness decides, and it fails open');
  assert.throws(() => parseRegistry({ version: 1, workspace: '/workspace', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_ok-1', status: 'active', updatedAt: 42 }] }), /updatedAt must be a string/);
});

const bare = { projectDir: '/project', workspaceDir: '/workspace', statePath: '/state.json', lockPath: '/lock', monitorConfigPath: '/missing-adpc-config.json' };

test('the scope is either one project or all of them, and never both (3.1/3.2)', () => {
  assert.equal(parseArgs([], bare).projectId, undefined, 'no --project-id means "all assigned issues", not a hard-coded default');
  assert.equal(parseArgs(['--all-projects'], bare).allProjects, true);
  assert.equal(parseArgs(['--scope', 'all'], bare).allProjects, true);
  assert.equal(parseArgs(['--scope', 'P-ENG-2'], bare).projectId, 'P-ENG-2');
  assert.throws(() => parseArgs(['--all-projects', '--project-id', 'P-ENG-2'], bare), /SCOPE_CONFLICT/);
  assert.throws(() => parseArgs(['--scope', 'nope'], bare), /--scope must be all or canonical/);
});

test('scope bookkeeping survives a restart without rewriting old state (3.2/3.7)', () => {
  const state = parseState({ ...emptyState(), scopeCursor: 'P-ENG-2', consecutiveDeferred: { 'NIN-1': 2 } });
  assert.equal(state.scopeCursor, 'P-ENG-2');
  assert.deepEqual(state.consecutiveDeferred, { 'NIN-1': 2 });
  assert.equal(parseState({ ...emptyState(), scopeCursor: 'not a project' }).scopeCursor, undefined);
  assert.deepEqual(parseState({ ...emptyState(), consecutiveDeferred: { 'NIN-1': -1 } }).consecutiveDeferred, undefined);
});

test('the once-per-change bookkeeping survives the tick that wrote it (PR #36 review, should-fix 2)', () => {
  const state = parseState({ ...emptyState(), runtimeConfigProblem: 'runtime file is not a JSON object (/w/runtime.json)', timeoutConfigIgnored: { 'NIN-1': 'labels: timeout "banana" is not a duration' } });
  // Dropping either field here is what made the dedupe per-process: every poll re-read `undefined` and logged again.
  assert.equal(state.runtimeConfigProblem, 'runtime file is not a JSON object (/w/runtime.json)');
  assert.deepEqual(state.timeoutConfigIgnored, { 'NIN-1': 'labels: timeout "banana" is not a duration' });
  assert.deepEqual(parseState(emptyState()), emptyState());
  assert.equal(parseState({ ...emptyState(), runtimeConfigProblem: '' }).runtimeConfigProblem, undefined);
  assert.deepEqual(parseState({ ...emptyState(), timeoutConfigIgnored: { 'NIN-1': 7, bad: 'x' } }).timeoutConfigIgnored, undefined);
});

test('a projectless card parses as "no project" instead of aborting the listing (2026-12-17)', () => {
  const base = { id: 'u1', identifier: 'NIN-901', title: 't', createdAt: '2026-01-01T00:00:00Z', status: 'Backlog', statusType: 'backlog' };
  const [withProject, without] = parseIssues({ issues: [{ ...base, projectId: 'P-NIN-22', project: 'P' }, { ...base, identifier: 'NIN-900', projectId: null, project: null }] });
  assert.equal(withProject?.projectId, 'P-NIN-22');
  // One card without a project must not throw: it used to fail the whole tick with
  // `issues[1].projectId must be a non-empty string`, and nothing in scope was dispatched.
  assert.equal(without?.projectId, '', 'absent project is an empty key, not a parse failure');
  assert.equal(without?.project, '');
});

test('"no project" stays narrow: blank and null are empty, a non-string is still a parse failure', () => {
  const base = { id: 'u1', identifier: 'NIN-901', title: 't', createdAt: '2026-01-01T00:00:00Z', status: 'Backlog', statusType: 'backlog' };
  // A whitespace-only id would otherwise pass the `projectId === ''` filter downstream and become a fake project key.
  const [blank, padded] = parseIssues({ issues: [{ ...base, projectId: '   ' }, { ...base, identifier: 'NIN-902', projectId: ' P-NIN-22 ' }] });
  assert.equal(blank?.projectId, '');
  assert.equal(padded?.projectId, 'P-NIN-22', 'a padded id is the same project, not a new one');
  // The tolerance is for "the CLI said none", not for "the schema changed": a number or an object must still throw,
  // or a real API change would quietly skip every card in scope and print a remedy that cannot help.
  assert.throws(() => parseIssues({ issues: [{ ...base, projectId: 42 }] }), /projectId must be a string when present/);
  assert.throws(() => parseIssues({ issues: [{ ...base, projectId: { id: 'x' } }] }), /projectId must be a string when present/);
});

test('a card whose status came back null is kept and marked unreadable instead of failing the listing (2026-12-21)', () => {
  // linear-cli 0.1.0 intermittently answers `ok: true` with every relation intact except `status`/`statusType`
  // (measured: 11 of 20 nodes on `linear issue list --assignee me`, a different NIN-* each call). Throwing on it
  // killed the whole tick — seven consecutive `POLL_ERROR issues[37].status must be a non-empty string` with zero
  // dispatches on 2026-12-21 — so the card is kept, with the fact that its state is unknown made explicit.
  const base = { id: 'u1', identifier: 'NIN-798', title: 't', createdAt: '2026-01-01T00:00:00Z', projectId: 'P-NIN-22', project: 'P' };
  const [missing, readable, missingType] = parseIssues({ issues: [
    { ...base, status: null, statusType: null },
    { ...base, identifier: 'NIN-799', status: 'Backlog', statusType: 'backlog' },
    { ...base, identifier: 'NIN-800', status: 'Backlog', statusType: null }
  ] });
  assert.equal(missing?.identifier, 'NIN-798', 'the card itself is real and must not vanish from the listing');
  assert.equal(missing?.status, '');
  assert.equal(missing?.statusUnknown, true);
  assert.equal(missing?.projectId, 'P-NIN-22', 'the rest of the node was readable and stays readable');
  assert.equal(readable?.statusUnknown, undefined);
  assert.equal(readable?.status, 'Backlog');
  assert.equal(missingType?.statusUnknown, true, 'a state without its type is just as unusable as no state at all');
  // The tolerance is for "the CLI could not say", not for "the schema changed": a number or an object still throws.
  assert.throws(() => parseIssues({ issues: [{ ...base, status: 42, statusType: 'backlog' }] }), /status must be a string when present/);
  assert.throws(() => parseIssues({ issues: [{ ...base, status: 'Backlog', statusType: { name: 'x' } }] }), /statusType must be a string when present/);
});
