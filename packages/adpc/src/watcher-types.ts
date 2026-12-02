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

export interface WatcherManifest extends WatcherOwner {
  status: WatcherStatus;
  heartbeatAt: string | null;
  endedAt: string | null;
  logPath: string;
  enginePath: string;
  lastError: string | null;
}

export interface ProcessIdentity {
  pid: number;
  startToken: string;
  command: string;
}
