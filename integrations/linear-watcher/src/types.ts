export type RegistryStatus = 'active' | 'idle' | 'deactivated';

export interface RegistryAgent {
  projectId: string;
  issueIds: string[];
  sessionId: string;
  status: RegistryStatus;
  updatedAt: string;
  /** Written by the watcher when a dispatch run ends; audit trail only, never used for liveness. */
  lastRun?: { reason: 'completed' | 'timeout' | 'error'; exitCode?: number; at: string };
}

export interface Registry {
  version: number;
  workspace: string;
  agents: RegistryAgent[];
}

export interface LinearViewer {
  id: string;
  name?: string;
  email?: string;
}

export interface LinearIssue {
  id: string;
  uuid: string;
  identifier: string;
  title: string;
  /** Card description. Optional because an older CLI does not return it; the brief then says so in-band. */
  body?: string;
  /** Label names, used for per-card knobs such as `timeout:90m`. */
  labels?: string[];
  createdAt: string;
  /**
   * The card's workflow state. Empty only when {@link statusUnknown} is set: linear-cli intermittently returns a
   * node with every relation intact except `status`/`statusType` (null), so "no status" here means "could not
   * read it this tick", never "the card has no state".
   */
  status: string;
  statusType: string;
  /**
   * Set when the listing returned this card without a readable `status`/`statusType`.
   *
   * The card is still *real* — its id, project, assignee and timestamps came back — so it must keep its place in
   * the queue and in `lastSeenStatus`; but nothing may act on it until the status is readable again. Throwing on
   * the null (the previous behaviour) turned one unreadable node into a dead tick: measured 2026-12-21, seven
   * consecutive `POLL_ERROR issues[37].status must be a non-empty string` with zero dispatches, on every restart.
   */
  statusUnknown?: true;
  projectId: string;
  project: string;
  /**
   * Assignee user id, when the CLI reports one. Used by the role-gated feedback statuses to tell "the card is
   * mine to answer" from "the card is mine to review". Optional: the role gate falls back to "this card came
   * from the `--assignee me` listing", so a CLI that stops sending the field degrades instead of going silent.
   */
  assigneeId?: string;
}

export interface LinearComment {
  id: string;
  body: string;
  createdAt: string;
  author: { id: string; name?: string };
}

export interface WatcherState {
  version: 1;
  processedComments: Record<string, string>;
  pendingNewIssues: Record<string, string[]>;
  /** Rotation cursor for the all-projects scan: the project the next tick starts from (§3.7). */
  scopeCursor?: string;
  /** Identifier -> consecutive ticks that deferred it. Used to escalate once instead of logging forever. */
  consecutiveDeferred?: Record<string, number>;
  /** Audit trail of every identifier ever queued as NEW-ISSUE. Never used as the queue gate. */
  dispatchedNewIssues: string[];
  observedBusyCounts: Record<string, number>;
  /**
   * Identifier -> has been dispatched as NEW-ISSUE *while in a queue status*. Cleared as soon as the card
   * is observed outside that status, which is what makes `rejected -> Backlog` dispatchable again without
   * re-running a card that simply sat in Backlog (NIN-413 / G3).
   */
  backlogDispatched: Record<string, true>;
  /** Identifier -> last status name observed by the poll. Drives transition detection for REVISION. */
  lastSeenStatus: Record<string, string>;
  /** One-shot marker: the 0.1.3 audit trail has already been folded into `backlogDispatched`. */
  backlogSeeded: boolean;
  /** 2.14: the CLI version last seen, and which versions have already been announced. */
  cliVersion?: string | null;
  versionWarnings?: Record<string, true>;
  /**
   * Identifier -> the exact `TIMEOUT_CONFIG_IGNORED` text already reported for it.
   *
   * A bad `timeout:` label or a broken runtime file is read on every tick for every card, so logging it
   * unconditionally turned one typo into a line per card per tick. It is logged once per *change* instead,
   * the same rule the version notice follows — and it is persisted, so a restart does not replay the flood.
   */
  timeoutConfigIgnored?: Record<string, string>;
  /** The last runtime-config complaint that was logged, so a broken file is announced once per change. */
  runtimeConfigProblem?: string;
  /**
   * The projectless identifiers already announced, sorted.
   *
   * The filter runs on every listing, so an unowned card that stays unowned would print `ISSUE_NO_PROJECT` every
   * poll — the same flood `TIMEOUT_CONFIG_IGNORED` was changed to avoid. Announced when the *set* changes, cleared
   * when there is nothing left to report, so a card that is fixed and breaks again is announced again.
   */
  projectlessReported?: string[];
  /** identifier -> the last note code posted for it (and when), so one fact is not re-posted every tick. */
  /** Issue id -> note code -> ISO timestamp of the last comment posted for that code. */
  notes?: Record<string, Record<string, string>>;
}

