import type { LinearComment, LinearIssue, LinearViewer, Options, Registry, RegistryAgent, StatusPolicy, WatcherState } from './types.js';
import { DEFAULT_STATUS_POLICY } from './types.js';
import { readRegularFile } from './process.js';

const projectIdPattern = /^P-[A-Z]+-\d+$/;
// The user names a project canonically (`--project-id P-NIN-22`), but Linear's CLI reports a card's project
// as its provider UUID (`linear issue get NIN-549 --json` → `"projectId": "60acdb6f-…"`, and `project get`
// carries no `identifier` at all). Queue buckets are keyed by whatever the CLI said, so state written on the
// default `--all-projects` path holds UUID keys. A validator stricter than the writer meant the first tick
// wrote a state the second tick could not parse: "pending project key 60acdb6f-… is invalid", every tick,
// forever. Both shapes are therefore legal wherever the *writer* may supply a provider key — the queue keys,
// the registry and the advisory rotation cursor. Only `--project-id` itself stays strict, because that one is
// typed by a human.
const stateKeyPattern = /^(?:P-[A-Z]+-\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const issueIdPattern = /^[A-Z]+-\d+$/;
// `ses_…` is the OpenCode harness's conversation id; the Doubao harness reports a numeric chat id
// (`session_id: "38461022613229314"`). Both land in the same registry field, so a pattern that only knew the
// first shape turned a real Doubao dispatch into "registry.agents[0].sessionId is invalid" forever. The gate
// is now the safe charset a session id may use — not a shape guess, which would poison the registry again for
// the next harness (a shorter numeric id, or a `chat-abc` style one) exactly the way the P-key guess did.
const sessionIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const isoPattern = /^\d{4}-\d{2}-\d{2}T/;

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}
function optionalText(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  return text(value, label);
}
/**
 * `status`/`statusType` are the one pair linear-cli drops on a partial response: the node still carries id, title,
 * project, assignee and dates, but the two state fields come back `null` (measured 2026-12-21 on
 * `linear issue list --assignee me`: 11 of 20 nodes, and a different NIN-* each call). Absent/null/blank therefore
 * mean "unreadable this tick", not a schema change; any *other* non-string is still a schema change and throws.
 */
function stateField(value: unknown, label: string): { value: string; unknown: boolean } {
  if (value === undefined || value === null) return { value: '', unknown: true };
  if (typeof value !== 'string') throw new Error(`${label} must be a string when present`);
  if (value.trim() === '') return { value: '', unknown: true };
  return { value, unknown: false };
}
function timestamp(value: unknown, label: string): string {
  const result = text(value, label);
  if (!isoPattern.test(result) || Number.isNaN(Date.parse(result))) throw new Error(`${label} must be an ISO timestamp`);
  return result;
}

export function parseJson(raw: string, label: string): unknown {
  try { return JSON.parse(raw); } catch { throw new Error(`${label} returned invalid JSON`); }
}

export function parseViewer(value: unknown): LinearViewer {
  const root = record(value, 'viewer response');
  const nested = root['data'];
  const item = record(nested === undefined ? root : nested, 'viewer');
  const name = optionalText(item['name'], 'viewer.name');
  const email = optionalText(item['email'], 'viewer.email');
  return { id: text(item['id'], 'viewer.id'), ...(name === undefined ? {} : { name }), ...(email === undefined ? {} : { email }) };
}

