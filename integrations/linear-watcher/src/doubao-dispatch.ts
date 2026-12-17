import { realpath } from 'node:fs/promises';
import { fsGuard, runWithTimeout, runWithTimeoutInput } from './process.js';
import { DEFAULT_DISPATCH_TIMEOUT_MS, SessionMissingError, type Dispatch } from './dispatch.js';

/**
 * Doubao CLI adapter (design §3, probes 19–26).
 *
 * Everything here is derived from the recorded envelopes, not from the CLI's documentation:
 *
 *  - the session list arrives at `.result.sessions`, and `--all` pages nothing (probe 20). A list that
 *    cannot be parsed, or that returns a cursor with `--all`, is *incomplete*: "I could not see it" is
 *    not "it is gone", and only the second one may write a state;
 *  - `error_during_execution` covers three different failures (preempted / not found / deleted), so the
 *    numeric code is read first and the subtype never decides on its own (probes 22–23);
 *  - the brief goes in on stdin (`-p -`), so it never appears in `ps` and never hits ARG_MAX (probe 25).
 */

export const doubaoSessionsArgs = ['--list', '--all', '--json'] as const;

/** Doubao session ids are decimal (probe 19: `38460857792752130`). A `ses_`-shaped id is not one. */
export const doubaoSessionId = /^\d{6,}$/;

/** `712017001` = the id never existed for this account; `712017004` = the id was deleted. */
export const doubaoGoneCodes = ['712017001', '712017004'] as const;

/**
 * The skills a brief may name. Headless runs do not disclose `~/.agents/skills` (probes 24/24b), so a
 * brief that needs one must name it *and* give its path; a name that does not resolve is reported by
 * `adpc doctor` rather than silently degrading inside a run.
 */
export const doubaoSkillNames = [
  'pc-agent-list',
  'pc-check-progress',
  'pc-feedback',
  'pc-new-issue',
  'pc-new-project',
  'pc-revision',
  'pc-start-coordinator',
  'pc-stop-coordinator'
] as const;

export type DoubaoVerdict = 'success' | 'degraded' | 'preempted' | 'session-missing' | 'failed' | 'unverified';

export interface DoubaoSessionEntry {
  sessionId: string;
  title: string | null;
  updatedAt: string | null;
  /** A hint only: probes found `cwd` on 3 of 5 rows, so it can never establish identity (§2.4). */
  cwd: string | null;
}

export type SessionListing = { complete: true; sessions: DoubaoSessionEntry[] } | { complete: false; reason: string };

export interface DoubaoRunResult {
  verdict: DoubaoVerdict;
  /** The id the envelope reported — the spawn result, or the echo of a resume. */
  sessionId: string | null;
  content: string | null;
  /** Numeric codes extracted from `errors[]`, never matched against the Chinese prose. */
  codes: string[];
  denials: string[];
  stdoutTail: string;
  reason?: string;
}

/** A list we could not read is a deferred tick, not a verdict about a session. */
export class DoubaoListingDeferred extends Error {
  constructor(readonly detail: string) { super(`DOUBAO_LISTING_DEFERRED: ${detail}`); this.name = 'DoubaoListingDeferred'; }
}

export interface DoubaoDispatchOptions {
  message: string;
  workspaceDir: string;
  /** Absent → first dispatch (spawn). Present → resume, after a preflight that must find it. */
  sessionId?: string;
  dryRun?: boolean;
  timeoutMs?: number;
  binary?: string;
  permissionMode?: string;
}

export interface DoubaoDispatchOutcome {
  mode: 'spawn' | 'resume';
  command: string[];
  executed: boolean;
  verdict: DoubaoVerdict | 'dry-run';
  requestedSessionId: string | null;
  result: DoubaoRunResult | null;
}

export function parseSessionListing(stdout: string): SessionListing {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return { complete: false, reason: 'listing is not JSON' }; }
  const root = asRecord(parsed);
  if (!root) return { complete: false, reason: 'listing is not an object' };
  if (root['is_error'] === true) return { complete: false, reason: 'listing reported is_error' };
  const result = asRecord(root['result']);
  if (!result) return { complete: false, reason: 'listing has no result envelope' };
  if (result['type'] !== 'session_list') return { complete: false, reason: `unexpected listing type ${String(result['type'])}` };
  const rows = result['sessions'];
  if (!Array.isArray(rows)) return { complete: false, reason: 'listing has no sessions array' };
  // `--all` returned 271 rows and no cursor (probe 20). A cursor here means the view is partial, and a
  // partial view cannot prove that an id is absent.
  const cursor = result['next_cursor'];
  if (cursor !== undefined && cursor !== null) return { complete: false, reason: `listing is truncated (next_cursor ${typeof cursor})` };
  const declared = result['count'];
  if (typeof declared === 'number' && declared !== rows.length) {
    return { complete: false, reason: `listing says ${String(declared)} sessions but carries ${String(rows.length)}` };
  }
  const sessions: DoubaoSessionEntry[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const entry = asRecord(row);
    const id = entry?.['session_id'];
    if (typeof id !== 'string' || !doubaoSessionId.test(id)) return { complete: false, reason: 'listing contains a malformed session id' };
    // A paged response can repeat a row across pages; a duplicate inside one `--all` response means the
    // view is not the flat list it claims to be.
    if (seen.has(id)) return { complete: false, reason: `listing repeats session ${id}` };
    seen.add(id);
    sessions.push({
      sessionId: id,
      title: typeof entry?.['title'] === 'string' ? entry['title'] as string : null,
      updatedAt: typeof entry?.['updated_at'] === 'string' ? entry['updated_at'] as string : null,
      cwd: typeof entry?.['cwd'] === 'string' ? entry['cwd'] as string : null
    });
  }
  return { complete: true, sessions };
}

