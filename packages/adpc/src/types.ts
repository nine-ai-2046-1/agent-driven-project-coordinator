export interface Integrity {
  algorithm: 'sha256';
  digest: string;
  signature?: string;
}

export interface CurrentManifest {
  schemaVersion: 1;
  activeVersion: string;
  activeIdentity: string;
  payloadRoot: string;
  integrity: Integrity;
}

export interface InstallManifest extends CurrentManifest {
  previousVersion: string | null;
  previousIdentity: string | null;
  sourceType: 'release' | 'source';
  updatedAt: string;
}

export interface PayloadManifest {
  schemaVersion: 1;
  version: string;
  identity: string;
  files: Record<string, string>;
}

export interface ReleaseManifest {
  schemaVersion: 1;
  version: string;
  identity: string;
  artifact: string;
  integrity: Integrity;
}

export type JsonObject = Record<string, unknown>;
