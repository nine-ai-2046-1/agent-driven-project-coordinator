import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyPayload } from './payload.js';
import { fixturePayload } from './test-helpers.js';

test('payload rejects extra files and symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-payload-'));
  try {
    const payload = await fixturePayload(root, '0.1.0', 'abc123');
    await writeFile(join(payload, 'extra'), 'x');
    await assert.rejects(verifyPayload(payload), /inventory/);
    await rm(join(payload, 'extra'));
    await symlink(join(payload, 'package.json'), join(payload, 'linked'));
    await assert.rejects(verifyPayload(payload), /symlink/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