export function classifyDoubaoRun(stdout: string, exitCode: number, timedOut = false): DoubaoRunResult {
  const tail = tailOf(stdout);
  // A killed child has no envelope at all. Its side effects are unknown, which is the definition of
  // `unverified`: the next preflight decides whether the run actually happened (§3.2).
  if (timedOut) return { verdict: 'unverified', sessionId: null, content: null, codes: [], denials: [], stdoutTail: tail, reason: 'no envelope: the run was killed by the dispatch timeout' };
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return { verdict: 'unverified', sessionId: null, content: null, codes: [], denials: [], stdoutTail: tail, reason: 'no envelope: output was not JSON' }; }
  const root = asRecord(parsed);
  if (!root) return { verdict: 'unverified', sessionId: null, content: null, codes: [], denials: [], stdoutTail: tail, reason: 'no envelope: output was not an object' };

  if (root['is_error'] !== undefined && typeof root['is_error'] !== 'boolean') {
    // `"true"`, `1`, `null`: an envelope this adapter cannot read must not be read as "no error".
    return { verdict: 'unverified', sessionId: null, content: null, codes: [], denials: [], stdoutTail: tail, reason: `is_error is ${typeof root['is_error']}, not a boolean` };
  }
  const isError = root['is_error'] === true;
  const subtype = typeof root['subtype'] === 'string' ? root['subtype'] as string : '';
  const errors = Array.isArray(root['errors']) ? root['errors'].map((item) => typeof item === 'string' ? item : JSON.stringify(item)) : [];
  const codes = extractCodes(errors);
  const reported = typeof root['session_id'] === 'string' && doubaoSessionId.test(root['session_id']) ? root['session_id'] as string : null;
  const content = readContent(root['result']);
  const denials = readDenials(root['permission_denials']);

  if (isError || subtype === 'error_during_execution') {
    // Precedence, and it stops at the first match (§3.2.1): a code that says "this id is gone" must not
    // be retried as if it were a preempted run.
    if (codes.some((code) => (doubaoGoneCodes as readonly string[]).includes(code))) {
      return { verdict: 'session-missing', sessionId: reported, content, codes, denials, stdoutTail: tail, reason: `error code ${codes.find((code) => (doubaoGoneCodes as readonly string[]).includes(code)) ?? ''}: the conversation cannot be resumed`.trim() };
    }
    if (errors.some((error) => /interrupted/i.test(error))) {
      return { verdict: 'preempted', sessionId: reported, content, codes, denials, stdoutTail: tail, reason: 'another writer preempted the run' };
    }
    // No code and no interruption message: the CLI refused for a reason we cannot name, so the side
    // effects are unknown. This is `unverified`, never `failed` — `failed` would auto-retry work that
    // may already have happened (review round 3).
    return { verdict: 'unverified', sessionId: reported, content, codes, denials, stdoutTail: tail, reason: `unclassified is_error: ${errors.join(' | ') || 'no errors[] detail'}` };
  }

  if (exitCode !== 0) return { verdict: 'unverified', sessionId: reported, content, codes, denials, stdoutTail: tail, reason: `exit ${exitCode} with a success-shaped envelope` };
  // An unknown subtype never counts as success: the CLI auto-updates (D15).
  if (subtype !== 'success') return { verdict: 'unverified', sessionId: reported, content, codes, denials, stdoutTail: tail, reason: `unknown subtype ${subtype || '(none)'}` };
  // A success envelope with no id leaves nothing to resume: accepting it would write an `active` record
  // whose next tick spawns a second conversation for the same card.
  if (reported === null) return { verdict: 'unverified', sessionId: null, content, codes, denials, stdoutTail: tail, reason: 'subtype success but the envelope reports no usable session_id' };
  return { verdict: denials.length > 0 ? 'degraded' : 'success', sessionId: reported, content, codes, denials, stdoutTail: tail };
}

