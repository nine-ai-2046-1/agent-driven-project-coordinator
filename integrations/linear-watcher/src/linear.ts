import { realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { LinearComment, LinearIssue, LinearViewer } from './types.js';
import { checked } from './process.js';
import { parseComments, parseIssues, parseJson, parseViewer } from './validate.js';

export interface FolderIdentity {
  dir: string;
  workspace: { id: string; name: string; urlKey: string };
  viewer: LinearViewer;
}

/**
 * One folder-scoped call answers account *and* workspace: `linear auth whoami --json` reads the folder's own
 * `.linear/auth.json` and rejects a mismatched binding at exit 3. That replaces NIN-384's `auth status` + `me`
 * workaround, which only existed because `whoami` was believed missing. The same answer is the poll's viewer, so
 * the whole gate costs one child process instead of three.
 */
export async function validateProjectAuth(
  projectDir: string,
  expect: { workspace?: string; user?: string } = {}
): Promise<FolderIdentity> {
  const canonical = await realpath(projectDir);
  const info = await stat(canonical);
  if (!info.isDirectory()) throw new Error('project directory is not a directory');
  const authPath = join(canonical, '.linear', 'auth.json');
  let auth;
  try { auth = await stat(authPath); }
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
    raw = await checked('linear', args, canonical, 'linear auth whoami');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/failed \(2\)/.test(message)) throw new Error('folder-local Linear authentication is missing');
    if (/failed \(3\)/.test(message)) throw new Error(`Linear identity does not match the expected workspace/user for ${canonical}: ${message}`);
    throw error;
  }
  const parsed = parseJson(raw, 'linear auth whoami') as {
    ok?: boolean;
    data?: { account?: Record<string, unknown>; workspace?: Record<string, unknown> };
  };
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
    workspace: {
      id: workspace['id'],
      name: typeof workspace['name'] === 'string' ? workspace['name'] : workspace['urlKey'],
      urlKey: workspace['urlKey'],
    },
    viewer: { id: account['id'], name },
  };
}

export async function getViewer(cwd: string): Promise<LinearViewer> {
  return parseViewer(parseJson(await checked('linear', ['me', '--json'], cwd, 'linear me'), 'linear me'));
}

interface Page<T> { items: T[]; nextCursor?: string }

async function listPages<T>(cwd: string, args: string[], parse: (value: unknown) => T[]): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  do {
    const raw = await checked('linear', [...args, '--limit', '250', ...(cursor ? ['--cursor', cursor] : []), '--json'], cwd, 'linear issue list');
    const value = parseJson(raw, 'linear issue list');
    const root = value as Record<string, unknown>;
    out.push(...parse(value));
    const pageInfo = root['pageInfo'] as Record<string, unknown> | undefined;
    cursor = pageInfo?.['hasNextPage'] === true ? String(pageInfo['endCursor'] ?? '') : undefined;
    if (cursor === '') throw new Error('Linear returned an empty pagination cursor');
  } while (cursor);
  return out;
}

export async function getAssignedIssues(cwd: string, projectId: string): Promise<{ backlog: LinearIssue[]; inProgress: LinearIssue[] }> {
  const backlog = await listPages(cwd, ['issue', 'list', '--assignee', 'me', '--project', projectId, '--status', 'Backlog', '--sort', 'created'], parseIssues);
  const inProgress = await listPages(cwd, ['issue', 'list', '--assignee', 'me', '--project', projectId, '--status', 'InProgress', '--sort', 'created'], parseIssues);
  return { backlog, inProgress };
}

export async function getLatestComment(cwd: string, issueId: string): Promise<LinearComment | undefined> {
  const raw = await checked('linear', ['comment', 'list', '--issue', issueId, '--limit', '250', '--sort', 'created', '--json'], cwd, 'linear comment list');
  const comments = parseComments(parseJson(raw, `comments for ${issueId}`));
  comments.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return comments.at(-1);
}
