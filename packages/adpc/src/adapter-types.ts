import type { HarnessName } from './setup-types.js';

export interface AdapterCapability {
  harness: HarnessName;
  staticIntegration: boolean;
  sessionLifecycle: boolean;
  startSupported: boolean;
  stopSupported: boolean;
  reason: string;
}

export interface CoordinatorSession {
  schemaVersion: 1;
  harness: HarnessName;
  sessionId: string;
  canonicalCwd: string;
  createdAt: string;
  updatedAt: string;
  status: 'active' | 'inactive';
}

export interface CoordinatorReport {
  ok: boolean;
  harness: HarnessName;
  sessionId: string;
  canonicalCwd: string;
  watcherStatus: 'running' | 'stopped';
  updatedAt: string;
  changed: boolean;
}
