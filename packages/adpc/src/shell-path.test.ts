import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PATH_BLOCK_BEGIN,
  PATH_BLOCK_END,
  ensureShellPath,
  envFileContent,
  envFilePath,
  hasBlock,
  removeBlock,
  removeShellPath,
  shellPathStatus,
  upsertBlock
} from './shell-path.js';

async function home(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'adpc-shell-path-'));
}

test('upsertBlock appends once and replaces in place', () => {
  const block = `${PATH_BLOCK_BEGIN}\nA\n${PATH_BLOCK_END}\n`;
  const once = upsertBlock('alias ll="ls -l"\n', block);
  assert.ok(once.startsWith('alias ll="ls -l"\n'));
  assert.equal(once.match(new RegExp(PATH_BLOCK_BEGIN, 'g'))?.length, 1);

  const twice = upsertBlock(once, block);
  assert.equal(twice, once, 'second upsert must be a no-op');

  const replaced = upsertBlock(once, `${PATH_BLOCK_BEGIN}\nB\n${PATH_BLOCK_END}\n`);
  assert.ok(replaced.includes('\nB\n'));
  assert.ok(!replaced.includes('\nA\n'));
  assert.equal(replaced.match(new RegExp(PATH_BLOCK_BEGIN, 'g'))?.length, 1);
});

test('removeBlock leaves surrounding content intact', () => {
  const block = `${PATH_BLOCK_BEGIN}\nA\n${PATH_BLOCK_END}\n`;
  const content = `before\n${block}after\n`;
  assert.equal(removeBlock(content), 'before\nafter\n');
  assert.equal(removeBlock('nothing here\n'), 'nothing here\n');
});

test('ensureShellPath writes env.sh and sources it from bashrc and profile', async () => {
  const root = await home();
  try {
    await writeFile(join(root, '.bashrc'), 'export EDITOR=vi\n');
    await writeFile(join(root, '.profile'), '# stock profile\n');

    const result = await ensureShellPath(root);

    const envFile = envFilePath(root);
    assert.equal(result.envFile, envFile);
    assert.ok(existsSync(envFile));
    const generated = await readFile(envFile, 'utf8');
    assert.match(generated, /\.local\/bin/);
    assert.match(generated, /case ":\$PATH:"/);

    const bashrc = await readFile(join(root, '.bashrc'), 'utf8');
    assert.ok(bashrc.startsWith('export EDITOR=vi\n'));
    assert.ok(hasBlock(bashrc));
    assert.match(bashrc, /\. "\$HOME\/\.config\/adpc\/env\.sh"/);

    const profile = await readFile(join(root, '.profile'), 'utf8');
    assert.ok(profile.startsWith('# stock profile\n'));
    assert.ok(hasBlock(profile));

    assert.deepEqual(result.skipped, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('ensureShellPath is idempotent across repeated installs', async () => {
  const root = await home();
  try {
    await writeFile(join(root, '.bashrc'), 'export EDITOR=vi\n');
    await ensureShellPath(root);
    const first = await readFile(join(root, '.bashrc'), 'utf8');
    await ensureShellPath(root);
    const second = await readFile(join(root, '.bashrc'), 'utf8');
    assert.equal(second, first);
    assert.equal(second.match(new RegExp(PATH_BLOCK_BEGIN, 'g'))?.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('ensureShellPath prefers bash_profile over profile when it exists', async () => {
  const root = await home();
  try {
    await writeFile(join(root, '.bash_profile'), '# real login file\n');
    await writeFile(join(root, '.profile'), '# ignored by bash\n');
    const result = await ensureShellPath(root);
    assert.ok(result.updated.includes(join(root, '.bash_profile')));
    assert.ok(!result.updated.includes(join(root, '.profile')));
    assert.ok(hasBlock(await readFile(join(root, '.bash_profile'), 'utf8')));
    assert.ok(!hasBlock(await readFile(join(root, '.profile'), 'utf8')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('ensureShellPath refuses to write through a symlinked bashrc', async () => {
  const root = await home();
  const elsewhere = await mkdtemp(join(tmpdir(), 'adpc-shell-target-'));
  try {
    const target = join(elsewhere, 'shared-bashrc');
    await writeFile(target, '# shared\n');
    await symlink(target, join(root, '.bashrc'));

    const result = await ensureShellPath(root);

    assert.deepEqual(await readFile(target, 'utf8'), '# shared\n');
    assert.ok(result.skipped.some((entry) => entry.path === join(root, '.bashrc') && entry.reason === 'symlink'));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
});

test('removeShellPath deletes only the managed block and the generated file', async () => {
  const root = await home();
  try {
    await writeFile(join(root, '.bashrc'), 'export EDITOR=vi\n');
    await writeFile(join(root, '.profile'), '# stock profile\n');
    await ensureShellPath(root);

    await removeShellPath(root);

    assert.equal(await readFile(join(root, '.bashrc'), 'utf8'), 'export EDITOR=vi\n');
    assert.equal(await readFile(join(root, '.profile'), 'utf8'), '# stock profile\n');
    assert.ok(!existsSync(envFilePath(root)));
    assert.equal(await shellPathStatus(root).then((status) => status.sourcedIn.length), 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('removeShellPath tolerates files that never had a block', async () => {
  const root = await home();
  try {
    await writeFile(join(root, '.bashrc'), 'export EDITOR=vi\n');
    const result = await removeShellPath(root);
    assert.equal(await readFile(join(root, '.bashrc'), 'utf8'), 'export EDITOR=vi\n');
    assert.deepEqual(result.updated, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('envFileContent only prepends when the directory is not already on PATH', () => {
  const content = envFileContent();
  assert.match(content, /if \[ -d "\$HOME\/\.local\/bin" \]/);
  assert.match(content, /\*":\$HOME\/\.local\/bin:"\*\) ;;/);
  assert.ok(content.startsWith(PATH_BLOCK_BEGIN));
  assert.ok(content.trimEnd().endsWith(PATH_BLOCK_END));
});
