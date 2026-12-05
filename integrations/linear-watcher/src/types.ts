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
  createdAt: string;
  status: string;
  statusType: string;
  projectId: string;
  project: string;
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
  dispatchedNewIssues: string[];
  observedBusyCounts: Record<string, number>;
}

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
  projectId: string;
  everyMs?: number;
  dryRun: boolean;
  busyTtlMs?: number;
  dispatchTimeoutMs?: number;
}