export async function listDoubaoSessions(binary: string, workspaceDir: string, timeoutMs: number): Promise<SessionListing> {
  const result = await runWithTimeout(binary, [...doubaoSessionsArgs], workspaceDir, timeoutMs);
  if (result.timedOut) throw new DoubaoListingDeferred(`--list --all timed out after ${timeoutMs}ms`);
  if (result.code !== 0) throw new DoubaoListingDeferred(`--list --all failed (${result.code}): ${result.stderr.trim() || 'no diagnostic'}`);
  return parseSessionListing(result.stdout);
}

/**
 * Naming a conversation: `doubao rename <id> "name"` is the only naming the CLI exposes — there is no
 * `--name` at create time (probe: `doubao --help`, 2.39.1). The watcher renames right after a spawn instead
 * of asking the worker to do it: the running agent does not know its own session id, so a brief-level
 * instruction would have to guess it from the listing.
 *
 * The name starts with the card identifier, so the chat list reads as a list of cards. Anything after it is
 * the card's own title, trimmed: a browser tab and a CLI listing both truncate long names anyway.
 */
export function planChatRename(options: { sessionId: string; title: string; binary?: string }): string[] {
  return [options.binary ?? 'doubao', 'rename', options.sessionId, options.title];
}

/**
 * Measured on 2.39.1, not guessed: `doubao rename` answers `invalid_arguments: 会话名称不能超过 20 个字符`
 * (exit 2) for anything longer, counting characters rather than bytes. So the name has to fit in 20 and the
 * separator has to be one character — `NIN-564 — …` would spend three of them saying nothing.
 */
export const CHAT_NAME_LIMIT = 20;

/**
 * Batched by code point (`[...text]`), never `slice(0, 20)`: a card title with an emoji would otherwise be
 * cut through a surrogate pair and the CLI would be handed a broken string.
 */
export function chatNameFor(identifier: string, cardTitle: string | null | undefined): string {
  const title = [...(cardTitle ?? '').replace(/\s+/g, ' ').trim()];
  if (title.length === 0) return [...identifier].slice(0, CHAT_NAME_LIMIT).join('');
  const head = [...`${identifier} `];
  const room = CHAT_NAME_LIMIT - head.length;
  if (room <= 0) return [...identifier].slice(0, CHAT_NAME_LIMIT).join('');
  return head.concat(title.slice(0, room)).join('');
}

/**
 * Best effort on purpose: the run already happened and the registry already records the conversation, so a
 * rename that fails is a cosmetic problem, not a dispatch failure. It is reported once, by name, so it can be
 * fixed by hand (`doubao rename <id> "<card>"`) instead of being silently absent.
 */
