import { chmod, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LinearComment, LinearIssue, LinearViewer } from './types.js';
import { fsGuard, runWithTimeout } from './process.js';
import { parseComments, parseDuration, parseIssues, parseJson, parseViewer } from './validate.js';

/**
 * Every Linear CLI call is a child process on the poll path. Unbounded `checked()` meant one hung
 * `linear issue list` (auth refresh, network stall) froze the poll while the lock stayed held, so the
 * loop never reached its next tick — the same "looks alive, does nothing" shape as NIN-389.
 */
export const LINEAR_CALL_TIMEOUT_MS = 120_000;
/** 250 issues per page; 20 pages is 5000 issues, far above any real queue and a hard stop for a looping API. */
export const MAX_LIST_PAGES = 20;

function linearTimeoutMs(): number {
  const raw = process.env['ADPC_LINEAR_TIMEOUT'];
  if (!raw) return LINEAR_CALL_TIMEOUT_MS;
  return parseDuration(raw);
}

export async function runLinear(cwd: string, args: string[], label: string): Promise<string> {
  const timeoutMs = linearTimeoutMs();
  const result = await runWithTimeout('linear', args, cwd, timeoutMs);
  if (result.timedOut) throw new Error(`LINEAR_TIMEOUT: ${label} exceeded ${timeoutMs}ms; child was terminated`);
  if (result.code !== 0) throw new Error(`${label} failed (${result.code}): ${result.stderr.trim() || 'no diagnostic'}`);
  return result.stdout;
}

export interface FolderIdentity {
  dir: string;
  workspace: { id: string; name: string; urlKey: string };
  viewer: LinearViewer;
}

/**
 * The preflight gate is one folder-scoped call: `linear auth whoami --json` answers account *and* workspace
 * from the folder's own `.linear/auth.json`, and rejects a mismatched binding at exit 3. That replaces the
 * old `auth status` + `me` pair (NIN-384's workaround, written when `whoami` was reported missing) and the
 * `me` call that the poll used to make for its own identity, so the whole gate costs one child process.
 */
export async function validateProjectAuth(
  projectDir: string,
  expect: { workspace?: string; user?: string } = {}
): Promise<FolderIdentity> {
  const canonical = await fsGuard(realpath(projectDir), 'realpath project directory');
  const info = await fsGuard(stat(canonical), 'stat project directory');
  if (!info.isDirectory()) throw new Error('project directory is not a directory');
  const authPath = join(canonical, '.linear', 'auth.json');
  let auth;
  try { auth = await fsGuard(stat(authPath), 'stat folder auth'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('folder-local Linear authentication is missing');
    throw error;
  }
  if (!auth.isFile()) throw new Error('folder-local Linear authentication is missing');
  const args = ['auth', 'whoami', '--json'];
  if (expect.workspace) args.push('--expect-workspace', expect.workspace);
  if (expect.user) args.push('--expect-user', expect.user);
  let raw: string;
  try {
    raw = await runLinear(canonical, args, 'linear auth whoami');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/failed \(2\)/.test(message)) throw new Error('folder-local Linear authentication is missing');
    if (/failed \(3\)/.test(message)) {
      throw new Error(`Linear identity does not match the expected workspace/user for ${canonical}: ${message}`);
    }
    throw error;
  }
  const parsed = parseJson(raw, 'linear auth whoami') as { ok?: boolean; data?: { account?: Record<string, unknown>; workspace?: Record<string, unknown> } };
  const account = parsed?.data?.account;
  const workspace = parsed?.data?.workspace;
  if (parsed?.ok !== true || !account || typeof account['id'] !== 'string' || !account['id']) {
    throw new Error('linear auth whoami did not return a usable account');
  }
  if (!workspace || typeof workspace['id'] !== 'string' || typeof workspace['urlKey'] !== 'string') {
    throw new Error('linear auth whoami did not return a usable workspace');
  }
  const name = typeof account['name'] === 'string' ? account['name'] : (typeof account['displayName'] === 'string' ? account['displayName'] : account['id']);
  return {
    dir: canonical,
    workspace: { id: workspace['id'], name: typeof workspace['name'] === 'string' ? workspace['name'] : workspace['urlKey'], urlKey: workspace['urlKey'] },
    viewer: { id: account['id'], name },
  };
}

export async function getViewer(cwd: string): Promise<LinearViewer> {
  return parseViewer(parseJson(await runLinear(cwd, ['me', '--json'], 'linear me'), 'linear me'));
}

interface Page<T> { items: T[]; nextCursor?: string }

/**
 * linear-cli answers a partial response (some nodes with `status`/`statusType` null) and still says `ok: true`
 * (measured 2026-12-21). Which nodes come back blank moves between calls, so one retry usually fills them in;
 * two is the ceiling because every retry is another child process on the poll path and another slice of the
 * 2500-requests/hour budget. Past the ceiling the page is accepted as-is: a card we cannot *read* is not a
 * reason to skip every card we can.
 */
export const MAX_PARTIAL_READ_RETRIES = 2;

function countStatusUnknown(items: LinearIssue[]): number {
  return items.filter((issue) => issue.statusUnknown === true).length;
}

