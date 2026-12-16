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
    assert.deepEqual(all.map((item) => item.name), ['opencode', 'copilot', 'cursor', 'doubao']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('doubao session lifecycle is gated on the tested version floor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-probe-doubao-'));
  try {
    const bin = join(root, 'doubao');
    await writeFile(bin, '#!/bin/sh\nprintf "doubao 2.39.1\\n"\n');
    await chmod(bin, 0o700);
    const atFloor = await probeHarness('doubao', { PATH: root });
    assert.equal(atFloor.detected, true);
    assert.equal(atFloor.version, 'doubao 2.39.1');
    assert.equal(atFloor.sessionLifecycle, true);
    assert.match(atFloor.reason, /2\.39\.1/);
    await writeFile(bin, '#!/bin/sh\nprintf "doubao 2.30.0\\n"\n');
    const below = await probeHarness('doubao', { PATH: root });
    assert.equal(below.sessionLifecycle, false);
    assert.match(below.reason, /below the tested floor/);
    await writeFile(bin, '#!/bin/sh\nexit 7\n');
    const unknown = await probeHarness('doubao', { PATH: root });
    assert.equal(unknown.version, null);
    assert.equal(unknown.sessionLifecycle, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
