import type { CurrentManifest, InstallManifest, Integrity, JsonObject, PayloadManifest, ReleaseManifest } from './types.js';

const identity = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const version = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const digest = /^[a-f0-9]{64}$/;

export function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as JsonObject;
}
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}
function safePath(value: unknown, label: string): string {
  const result = text(value, label);
  if (result.includes('\0') || result.includes('..') || result.startsWith('/') || result.startsWith('\\')) throw new Error(`${label} is unsafe`);
  return result;
}
function parseIntegrity(value: unknown): Integrity {
  const input = object(value, 'integrity');
  if (input.algorithm !== 'sha256' || typeof input.digest !== 'string' || !digest.test(input.digest)) throw new Error('integrity must contain a SHA-256 digest');
  const result: Integrity = { algorithm: 'sha256', digest: input.digest };
  if (input.signature !== undefined) result.signature = text(input.signature, 'integrity.signature');
  return result;
}
export function parsePayload(value: unknown): PayloadManifest {
  const input = object(value, 'payload manifest');
  const filesInput = object(input.files, 'payload manifest.files');
  if (input.schemaVersion !== 1 || typeof input.version !== 'string' || !version.test(input.version) || typeof input.identity !== 'string' || !identity.test(input.identity)) throw new Error('invalid payload identity');
  const files: Record<string, string> = {};
  for (const [key, item] of Object.entries(filesInput)) {
    safePath(key, 'payload file');
    if (typeof item !== 'string' || !digest.test(item)) throw new Error(`invalid digest for ${key}`);
    files[key] = item;
  }
  return { schemaVersion: 1, version: input.version, identity: input.identity, files };
}
export function parseRelease(value: unknown): ReleaseManifest {
  const input = object(value, 'release manifest');
  if (input.schemaVersion !== 1 || typeof input.version !== 'string' || !version.test(input.version) || typeof input.identity !== 'string' || !identity.test(input.identity)) throw new Error('invalid release identity');
  return { schemaVersion: 1, version: input.version, identity: input.identity, artifact: safePath(input.artifact, 'artifact'), integrity: parseIntegrity(input.integrity) };
}
function parseCurrentFields(input: JsonObject): CurrentManifest {
  if (input.schemaVersion !== 1 || typeof input.activeVersion !== 'string' || !version.test(input.activeVersion) || typeof input.activeIdentity !== 'string' || !identity.test(input.activeIdentity)) throw new Error('invalid current manifest identity');
  return { schemaVersion: 1, activeVersion: input.activeVersion, activeIdentity: input.activeIdentity, payloadRoot: text(input.payloadRoot, 'payloadRoot'), integrity: parseIntegrity(input.integrity) };
}
export function parseCurrent(value: unknown): CurrentManifest { return parseCurrentFields(object(value, 'current manifest')); }
export function parseInstall(value: unknown): InstallManifest {
  const input = object(value, 'install manifest');
  const current = parseCurrentFields(input);
  const previousVersion = input.previousVersion === null ? null : text(input.previousVersion, 'previousVersion');
  const previousIdentity = input.previousIdentity === null ? null : text(input.previousIdentity, 'previousIdentity');
  if ((previousVersion === null) !== (previousIdentity === null)) throw new Error('previous version and identity must both be present or null');
  if (input.sourceType !== 'release' && input.sourceType !== 'source') throw new Error('invalid sourceType');
  const updatedAt = text(input.updatedAt, 'updatedAt');
  if (Number.isNaN(Date.parse(updatedAt))) throw new Error('invalid updatedAt');
  return { ...current, previousVersion, previousIdentity, sourceType: input.sourceType, updatedAt };
}
export { digest as digestPattern };
