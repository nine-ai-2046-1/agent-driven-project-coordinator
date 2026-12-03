import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { doctor, install, rollback, uninstall } from './installer.js';
import { fixturePayload, testPaths } from './test-helpers.js';

test('fresh install, idempotent rerun, upgrade and rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-install-'));
  const paths = testPaths(root);
  try {
    const v1 = await fixturePayload(root, '0.1.0', 'commit-0001', '#!/usr/bin/env node\nconsole.log("v1")\n');
    const first = await install({ paths, payload: v1, sourceType: 'source' });
    assert.deepEqual(first, { changed: true, version: '0.1.0' });
    const installMtime = (await readFile(paths.install)).toString();
    const second = await install({ paths, payload: v1, sourceType: 'source' });
    assert.equal(second.changed, false);
    assert.equal((await readFile(paths.install)).toString(), installMtime);
    const v2 = await fixturePayload(root, '0.2.0', 'commit-0002', '#!/usr/bin/env node\nconsole.log("v2")\n');
    assert.equal((await install({ paths, payload: v2, sourceType: 'release' })).changed, true);
    assert.equal((await doctor(paths)).version, '0.2.0');
    assert.equal((await rollback(paths)).version, '0.1.0');
    assert.equal((await doctor(paths)).version, '0.1.0');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('same version with a different identity preserves the previous payload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-identity-'));
  const paths = testPaths(root);
  try {
    const first = await fixturePayload(root, '0.1.0', 'commit-0001');
    await install({ paths, payload: first, sourceType: 'source' });
    const second = await fixturePayload(join(root, 'second'), '0.1.0', 'commit-0002');
    await install({ paths, payload: second, sourceType: 'source' });
    assert.equal((await doctor(paths)).identity, 'commit-0002');
    assert.equal((await rollback(paths)).version, '0.1.0');
    assert.equal((await doctor(paths)).identity, 'commit-0001');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('existing install lock fails closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-lock-'));
  const paths = testPaths(root);
  try {
    await mkdir(join(root, '.local', 'state', 'adpc'), { recursive: true });
    await writeFile(paths.lock, 'another-process\n', { flag: 'wx', mode: 0o600 });
    const payload = await fixturePayload(root, '0.1.0', 'commit-0001');
    await assert.rejects(install({ paths, payload, sourceType: 'source' }), /EEXIST/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('idempotent install self-heals missing bin symlink when payload is intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-heal-bin-'));
  const paths = testPaths(root);
  try {
    const payload = await fixturePayload(root, '0.1.0', 'commit-0001');
    await install({ paths, payload, sourceType: 'source' });
    await rm(paths.bin);
    assert.equal((await doctor(paths)).ok, false);
    const healed = await install({ paths, payload, sourceType: 'source' });
    assert.equal(healed.changed, false);
    assert.equal((await doctor(paths)).ok, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('checksum corruption preserves active installation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-corrupt-'));
  const paths = testPaths(root);
  try {
    const v1 = await fixturePayload(root, '0.1.0', 'commit-0001');
    await install({ paths, payload: v1, sourceType: 'source' });
    const v2 = await fixturePayload(root, '0.2.0', 'commit-0002');
    await writeFile(join(v2, 'dist', 'cli.js'), '# corrupted\n');
    await assert.rejects(install({ paths, payload: v2, sourceType: 'release' }), /checksum mismatch/);
    assert.equal((await doctor(paths)).version, '0.1.0');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project-local state is untouched by upgrade and uninstall', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-project-'));
  const paths = testPaths(root);
  const project = join(root, 'project');
  try {
    await mkdir(join(project, '.linear'), { recursive: true });
    await mkdir(join(project, '.project-coordinator'), { recursive: true });
    await writeFile(join(project, '.linear', 'auth.json'), '{"token":"test"}');
    await writeFile(join(project, 'agent-registry.json'), '{"version":1}');
    await writeFile(join(project, '.project-coordinator', 'linear-watcher-state.json'), '{"safe":true}');
    const v1 = await fixturePayload(root, '0.1.0', 'commit-0001');
    await install({ paths, payload: v1, sourceType: 'source' });
    await uninstall(paths);
    assert.equal(await readFile(join(project, '.linear', 'auth.json'), 'utf8'), '{"token":"test"}');
    assert.equal(await readFile(join(project, 'agent-registry.json'), 'utf8'), '{"version":1}');
    assert.equal(await readFile(join(project, '.project-coordinator', 'linear-watcher-state.json'), 'utf8'), '{"safe":true}');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('uninstall refuses entrypoint ownership drift', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-drift-'));
  const paths = testPaths(root);
  try {
    const payload = await fixturePayload(root, '0.1.0', 'commit-0001');
    await install({ paths, payload, sourceType: 'source' });
    await rm(paths.bin);
    await writeFile(paths.bin, 'user file');
    await assert.rejects(uninstall(paths), /entrypoint identity mismatch|ownership drift|EINVAL|readlink/);
    assert.equal(await readFile(paths.bin, 'utf8'), 'user file');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('symlinked state path prevents installation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-link-'));
  const paths = testPaths(root);
  try {
    await mkdir(join(root, '.local'), { recursive: true });
    const target = join(root, 'target');
    await mkdir(target);
    await symlink(target, join(root, '.local', 'state'));
    const payload = await fixturePayload(root, '0.1.0', 'commit-0001');
    await assert.rejects(install({ paths, payload, sourceType: 'source' }), /symlinked/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
