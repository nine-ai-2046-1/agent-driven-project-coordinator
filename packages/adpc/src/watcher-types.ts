export type WatcherStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'stale' | 'failed';

export interface WatcherOwner {
  schemaVersion: 1;
  projectKey: string;
  canonicalCwd: string;
  pid: number;
  processStartToken: string;
  executablePath: string;
  adpcVersion: string;
  intervalMs: number;
  startedAt: string;
}

export interface WatcherSweep {
  at: string;
  pids: number[];
  source: 'start' | 'stop';
}

export interface WatcherManifest extends WatcherOwner {
  status: WatcherStatus;
  heartbeatAt: string | null;
  endedAt: string | null;
  logPath: string;
  enginePath: string;
  lastError: string | null;
  lastSweep?: WatcherSweep;
  /** 4.8: the Linear project this watcher polls, or null when it polls every assigned issue. */
  projectId?: string | null;
  /** 3.3: how the scope was resolved at start; absent on records written before 0.2.2. */
  scope?: 'all' | 'project';
  /** Which dispatcher this watcher actually runs; absent on records written before 0.2.3 means opencode. */
  harness?: 'opencode' | 'doubao';
}

export interface ProcessIdentity {
  pid: number;
  startToken: string;
  command: string;
}
