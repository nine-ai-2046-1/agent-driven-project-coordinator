export type HarnessName = 'opencode' | 'copilot' | 'cursor' | 'doubao';

export interface HarnessProbe {
  name: HarnessName;
  executable: string | null;
  version: string | null;
  detected: boolean;
  staticIntegration: boolean;
  sessionLifecycle: boolean;
  reason: string;
}

export interface SetupAsset {
  kind: 'protocol' | 'agent' | 'skill' | 'command' | 'rule';
  source: string;
  destination: string;
  bytes: Buffer;
  sourceDigest: string;
}

export interface SetupEntry {
  path: string;
  kind: SetupAsset['kind'];
  sourceDigest: string;
  destinationDigest: string;
  ownership: 'created' | 'managed' | 'adopted' | 'forced';
  backupPath: string | null;
  updatedAt: string;
}

export interface SetupManifest {
  schemaVersion: 1;
  transactionId: string;
  harness: HarnessName;
  adpcVersion: string;
  probe: HarnessProbe;
  entries: SetupEntry[];
  updatedAt: string;
}

export interface SetupHarnessResult {
  harness: HarnessName;
  probe: HarnessProbe;
  status: 'changed' | 'unchanged' | 'missing' | 'drift' | 'unsupported' | 'error';
  changed: number;
  unchanged: number;
  skipped: number;
  entries: Array<{ path: string; state: string; message?: string }>;
  error?: string;
}

export interface SetupReport {
  ok: boolean;
  check: boolean;
  adpcVersion: string;
  results: SetupHarnessResult[];
}
