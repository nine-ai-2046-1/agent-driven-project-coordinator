import assert from 'node:assert/strict';
import test from 'node:test';
import { parseInstall, parsePayload, parseRelease } from './validate.js';

test('payload rejects traversal and symlink-like paths', () => {
  assert.throws(() => parsePayload({ schemaVersion: 1, version: '0.1.0', identity: 'abc', files: { '../escape': 'a'.repeat(64) } }), /unsafe/);
  assert.throws(() => parsePayload({ schemaVersion: 1, version: '0.1.0', identity: 'abc', files: { '/absolute': 'a'.repeat(64) } }), /unsafe/);
});
test('release manifest requires checksum and immutable-looking identity', () => {
  assert.throws(() => parseRelease({ schemaVersion: 1, version: '0.1.0', identity: 'latest', artifact: 'adpc.tar.gz', integrity: { algorithm: 'sha256', digest: 'bad' } }), /SHA-256/);
  assert.throws(() => parseRelease({ schemaVersion: 1, version: 'latest', identity: 'abc', artifact: 'adpc.tar.gz', integrity: { algorithm: 'sha256', digest: 'a'.repeat(64) } }), /identity/);
});
test('install manifest rejects partial previous version', () => {
  assert.throws(() => parseInstall({ schemaVersion: 1, activeVersion: '0.1.0', activeIdentity: 'abc', payloadRoot: '/safe', integrity: { algorithm: 'sha256', digest: 'a'.repeat(64) }, previousVersion: '0.0.1', previousIdentity: null, sourceType: 'source', updatedAt: new Date().toISOString() }), /both/);
});
