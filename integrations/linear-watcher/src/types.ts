export type RegistryStatus = 'active' | 'idle' | 'deactivated';

export interface RegistryAgent {
  projectId: string;
  issueIds: string[];
  sessionId: string;
  status: RegistryStatus;
  updatedAt: string;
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

export interface Options {
  projectDir: string;
  workspaceDir: string;
  statePath: string;
  lockPath: string;
  monitorConfigPath: string;
  projectId: string;
  everyMs?: number;
  dryRun: boolean;
}
