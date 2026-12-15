import type { RegistryRecordV2, SessionState } from './registry-store.js';

/**
 * The lifecycle of design §2.3 as decisions, not prose. Four states, and every arrow in or out of them is
 * a named function here so "the session died" stays an acceptance criterion instead of a paragraph.
 *
 * Two constants are tunable on purpose: the grace window (7 days, review round 3) and the retention of a
 * retired id (90 days). Neither is a magic number buried in a call site.
 */
export const GRACE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const PREVIOUS_SESSION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** The statuses that make a card closed. Names, not state types, as everywhere else in the watcher. */
export const CLOSED_STATUSES = ['Done', 'Canceled'] as const;

export interface LifecycleOptions {
  nowMs: number;
  graceWindowMs?: number;
  retentionMs?: number;
}

export function isClosedStatus(status: string): boolean {
  return (CLOSED_STATUSES as readonly string[]).includes(status);
}

/**
 * The sweep: a closed card past the grace window retires its session, and a retired id older than the
 * retention window is dropped for good.
 *
 * Late retirement is harmless (a machine that was off for a fortnight retires late, and a late retirement
 * never resumes a dead chat); early retirement is the failure mode, so the grace window is measured from
 * `updatedAt` and the window is a week rather than a day.
 */
export function sweepRecord(record: RegistryRecordV2, cardStatus: string, options: LifecycleOptions): { record: RegistryRecordV2; retired: boolean; droppedPrevious: boolean } {
  const grace = options.graceWindowMs ?? GRACE_WINDOW_MS;
  const retention = options.retentionMs ?? PREVIOUS_SESSION_RETENTION_MS;
  const now = new Date(options.nowMs).toISOString();
  let next = record;
  let retired = false;
  let droppedPrevious = false;

  // Closed means closed whatever the session state: an `unverified` or `orphaned` record on a Done card
  // would otherwise keep its id alive forever, and a card that stays closed is exactly when the id is dead.
  if (isClosedStatus(cardStatus) && next.state !== 'retired') {
    const closedAt = Date.parse(next.updatedAt);
    if (!Number.isNaN(closedAt) && options.nowMs - closedAt > grace) {
      next = { ...next, state: 'retired', sessionId: null, previousSessionId: next.sessionId ?? next.previousSessionId, previousSessionAt: next.sessionId === null ? (next.previousSessionAt ?? null) : now, pending: null, updatedAt: now };
      retired = true;
    }
  }

  // Rule 7: the retained id is *deleted*, not rotated — a `.bak` copy of a retired id is still a resume
  // target for anyone reading the file by hand. The clock runs from when the id was retained, never from
  // `updatedAt`, which every dispatch refreshes: that would renew the id indefinitely.
  if (next.previousSessionId !== null && !retired) {
    const since = Date.parse(next.previousSessionAt ?? next.updatedAt);
    if (!Number.isNaN(since) && options.nowMs - since > retention) {
      next = { ...next, previousSessionId: null, previousSessionAt: null, updatedAt: now };
      droppedPrevious = true;
    }
  }
  return { record: next, retired, droppedPrevious };
}

/**
 * A card that comes back after retirement gets a **new** conversation: the old id stays in
 * `previousSessionId` for audit, and resuming stale context is explicitly the worse outcome.
 */
export function reopenRecord(record: RegistryRecordV2, nowMs: number): RegistryRecordV2 {
  if (record.state !== 'retired') return record;
  // `active` with no session: the record is live again and the next dispatch spawns. Calling it
  // `unverified` would trip the guard and block the issue, which is the opposite of reopening.
  return { ...record, state: 'active', sessionId: null, pending: null, updatedAt: new Date(nowMs).toISOString() };
}

export type DispatchGuard =
  | { allowed: true; mode: 'spawn' | 'resume' }
  | { allowed: false; reason: string };

/**
 * Transitions that must not happen, expressed as refusals: `retired` never resumes in place, `orphaned`
 * never resumes, `unverified` blocks the issue outright, and a record from another host is not ours.
 */
export function guardDispatch(record: RegistryRecordV2 | null, host: string): DispatchGuard {
  if (record === null) return { allowed: true, mode: 'spawn' };
  // A blank host is not "any host": it is a record that cannot say where its id lives, which is a
  // `doctor` question, not a licence to resume. Same for a hostname comparison that is not exact.
  if (record.host === '') return { allowed: false, reason: 'HOST_UNKNOWN: the record does not say which machine holds this session; run `watcher doctor`' };
  if (record.host !== host) return { allowed: false, reason: `HOST_MISMATCH: written on ${record.host}` };
  if (record.state === 'unverified') return { allowed: false, reason: 'UNVERIFIED: resolve the evidence first; this issue is skipped until then' };
  if (record.state === 'orphaned') {
    // A replacement may be spawned, but only with the old id kept for audit — never a resume into a gap.
    return record.sessionId === null ? { allowed: true, mode: 'spawn' } : { allowed: false, reason: 'ORPHANED: the recorded id is gone; clear it before resuming' };
  }
  if (record.state === 'retired') return { allowed: false, reason: 'RETIRED: reopen the card to start a new conversation' };
  if (record.state !== 'active') return { allowed: false, reason: `UNKNOWN_STATE: ${String(record.state)} is not a state this watcher may dispatch from` };
  if (record.sessionId === null) return { allowed: true, mode: 'spawn' };
  return { allowed: true, mode: 'resume' };
}