async function listPages<T>(cwd: string, args: string[], parse: (value: unknown) => T[], partial: (items: T[]) => number = () => 0): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  let pages = 0;
  do {
    if (++pages > MAX_LIST_PAGES) throw new Error(`Linear pagination exceeded ${MAX_LIST_PAGES} pages; refusing to keep the poll open`);
    let items: T[] = [];
    let pageInfo: Record<string, unknown> | undefined;
    for (let attempt = 0; ; attempt++) {
      const raw = await runLinear(cwd, [...args, '--limit', '250', ...(cursor ? ['--cursor', cursor] : []), '--json'], 'linear issue list');
      const value = parseJson(raw, 'linear issue list');
      pageInfo = (value as Record<string, unknown>)['pageInfo'] as Record<string, unknown> | undefined;
      items = parse(value);
      const unreadable = partial(items);
      if (unreadable === 0) break;
      if (attempt >= MAX_PARTIAL_READ_RETRIES) {
        // Not an error: the readable cards are dispatched as usual, the unreadable ones keep their queue slot and
        // their `lastSeenStatus` (see `poll`) and are looked at again on the next tick.
        console.error(`linear-watcher: POLL_PARTIAL ${unreadable} of ${items.length} issues came back without a status after ${attempt + 1} read(s) — keeping them queued, not acting on them this tick`);
        break;
      }
    }
    out.push(...items);
    cursor = pageInfo?.['hasNextPage'] === true ? String(pageInfo['endCursor'] ?? '') : undefined;
    if (cursor === '') throw new Error('Linear returned an empty pagination cursor');
    // Each child is bounded, but a repeating cursor would keep the poll (and its lock) alive forever.
    if (cursor !== undefined) {
      if (seen.has(cursor)) throw new Error('Linear returned a repeated pagination cursor');
      seen.add(cursor);
    }
  } while (cursor);
  return out;
}

/**
 * Every issue assigned to the viewer in this project, in one query, with no `--status` filter.
 *
 * The two-query shape (`--status Backlog`, `--status InProgress`) was the reason a human `ReviewRejected`
 * was invisible (NIN-413 / G1): statuses it did not name were never fetched at all. Reading the project
 * once and partitioning in code costs *fewer* child processes (1 instead of 2, and 4 for a four-state
 * policy) and lets the caller decide semantics from names it is configurable about.
 */
export async function getProjectIssues(cwd: string, projectId: string): Promise<LinearIssue[]> {
  return listPages(cwd, ['issue', 'list', '--assignee', 'me', '--project', projectId, '--sort', 'created'], parseIssues, countStatusUnknown);
}

/**
 * One read for the whole scope (3.4). With no project id this is "every issue assigned to me", which is the
 * D5 default; the partition happens on each issue's own `projectId`, so a ticket that moved projects is
 * queued against the project it is actually in rather than the one the watcher was told about.
 */
export async function getScopedIssues(cwd: string, projectId?: string): Promise<LinearIssue[]> {
  if (projectId !== undefined) return await getProjectIssues(cwd, projectId);
  return await listPages(cwd, ['issue', 'list', '--assignee', 'me', '--sort', 'created'], parseIssues, countStatusUnknown);
}

/**
 * Every issue the viewer **created**, regardless of who is assigned.
 *
 * The hand-off statuses are two-way, and one direction lives outside `--assignee me` entirely: a card the
 * agent filed as a request to a person is never assigned to the agent, so `AssigneeHaveFeedback` on it was
 * unreachable. Creator is the one field the CLI does not return per issue — it only offers `--creator` as a
 * *filter* — so the set has to be read as a set, not per card.
 *
 * Second read of the same scope, in other words: keep it out of the per-card loop, and never queue from it
 * (a card the viewer authored but someone else owns is not the viewer's work to start).
 */
export async function getIssuesCreatedByViewer(cwd: string, projectId?: string): Promise<LinearIssue[]> {
  const args = ['issue', 'list', '--creator', 'me', '--sort', 'created'];
  return await listPages(cwd, projectId === undefined ? args : [...args, '--project', projectId], parseIssues, countStatusUnknown);
}

export async function getLatestComment(cwd: string, issueId: string): Promise<LinearComment | undefined> {
  const raw = await runLinear(cwd, ['comment', 'list', '--issue', issueId, '--limit', '250', '--sort', 'created', '--json'], 'linear comment list');
  const comments = parseComments(parseJson(raw, `comments for ${issueId}`));
  comments.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return comments.at(-1);
}

/**
 * A note to the card. `--body-file`, not `--body`: the text is assembled from a refusal reason and can carry
 * Linear content, and an argv-length or quoting failure would turn a diagnostic into a broken dispatch.
 */
export async function addComment(cwd: string, issueId: string, body: string, dryRun = false): Promise<void> {
  if (dryRun) return;
  const dir = await mkdtemp(`${tmpdir()}/adpc-note-`);
  const path = `${dir}/body.md`;
  try {
    await writeFile(path, body, { mode: 0o600 });
    await chmod(path, 0o600);
    await runLinear(cwd, ['comment', 'add', '--issue', issueId, '--body-file', path, '--json'], `linear comment add ${issueId}`);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Status moves are the caller's decision, never a side effect of a retry: this only performs the one asked for. */
export async function setIssueStatus(cwd: string, issueId: string, status: string, dryRun = false): Promise<void> {
  if (dryRun) return;
  await runLinear(cwd, ['issue', 'status', issueId, status, '--json'], `linear issue status ${issueId}`);
}