/**
 * Which Linear status names mean what to the watcher. Names (not state types) are the default because the
 * NIN workflow uses `ReviewRejected` as a real instruction, and Linear's `unstarted` type covers `Todo`,
 * `Backlog` and `ReviewRejected` alike. Every list is overridable per deployment (`--queue-status`,
 * `--feedback-status`, `--revision-status`) so a renamed workflow is a config change, not a code change.
 */
export interface StatusPolicy {
  /** Entering one of these queues NEW-ISSUE work. Leaving and re-entering queues it again. */
  queue: string[];
  /** A new non-viewer comment here is delivered as FEEDBACK. */
  feedback: string[];
  /** Entering one of these delivers REVISION without waiting for a comment (a human rejection is an instruction). */
  revision: string[];
  /**
   * Per-status role gate for comment feedback. The hand-off statuses are two-way conversations, so "a new
   * comment" is not enough: whoever wrote it, the side that owes an answer is decided by who the viewer is
   * on *that* card.
   *
   * Each entry is **one-sided**: it names the side that owes the answer and says nothing about the other.
   *
   *  - `assignee`: the viewer holds the card, so a `ReviewHaveFeedback` (the creator's change request) reaches
   *    the person who has to act on it. A card the viewer both filed and holds is still a conversation with
   *    somebody outside — `commentDispatch` drops the viewer's own comments — so it is not muted here.
   *  - `creator`: the viewer filed the card, so an `AssigneeHaveFeedback` (the assignee's report or question)
   *    reaches the asker. Do not add "and not the other side": that exclusion is what silenced the self-filed
   *    card, and it buys nothing, because the creator loop skips every card in the assigned listing, so the
   *    two gates can never fire on the same comment.
   *
   * A status with no entry is ungated (any new non-viewer comment dispatches), which is the old behaviour
   * for `InProgress` / `InReview` / `ReviewRejected`.
   */
  feedbackRoles?: Record<string, 'assignee' | 'creator'>;
}

/**
 * `ReadyForReview` is deliberately **not** a feedback status. It is the reviewer's reading zone: people
 * type "LGTM", "睇過 OK", "等我睇下" there, and none of that is work. The instruction is the status move —
 * drag it to `InProgress` (lazy path) or `ReviewRejected` (formal path) — so a comment only counts once the
 * card has actually been moved back. Feedback on `ReadyForReview` used to dispatch, which meant every
 * "LGTM" spun the worker up again (0.1.5).
 */
export const DEFAULT_STATUS_POLICY: StatusPolicy = {
  queue: ['Backlog'],
  feedback: ['InProgress', 'InReview', 'ReviewRejected', 'ReviewHaveFeedback', 'AssigneeHaveFeedback', 'ReviewAccepted'],
  revision: ['ReviewRejected'],
  /**
   * The hand-off statuses were the quietest ones in the whole board before this: `ReviewHaveFeedback` and
   * `AssigneeHaveFeedback` were in none of the three lists, so a reviewer could write a page of instructions
   * and nobody was ever woken (NIN-563 / NIN-575, 2026-12-17). `ReviewAccepted` is included on purpose even
   * though acceptance usually carries no comment: a requestor who says "accepted, but also…" is still an
   * instruction, and reading a card that turns out to be empty costs one `comment list`.
   *
   * The gates are one-sided on purpose — the reasoning lives once, on `StatusPolicy.feedbackRoles`, so this
   * default cannot drift from the type's contract.
   */
  feedbackRoles: { ReviewHaveFeedback: 'assignee', AssigneeHaveFeedback: 'creator' }
};

export interface LivenessPolicy {
  /** Registry `active` records older than this are treated as stale instead of blocking dispatch forever. */
  busyTtlMs: number;
  /** Upper bound for one `opencode run` dispatch so a wedged agent cannot block every later poll. */
  dispatchTimeoutMs: number;
}

export interface Options {
  projectDir: string;
  workspaceDir: string;
  statePath: string;
  lockPath: string;
  monitorConfigPath: string;
  /**
   * `undefined` means "every issue assigned to me", which is D5's default. It is deliberately not a
   * sentinel string: a `''` or `'ALL'` would flow into `--project` and into the state keys, and one of
   * those would silently become a project that does not exist.
   */
  projectId?: string;
  /** Explicit opt-in for the all-projects scope, so an expansion is a decision and not a typo (§2.2). */
  allProjects?: boolean;
  everyMs?: number;
  dryRun: boolean;
  busyTtlMs?: number;
  dispatchTimeoutMs?: number;
  /** Defaults to DEFAULT_STATUS_POLICY; every list is overridable from the CLI. */
  statusPolicy?: StatusPolicy;
  /**
   * Which dispatcher this tick uses. `opencode` stays the default so an existing install is unaffected by the
   * fourth harness existing; `doubao` is opted into at start (`--harness doubao`).
   */
  harness?: 'opencode' | 'doubao';
  /** Worker CLI binary for the Doubao harness. */
  binary?: string;
}