export async function renameDoubaoSession(options: { sessionId: string; title: string; cwd: string; binary?: string; timeoutMs?: number }): Promise<{ ok: boolean; reason?: string }> {
  const [binary, ...args] = planChatRename(options);
  if (binary === undefined) return { ok: false, reason: 'rename has no binary' };
  // A missing binary or a rejected spawn lands here too: "cannot name the chat" is one problem, whether the
  // CLI said no or was not there at all.
  let result;
  try {
    result = await runWithTimeout(binary, args, options.cwd, options.timeoutMs ?? 30_000);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (result.timedOut) return { ok: false, reason: `rename exceeded ${String(options.timeoutMs ?? 30_000)}ms` };
  if (result.code !== 0) {
    const tail = (result.stderr || result.stdout || '').trim().split('\n').slice(-1)[0] ?? '';
    return { ok: false, reason: `rename exited ${String(result.code)}${tail === '' ? '' : `: ${tail}`}` };
  }
  return { ok: true };
}

/**
 * Build the Doubao invocation. Kept separate from the call so `--dry-run` can report the exact command
 * and decision without opening a session or taking a lock (§9.1).
 */
export function planDoubaoDispatch(options: DoubaoDispatchOptions): { mode: 'spawn' | 'resume'; command: string[] } {
  const binary = options.binary ?? 'doubao';
  const mode = options.sessionId === undefined ? 'spawn' : 'resume';
  const command = [
    binary,
    ...(options.sessionId === undefined ? [] : ['--resume', options.sessionId]),
    '-C', options.workspaceDir,
    '--permission-mode', options.permissionMode ?? 'always_allow',
    '-p', '-',
    '--output-format', 'json'
  ];
  return { mode, command };
}

export async function dispatchDoubao(options: DoubaoDispatchOptions): Promise<DoubaoDispatchOutcome> {
  const { mode, command } = planDoubaoDispatch(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
  const requestedSessionId = options.sessionId ?? null;
  const [binary, ...args] = command;
  if (binary === undefined) throw new Error('doubao dispatch has no binary');
  const canonical = await fsGuard(realpath(options.workspaceDir), 'realpath workspace');

  // Preflight: existence is a statement about the listing, so the listing has to be complete first.
  // A resume that skips this can only discover the truth after the id has been used.
  if (requestedSessionId !== null) {
    const listing = await listDoubaoSessions(binary, canonical, timeoutMs);
    if (!listing.complete) throw new DoubaoListingDeferred(listing.reason);
    if (!listing.sessions.some((entry) => entry.sessionId === requestedSessionId)) {
      throw new SessionMissingError(requestedSessionId, `Doubao session ${requestedSessionId} is not in --list --all for ${canonical}; refusing to resume into an id nobody holds`);
    }
  }

  if (options.dryRun === true) {
    return { mode, command, executed: false, verdict: 'dry-run', requestedSessionId, result: null };
  }

  const result = await runWithTimeoutInput(binary, args, canonical, timeoutMs, options.message);
  const classified = classifyDoubaoRun(result.stdout, result.code, result.timedOut);
  if (classified.verdict === 'session-missing') {
    throw new SessionMissingError(requestedSessionId ?? classified.sessionId ?? 'unknown', classified.reason ?? 'the conversation cannot be resumed');
  }
  if (result.timedOut) throw new Error(`DISPATCH_TIMEOUT: doubao dispatch exceeded ${timeoutMs}ms; child was terminated`);
  // A preempted run returns a verdict instead of throwing: the run *did* happen (a second writer took the
  // session), so the card needs a written verdict and a counted attempt. Throwing here left `pending` in
  // place and the attempt number unchanged, which is an unlimited retry of the same collision.
  // Echo check (§3.1): it runs after the work, so it can only report a mismatch, never prevent one.
  if (mode === 'resume' && classified.sessionId !== null && classified.sessionId !== requestedSessionId) {
    return { mode, command, executed: true, verdict: 'unverified', requestedSessionId, result: { ...classified, verdict: 'unverified', reason: `SESSION_CONFUSED: the resume reported ${classified.sessionId}, not ${requestedSessionId}; the transcript may sit in the wrong chat` } };
  }
  return { mode, command, executed: true, verdict: classified.verdict, requestedSessionId, result: classified };
}

/**
 * The brief a Doubao worker receives on stdin. It names the role files and every skill it may need,
 * because a headless run discloses neither (probes 21, 24/24b).
 */
export function doubaoBrief(dispatch: Dispatch): string {
  const event = dispatch.issueId === undefined ? dispatch.message : `${dispatch.message} (issue ${dispatch.issueId})`;
  const skills = doubaoSkillNames.map((name) => `- ${name} → ~/.agents/skills/${name}/SKILL.md`).join('\n');
  return [
    `You are the project worker for this dispatcher event: ${event}.`,
    '',
    'Read before acting, in this order:',
    '1. ~/.project-coordinator/WORKER.md — your standing orders, scope and boundaries.',
    '2. ~/.project-coordinator/COORDINATOR.md — the dispatcher protocol and the event vocabulary.',
    '',
    'Headless runs here do not auto-disclose skills. If the event needs one, read its file first:',
    skills,
    '',
    'If a skill you need is missing from that list, say so in a Linear comment on the issue instead of guessing.',
    'Work only the Linear issue this event names. Post evidence as Linear comments on that issue; do not ask questions in chat.',
    'When the work is complete, move the card to ReadyForReview and reply in at most 10 lines.'
  ].join('\n');
}

/** Numeric codes only: the surrounding prose is a CLI string that may be reworded at any release. */
export function extractCodes(errors: string[]): string[] {
  const found: string[] = [];
  for (const error of errors) {
    // Lookarounds, not consumed separators: `错误码 712017001，` is followed by a Chinese comma, and a
    // pattern that eats it would miss the next code in the same string.
    for (const match of error.matchAll(/(?<!\d)(\d{9})(?!\d)/g)) {
      const code = match[1];
      if (code !== undefined && !found.includes(code)) found.push(code);
    }
  }
  return found;
}

function tailOf(stdout: string, limit = 2_000): string {
  return stdout.length > limit ? stdout.slice(-limit) : stdout;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readContent(value: unknown): string | null {
  if (typeof value === 'string') return value;
  const record = asRecord(value);
  const content = record?.['content'];
  return typeof content === 'string' ? content : null;
}

function readDenials(value: unknown): string[] {
  // Absent is not the same as "no denials": a present-but-unreadable field is itself a degradation signal,
  // because a denial that cannot be named still means the run was refused something.
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return ['unreadable permission_denials'];
  return value.map((item) => {
    const record = asRecord(item);
    const prompt = record?.['prompt'];
    if (typeof prompt === 'string') return prompt;
    return typeof item === 'string' ? item : JSON.stringify(item);
  });
}