export function parseIssues(value: unknown): LinearIssue[] {
  const root = record(value, 'issue response');
  const candidates = root['issues'] ?? root['data'];
  return array(candidates, 'issues').map((entry, index) => {
    const item = record(entry, `issues[${index}]`);
    const id = text(item['id'], `issues[${index}].id`);
    const identifier = text(item['identifier'] ?? id, `issues[${index}].identifier`);
    if (!issueIdPattern.test(identifier)) throw new Error(`issues[${index}].identifier is invalid`);
    // A card with no project is legal in Linear — `linear issue create` makes one unless you pass `--project` — and
    // it must never stop the tick. Throwing here turned one such card into `POLL_ERROR issues[0].projectId must be
    // a non-empty string` on every poll, so no card in scope was dispatched at all (2026-12-17, NIN-549/NIN-567).
    // "Empty means no project" is deliberately narrow: absent, `null`, `''` and a blank string are the shapes the
    // CLI uses for "none". Anything else non-string — a number, an object, a nested record — is a schema change we
    // have not seen, and silently treating it as "no project" would skip every card in the listing while printing a
    // remedy that does not apply. Those still throw, so a parser failure looks like a parser failure.
    const rawProjectId = item['projectId'];
    if (rawProjectId !== undefined && rawProjectId !== null && typeof rawProjectId !== 'string') {
      throw new Error(`issues[${index}].projectId must be a string when present`);
    }
    const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
    if (projectId.includes('/')) throw new Error(`issues[${index}].projectId must be canonical`);
    const status = stateField(item['status'], `issues[${index}].status`);
    const statusType = stateField(item['statusType'], `issues[${index}].statusType`);
    const statusUnknown = status.unknown || statusType.unknown;
    return {
      id, uuid: text(item['uuid'] ?? id, `issues[${index}].uuid`), identifier,
      title: text(item['title'], `issues[${index}].title`),
      // `description` is the card body. Absent on some CLI versions, so it is optional rather than required:
      // the brief states in-band when it could not be read instead of pretending the card was empty.
      ...(typeof item['description'] === 'string' ? { body: item['description'] } : {}),
      ...(Array.isArray(item['labels']) ? { labels: item['labels'].map((label) => text(label, `issues[${index}].labels[]`)) } : {}),
      createdAt: timestamp(item['createdAt'], `issues[${index}].createdAt`),
      // A partial node is kept, not dropped: the card is real and the queue (and `lastSeenStatus`) must not lose
      // it just because one field went missing. `statusUnknown` is what stops every consumer from acting on it.
      status: status.value,
      statusType: statusType.value,
      ...(statusUnknown ? { statusUnknown: true as const } : {}),
      projectId,
      project: typeof item['project'] === 'string' && item['project'] !== '' ? item['project'] : projectId,
      // Lenient on purpose. `assigneeId` is `null` for an unassigned card, and a shape we have not seen must
      // not be able to kill a tick the way a blank `projectId` did (2026-12-17): the role gate has a
      // membership fallback, so an unreadable id costs precision on one card, not the whole poll.
      ...(typeof item['assigneeId'] === 'string' && item['assigneeId'] !== '' ? { assigneeId: item['assigneeId'] } : {})
    };
  });
}

export function parseComments(value: unknown): LinearComment[] {
  const root = record(value, 'comment response');
  return array(root['comments'] ?? root['data'], 'comments').map((entry, index) => {
    const item = record(entry, `comments[${index}]`);
    let authorId: string;
    let authorName: string | undefined;
    if (typeof item['author'] === 'string') {
      authorName = item['author'];
      authorId = text(item['authorId'] ?? item['author'], `comments[${index}].authorId`);
    } else {
      const author = record(item['author'], `comments[${index}].author`);
      authorId = text(author['id'], `comments[${index}].author.id`);
      authorName = optionalText(author['name'], `comments[${index}].author.name`);
    }
    return {
      id: text(item['id'], `comments[${index}].id`),
      body: text(item['body'] ?? '', `comments[${index}].body`),
      createdAt: timestamp(item['createdAt'], `comments[${index}].createdAt`),
      author: { id: authorId, ...(authorName === undefined ? {} : { name: authorName }) }
    };
  });
}

