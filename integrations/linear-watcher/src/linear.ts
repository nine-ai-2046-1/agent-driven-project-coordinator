import { realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { LinearComment, LinearIssue, LinearViewer } from './types.js';
import { checked } from './process.js';
import { parseComments, parseIssues, parseJson, parseViewer } from './validate.js';

export async function validateProjectAuth(projectDir: string): Promise<string> {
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
  await checked('linear', ['auth', 'status', '--json'], canonical, 'linear auth status');
  await checked('linear', ['auth', 'whoami', '--json'], canonical, 'linear auth whoami');
  return canonical;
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
