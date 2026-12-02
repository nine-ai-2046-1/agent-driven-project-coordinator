import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { probeHarness, probeHarnesses } from './setup-probe.js';

test('probe detects executable and version without shell interpretation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-probe-'));
  try {
    const opencode = join(root, 'opencode');
    await writeFile(opencode, '#!/bin/sh\nprintf "opencode v2.4.3\\n"\n');
    await chmod(opencode, 0o700);
    const probe = await probeHarness('opencode', { PATH: root });
    assert.equal(probe.detected, true);
    assert.equal(probe.version, 'opencode v2.4.3');
    assert.equal(probe.sessionLifecycle, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('missing and version-failing CLIs retain safe capability distinctions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-probe-fail-'));
  try {
    const cursor = join(root, 'cursor');
    await writeFile(cursor, '#!/bin/sh\nexit 4\n');
    await chmod(cursor, 0o700);
    const cursorProbe = await probeHarness('cursor', { PATH: root });
    assert.equal(cursorProbe.detected, true);
    assert.equal(cursorProbe.version, null);
    assert.equal(cursorProbe.staticIntegration, true);
    assert.equal(cursorProbe.sessionLifecycle, false);
    const missing = await probeHarness('copilot', { PATH: root });
    assert.equal(missing.detected, false);
    assert.equal(missing.staticIntegration, false);
    const all = await probeHarnesses({ PATH: root });
    assert.deepEqual(all.map((item) => item.name), ['opencode', 'copilot', 'cursor']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