export function parseRegistry(value: unknown): Registry {
  const root = record(value, 'registry');
  const version = root['version'];
  if (version !== 1) throw new Error('unsupported registry version');
  const agents = array(root['agents'], 'registry.agents').map((entry, index): RegistryAgent | undefined => {
    const item = record(entry, `registry.agents[${index}]`);
    const projectId = text(item['projectId'], `registry.agents[${index}].projectId`);
    // Same duality as the queue keys: a card scoped by `--project-id P-NIN-22` yields the canonical key, but the
    // default `--all-projects` path only ever sees the provider UUID. The registry is written by the dispatcher
    // from that value, so a P-key-only validator made the *first real dispatch* poison the file:
    // "registry.agents[0].projectId is invalid" on every tick afterwards, with the watcher alive but idle.
    if (!stateKeyPattern.test(projectId)) throw new Error(`registry.agents[${index}].projectId is invalid`);
    // A Doubao dispatch writes its record *before* the run has reported a session id, so between
    // `pending.phase: "intent"` and the first real id the file legitimately holds `sessionId: null` while the
    // card is being worked on (measured on NIN-604: 04:32:30 → 04:51:52, and again on NIN-605 in flight).
    // Throwing there turned one live dispatch into `registry.agents[7].sessionId must be a non-empty string`
    // and killed the *whole* tick — every card starved because one was in flight (the NIN-581 failure mode,
    // re-measured 2026-12-18 05:01Z on `adpc watcher dry-run`). A record with no id yet is dropped from this
    // reader, the same way a malformed `lastRun` is: this parser cannot invent an id, and it is not the
    // authority for the Doubao path (the v2 store in `registry-store.ts`, which types the field
    // `string | null`, writes and reads it). `null`/absent/`''` mean "no id yet"; any other non-string is a
    // schema change we have not seen and still throws so a parser failure looks like a parser failure.
    const rawSessionId = item['sessionId'];
    if (rawSessionId === undefined || rawSessionId === null || rawSessionId === '') return undefined;
    const sessionId = text(rawSessionId, `registry.agents[${index}].sessionId`);
    if (!sessionIdPattern.test(sessionId)) throw new Error(`registry.agents[${index}].sessionId is invalid`);
    const status = text(item['status'], `registry.agents[${index}].status`);
    if (!['active', 'idle', 'deactivated'].includes(status)) throw new Error(`registry.agents[${index}].status is invalid`);
    const issueIds = array(item['issueIds'], `registry.agents[${index}].issueIds`).map((id, i) => {
      const parsed = text(id, `registry.agents[${index}].issueIds[${i}]`);
      if (!issueIdPattern.test(parsed)) throw new Error(`registry.agents[${index}].issueIds[${i}] is invalid`);
      return parsed;
    });
    // Freshness is a liveness signal, not a schema invariant: `isFreshActive` treats an unparseable
    // value as stale, so rejecting the whole registry here would turn one bad timestamp into a
    // permanent starve (the NIN-389 failure mode). Keep the non-empty-string check only.
    // An empty string is corrupt rather than fatal: freshness treats it as stale (fail open).
    const updatedAt = item['updatedAt'];
    if (typeof updatedAt !== 'string') throw new Error(`registry.agents[${index}].updatedAt must be a string`);
    // `lastRun` is an audit annotation written by the watcher itself: a malformed one must not fail the
    // whole registry read (that would turn one bad note into a permanent starve), so it is dropped instead.
    let lastRun: RegistryAgent['lastRun'];
    const rawLastRun = item['lastRun'];
    if (rawLastRun && typeof rawLastRun === 'object' && !Array.isArray(rawLastRun)) {
      const note = rawLastRun as Record<string, unknown>;
      const reason = note['reason'];
      const at = note['at'];
      const exitCode = note['exitCode'];
      if ((reason === 'completed' || reason === 'timeout' || reason === 'error') && typeof at === 'string' && (exitCode === undefined || typeof exitCode === 'number')) {
        lastRun = { reason, ...(exitCode === undefined ? {} : { exitCode }), at };
      }
    }
    return { projectId, issueIds, sessionId, status: status as 'active' | 'idle' | 'deactivated', updatedAt, ...(lastRun ? { lastRun } : {}) };
  });
  return { version: 1, workspace: text(root['workspace'], 'registry.workspace'), agents: agents.filter((agent): agent is RegistryAgent => agent !== undefined) };
}