export type ListingEvidence =
  | { complete: true; sessions: { sessionId: string; updatedAt: string | null }[] }
  | { complete: false; reason: string };

export interface UnverifiedEvidence {
  /** The record's own id; absent for a first dispatch that never reported one. */
  sessionId: string | null;
  listing: ListingEvidence;
  /** §2.4.1's hint: the listing carries `cwd` only sometimes, so it can recover an id but never prove one. */
  baselineUpdatedAt: string | null;
  /** `null` means "not observed by this caller", which is *not* the same as "no comment". */
  cardCommentAfterPending: boolean | null;
  gitActivityAfterPending: boolean | null;
}

export type UnverifiedExit =
  | { outcome: 'active'; via: 'updated-at-moved'; retry: false; comment: 'CHECK-PROGRESS'; sessionId: string }
  | { outcome: 'active'; via: 'never-started'; retry: true; sessionId: string }
  | { outcome: 'orphaned'; retry: false }
  | { outcome: 'unverified'; retry: false; reason: string };

/**
 * §2.3.1: the only exit from `unverified`, as three cheap reads. Auto-resolution is limited to the rows
 * that make a *positive* statement about the conversation; anything the listing cannot support stays
 * unverified for a human or `adpc doctor`, and the default direction of every unknown is "do not dispatch".
 *
 * The retry row is the narrowest of the three and is the one review round 1 found too permissive: it needs
 * the listing's `updated_at` **unchanged**, **no** comment on the card, and **no** git activity. A caller
 * that did not look at comments or at the working tree passes `null`, and `null` is not `false`.
 */
export function resolveUnverified(evidence: UnverifiedEvidence): UnverifiedExit {
  const { sessionId, listing } = evidence;
  if (!listing.complete) return { outcome: 'unverified', retry: false, reason: `listing unreadable: ${listing.reason}` };

  if (sessionId === null) {
    // A first dispatch has no id to look for, so rows 1 and 2 collapse into "did anything happen at all?".
    // If it did, the id has to be recovered from the listing before the record may go active; if it did
    // not, there is nothing to resume and a retry is a human decision, not a second guess.
    if (evidence.cardCommentAfterPending === true || evidence.gitActivityAfterPending === true) {
      return { outcome: 'unverified', retry: false, reason: 'the run left traces but reported no id; recover it from the listing by cwd and time before going active' };
    }
    return { outcome: 'unverified', retry: false, reason: 'the first dispatch never reported an id; nothing to resume, and a silent first dispatch is a human decision' };
  }

  const entry = listing.sessions.find((session) => session.sessionId === sessionId);
  if (!entry) return { outcome: 'orphaned', retry: false };

  const baseline = evidence.baselineUpdatedAt === null ? null : Date.parse(evidence.baselineUpdatedAt);
  const updated = entry.updatedAt === null ? null : Date.parse(entry.updatedAt);
  if (baseline === null || Number.isNaN(baseline)) {
    // No baseline means no comparison: "it looks idle" without a reference point is a guess.
    return { outcome: 'unverified', retry: false, reason: 'no context baseline was recorded for this session, so "unchanged" cannot be established' };
  }
  if (updated === null || Number.isNaN(updated)) {
    return { outcome: 'unverified', retry: false, reason: 'the listing carries no readable updated_at for this session' };
  }
  if (updated > baseline) {
    return { outcome: 'active', via: 'updated-at-moved', retry: false, comment: 'CHECK-PROGRESS', sessionId };
  }
  if (updated < baseline) {
    // Older than what we recorded: the listing and the record disagree about this conversation, which is not
    // "unchanged" and certainly not "never started". Only a human (or `doctor`) can say which is right.
    return { outcome: 'unverified', retry: false, reason: `the listing's updated_at (${entry.updatedAt ?? ''}) is older than the recorded baseline (${evidence.baselineUpdatedAt})` };
  }
  // Unchanged, and only unchanged: all three conditions must be positively established before a retry.
  if (evidence.cardCommentAfterPending === false && evidence.gitActivityAfterPending === false) {
    return { outcome: 'active', via: 'never-started', retry: true, sessionId };
  }
  return { outcome: 'unverified', retry: false, reason: 'updated_at is unchanged but comment/git evidence was not established, so "never started" is not proven' };
}

/** The state a verdict writes, so the adapter never invents one inline. */
export function stateForVerdict(verdict: string): SessionState {
  return verdict === 'success' || verdict === 'degraded' ? 'active' : 'unverified';
}
