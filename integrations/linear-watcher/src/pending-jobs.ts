import type { LinearComment } from './types.js';

/**
 * Which jobs on a card are still open (NIN-844).
 *
 * The engine dispatches on `comments.at(-1)` only, so a dispatcher that posts three `[JOB]` comments between
 * two ticks produces exactly one wake-up. Leaving the worker to "scan the thread first" made that a prompt
 * convention: a fresh session, a clipped brief or a resumed conversation that never read the card all miss
 * the two older jobs, and they miss them silently — no error, no red card. So the pending set is computed
 * here, deterministically, and travels in the brief.
 *
 * The marker vocabulary is the one NIN-843 froze:
 *   `[JOB <note-id>]`      a job, always a top-level comment
 *   `[DELIVERY <note-id>]` / `[FAILED <note-id>]` a reply under that job, either one closes it
 * Accepting `[ACCEPTED]` is deliberately *not* modelled: acceptance is the dispatcher's business, and a job
 * that was delivered is no longer the worker's work whether or not anyone has ticked it off yet.
 */
const JOB_LINE = /^\[JOB ([a-z0-9][a-z0-9-]{2,40})\]\s*$/;
const CLOSING_LINE = /^\[(?:DELIVERY|FAILED) ([a-z0-9][a-z0-9-]{2,40})\]\s*$/;

/** How many open jobs the brief lists. Past this the count is carried instead of the rows. */
export const PENDING_JOB_LIMIT = 10;

/** Summary text is one line of a card's body: long enough to recognise the job, short enough to keep the brief a brief. */
const MAX_SUMMARY_CHARS = 120;

export interface PendingJob {
  noteId: string;
  /** The comment that opened the job — the id a worker replies under. */
  commentId: string;
  createdAt: string;
  /** The job's own "what to do" line, collapsed to a single line; empty when the comment carries only a marker. */
  summary: string;
}

export interface PendingJobReport {
  jobs: PendingJob[];
  /** Open jobs beyond the limit, counted but not listed. */
  hidden: number;
}

function lines(body: string): string[] {
  return body.split(/\r?\n/);
}

function firstLine(body: string): string {
  return (lines(body)[0] ?? '').trim();
}

/**
 * The first line that is neither the marker nor a label, i.e. what the job is about. A body that is only a
 * marker yields `''` and the caller prints a placeholder, rather than inventing a summary from the id.
 */
function summaryOf(body: string): string {
  for (const line of lines(body).slice(1)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    return trimmed.length <= MAX_SUMMARY_CHARS ? trimmed : `${Array.from(trimmed).slice(0, MAX_SUMMARY_CHARS).join('')}…`;
  }
  return '';
}

function isTopLevel(comment: LinearComment): boolean {
  return comment.parentId === undefined || comment.parentId === null;
}

function compareByCreatedAt(a: LinearComment, b: LinearComment): number {
  const delta = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (delta !== 0) return delta;
  // Same millisecond: fall back to the id so the order is stable across ticks and across processes.
  return a.id.localeCompare(b.id);
}

/**
 * Open jobs on a card, oldest first.
 *
 * A job is open when nothing under it says `[DELIVERY <id>]` or `[FAILED <id>]` **for the same note-id** — a
 * reply that closes a different job (a typo, a copy-paste) must not close this one.
 *
 * One note-id is one job. A dispatcher who reposts the same note-id (a resend after a lost reply) must not be
 * offered the same work twice, so the newest comment for that id wins: its comment id is the thread a worker
 * should answer under, and its position in the queue is its own.
 */
export function pendingJobs(comments: LinearComment[], limit: number = PENDING_JOB_LIMIT): PendingJobReport {
  const closed = new Set<string>();
  for (const comment of comments) {
    if (isTopLevel(comment)) continue;
    const match = CLOSING_LINE.exec(firstLine(comment.body));
    if (match?.[1] !== undefined) closed.add(match[1]);
  }

  const open = new Map<string, PendingJob>();
  for (const comment of [...comments].sort(compareByCreatedAt)) {
    if (!isTopLevel(comment)) continue;
    const match = JOB_LINE.exec(firstLine(comment.body));
    const noteId = match?.[1];
    if (noteId === undefined || closed.has(noteId)) continue;
    open.set(noteId, { noteId, commentId: comment.id, createdAt: comment.createdAt, summary: summaryOf(comment.body) });
  }

  const ordered = [...open.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const capped = Math.max(0, limit);
  return { jobs: ordered.slice(0, capped), hidden: Math.max(0, ordered.length - capped) };
}