export function parseState(value: unknown): WatcherState {
  const root = record(value, 'state');
  if (root['version'] !== 1) throw new Error('unsupported watcher state version');
  const processed = record(root['processedComments'], 'state.processedComments');
  const pending = record(root['pendingNewIssues'], 'state.pendingNewIssues');
  const busy = record(root['observedBusyCounts'], 'state.observedBusyCounts');
  const processedComments: Record<string, string> = {};
  for (const [key, value] of Object.entries(processed)) {
    if (!issueIdPattern.test(key)) throw new Error(`processed comment issue key ${key} is invalid`);
    processedComments[key] = text(value, `processedComments.${key}`);
  }
  const pendingNewIssues: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(pending)) {
    if (!stateKeyPattern.test(key)) throw new Error(`pending project key ${key} is invalid`);
    pendingNewIssues[key] = array(value, `pendingNewIssues.${key}`).map((id) => {
      const parsed = text(id, 'pending issue');
      if (!issueIdPattern.test(parsed)) throw new Error('pending issue identifier is invalid');
      return parsed;
    });
  }
  const observedBusyCounts: Record<string, number> = {};
  for (const [key, value] of Object.entries(busy)) {
    if (!stateKeyPattern.test(key) || !Number.isSafeInteger(value) || (value as number) < 0) throw new Error('observed busy count is invalid');
    observedBusyCounts[key] = value as number;
  }
  const dispatchedNewIssues = array(root['dispatchedNewIssues'], 'state.dispatchedNewIssues').map((id) => {
    const parsed = text(id, 'dispatched issue');
    if (!issueIdPattern.test(parsed)) throw new Error('dispatched issue identifier is invalid');
    return parsed;
  });
  // Both additions are optional and parsed leniently: an install upgraded from 0.1.3 has neither, and one
  // corrupt entry must not brick the poll (the same fail-open rule the registry timestamp follows).
  const backlogDispatched: Record<string, true> = {};
  const rawBacklog = root['backlogDispatched'];
  if (rawBacklog && typeof rawBacklog === 'object' && !Array.isArray(rawBacklog)) {
    for (const [key, value] of Object.entries(rawBacklog as Record<string, unknown>)) {
      if (issueIdPattern.test(key) && value === true) backlogDispatched[key] = true;
    }
  }
  const lastSeenStatus: Record<string, string> = {};
  const rawSeen = root['lastSeenStatus'];
  if (rawSeen && typeof rawSeen === 'object' && !Array.isArray(rawSeen)) {
    for (const [key, value] of Object.entries(rawSeen as Record<string, unknown>)) {
      if (issueIdPattern.test(key) && typeof value === 'string' && value.length > 0) lastSeenStatus[key] = value;
    }
  }
  const versionWarnings: Record<string, true> = {};
  const rawWarnings = root['versionWarnings'];
  if (rawWarnings && typeof rawWarnings === 'object' && !Array.isArray(rawWarnings)) {
    for (const [key, value] of Object.entries(rawWarnings as Record<string, unknown>)) if (value === true) versionWarnings[key] = true;
  }
  const notes: Record<string, Record<string, string>> = {};
  const rawNotes = root['notes'];
  if (rawNotes && typeof rawNotes === 'object' && !Array.isArray(rawNotes)) {
    for (const [key, value] of Object.entries(rawNotes as Record<string, unknown>)) {
      if (!issueIdPattern.test(key) || !value || typeof value !== 'object') continue;
      const entry = value as Record<string, unknown>;
      // Old shape (0.2.1): one slot `{code, at}` per card. Read it, then write the new per-code map below.
      if (typeof entry['code'] === 'string' && typeof entry['at'] === 'string') { notes[key] = { [entry['code']]: entry['at'] }; continue; }
      const perCode: Record<string, string> = {};
      for (const [code, at] of Object.entries(entry)) if (typeof at === 'string') perCode[code] = at;
      if (Object.keys(perCode).length > 0) notes[key] = perCode;
    }
  }
  const cliVersion = typeof root['cliVersion'] === 'string' ? root['cliVersion'] : null;
  // 0.3.2: the "announce once per change" bookkeeping has to survive the tick that wrote it. Both fields are set
  // by the poll and read again on the next one; dropping them here made the dedupe per-process in practice, so a
  // runtime file that stayed broken still logged a line on every poll (PR #36 review, should-fix 2).
  const runtimeConfigProblem = typeof root['runtimeConfigProblem'] === 'string' && root['runtimeConfigProblem'].length > 0 ? root['runtimeConfigProblem'] : undefined;
  const rawProjectless = root['projectlessReported'];
  const projectlessReported = Array.isArray(rawProjectless) ? rawProjectless.filter((id): id is string => typeof id === 'string' && issueIdPattern.test(id)) : [];
  const timeoutConfigIgnored: Record<string, string> = {};
  const rawIgnoredConfig = root['timeoutConfigIgnored'];
  if (rawIgnoredConfig && typeof rawIgnoredConfig === 'object' && !Array.isArray(rawIgnoredConfig)) {
    for (const [key, value] of Object.entries(rawIgnoredConfig as Record<string, unknown>)) {
      if (issueIdPattern.test(key) && typeof value === 'string' && value.length > 0) timeoutConfigIgnored[key] = value;
    }
  }
  // 3.7: the rotation cursor and the defer counters are advisory. A bogus cursor means "start from the top",
  // not "refuse to poll", so both are read leniently.
  const scopeCursor = typeof root['scopeCursor'] === 'string' && stateKeyPattern.test(root['scopeCursor']) ? root['scopeCursor'] : undefined;
  const consecutiveDeferred: Record<string, number> = {};
  const rawDeferred = root['consecutiveDeferred'];
  if (rawDeferred && typeof rawDeferred === 'object' && !Array.isArray(rawDeferred)) {
    for (const [key, value] of Object.entries(rawDeferred as Record<string, unknown>)) {
      if (issueIdPattern.test(key) && Number.isSafeInteger(value) && (value as number) >= 0) consecutiveDeferred[key] = value as number;
    }
  }
  return { version: 1, processedComments, pendingNewIssues, dispatchedNewIssues, observedBusyCounts, backlogDispatched, lastSeenStatus, backlogSeeded: root['backlogSeeded'] === true, cliVersion, versionWarnings, notes, ...(scopeCursor === undefined ? {} : { scopeCursor }), ...(Object.keys(consecutiveDeferred).length === 0 ? {} : { consecutiveDeferred }), ...(runtimeConfigProblem === undefined ? {} : { runtimeConfigProblem }), ...(Object.keys(timeoutConfigIgnored).length === 0 ? {} : { timeoutConfigIgnored }), ...(projectlessReported.length === 0 ? {} : { projectlessReported }) };
}

