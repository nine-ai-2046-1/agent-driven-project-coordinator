import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertSafeParent, getPaths, isWithin } from './paths.js';

test('XDG roots and paths with spaces are retained', () => {
  const home = '/home/user with spaces';
  const paths = getPaths({ XDG_DATA_HOME: '/custom/data root', XDG_STATE_HOME: '/custom/state root' }, home);
  assert.equal(paths.bin, '/home/user with spaces/.local/bin/adpc');
  assert.equal(paths.versions, '/custom/data root/adpc/versions');
  assert.equal(paths.install, '/custom/state root/adpc/install.json');
});
test('relative XDG roots fail', () => assert.throws(() => getPaths({ XDG_DATA_HOME: 'relative' }, '/home/u'), /absolute path/));
test('path containment rejects siblings', () => {
  assert.equal(isWithin('/home/u/.local/share', '/home/u/.local/share/adpc'), true);
  assert.equal(isWithin('/home/u/.local/share', '/home/u/.local/share-evil'), false);
});
test('symlinked installation ancestor fails closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-path-'));
  const real = join(root, 'real');
  const link = join(root, 'link');
  try {
    await mkdir(real);
    await symlink(real, link);
    assert.throws(() => assertSafeParent(join(link, 'state', 'install.json'), [root]), /symlinked/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