export function emptyState(): WatcherState {
  return { version: 1, processedComments: {}, pendingNewIssues: {}, dispatchedNewIssues: [], observedBusyCounts: {}, backlogDispatched: {}, lastSeenStatus: {}, backlogSeeded: false, cliVersion: null, versionWarnings: {}, notes: {} };
}

export function parseDuration(raw: string): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(raw);
  if (!match) throw new Error('interval must be a positive duration like 5m');
  const amount = Number(match[1]);
  const multiplier = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 's'|'m'|'h'|'d'];
  const value = amount * multiplier;
  if (!Number.isSafeInteger(value) || value <= 0 || value > 30 * 86_400_000) throw new Error('interval must be between 1s and 30d');
  return value;
}

export async function loadValidatedState(path: string): Promise<WatcherState> {
  try { return parseState(parseJson(await readRegularFile(path), 'state')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState(); throw error; }
}

export function parseArgs(argv: string[], defaults: Omit<Options, 'everyMs' | 'dryRun' | 'busyTtlMs' | 'dispatchTimeoutMs' | 'statusPolicy' | 'harness' | 'binary'>): Options {
  let everyMs: number | undefined;
  let dryRun = false;
  let busyTtlMs = envDuration('ADPC_BUSY_TTL');
  let dispatchTimeoutMs = envDuration('ADPC_DISPATCH_TIMEOUT');
  const statusPolicy: StatusPolicy = { ...DEFAULT_STATUS_POLICY, queue: [...DEFAULT_STATUS_POLICY.queue], feedback: [...DEFAULT_STATUS_POLICY.feedback], revision: [...DEFAULT_STATUS_POLICY.revision] };
  const options: Options = { ...defaults, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--queue-status' || arg === '--feedback-status' || arg === '--revision-status') {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a comma-separated status name list`);
      const names = value.split(',').map((name) => name.trim()).filter((name) => name.length > 0);
      if (names.length === 0) throw new Error(`${arg} requires at least one status name`);
      const key = arg === '--queue-status' ? 'queue' : arg === '--feedback-status' ? 'feedback' : 'revision';
      statusPolicy[key] = names;
    } else if (arg === '--assignee-feedback-status' || arg === '--creator-feedback-status') {
      // The role gates are names too, so a workspace that renamed its hand-off statuses must be able to move
      // the gate with them; otherwise the shipped map quietly matches nothing and the status goes silent again.
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a comma-separated status name list`);
      const names = value.split(',').map((name) => name.trim()).filter((name) => name.length > 0);
      if (names.length === 0) throw new Error(`${arg} requires at least one status name`);
      const role = arg === '--assignee-feedback-status' ? 'assignee' : 'creator';
      statusPolicy.feedbackRoles = { ...(statusPolicy.feedbackRoles ?? {}) };
      for (const name of names) statusPolicy.feedbackRoles[name] = role;
    } else if (arg === '--every') {
      const value = argv[++i];
      if (!value) throw new Error('--every requires an interval');
      everyMs = parseDuration(value);
    } else if (arg === '--busy-ttl') {
      const value = argv[++i];
      if (!value) throw new Error('--busy-ttl requires a duration');
      busyTtlMs = parseDuration(value);
    } else if (arg === '--dispatch-timeout') {
      const value = argv[++i];
      if (!value) throw new Error('--dispatch-timeout requires a duration');
      dispatchTimeoutMs = parseDuration(value);
    } else if (arg === '--project-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--project-dir requires a path');
      options.projectDir = value;
    } else if (arg === '--workspace-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--workspace-dir requires a path');
      options.workspaceDir = value;
    } else if (arg === '--state-path') {
      const value = argv[++i];
      if (!value) throw new Error('--state-path requires a path');
      options.statePath = value;
    } else if (arg === '--lock-path') {
      const value = argv[++i];
      if (!value) throw new Error('--lock-path requires a path');
      options.lockPath = value;
    } else if (arg === '--monitor-config') {
      const value = argv[++i];
      if (!value) throw new Error('--monitor-config requires a path');
      options.monitorConfigPath = value;
    } else if (arg === '--project-id') {
      const value = argv[++i];
      if (!value || !projectIdPattern.test(value)) throw new Error('--project-id must be canonical like P-NIN-22');
      options.projectId = value;
    } else if (arg === '--all-projects') {
      options.allProjects = true;
    } else if (arg === '--scope') {
      // One spelled-out scope for the child process: `all` or a canonical project id. Two booleans travelling
      // as separate argv pairs is how `--all-projects` and `--project-id` end up both set.
      const value = argv[++i];
      if (value === 'all') options.allProjects = true;
      else if (value !== undefined && projectIdPattern.test(value)) options.projectId = value;
      else throw new Error('--scope must be all or canonical like P-NIN-22');
    } else if (arg === '--harness') {
      const value = argv[++i];
      if (value !== 'opencode' && value !== 'doubao') throw new Error('--harness must be opencode or doubao');
      options.harness = value;
    } else if (arg === '--binary') {
      const value = argv[++i];
      if (!value) throw new Error('--binary requires a path or a command name');
      options.binary = value;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      throw new Error('HELP');
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.allProjects === true && options.projectId !== undefined) throw new Error('SCOPE_CONFLICT: --all-projects and --project-id are mutually exclusive');
  return { ...options, ...(everyMs === undefined ? {} : { everyMs }), ...(busyTtlMs === undefined ? {} : { busyTtlMs }), ...(dispatchTimeoutMs === undefined ? {} : { dispatchTimeoutMs }), statusPolicy, dryRun };
}

function envDuration(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  return parseDuration(raw);
}
