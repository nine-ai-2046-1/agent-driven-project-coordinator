import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { safeError } from './installer.js';
import { startWatcher, stopWatcher } from './watcher-lifecycle.js';
import { testPaths } from './test-helpers.js';

test('diagnostics redact token-shaped assignments and preserve useful context', () => {
  assert.equal(safeError(new Error('request failed token=super-secret url=/safe')), 'request failed token=<redacted> url=/safe');
  assert.equal(safeError(new Error('authorization=bearer-secret operation denied')), 'authorization=<redacted> operation denied');
});

test('concurrent duplicate starts cannot create cross-project watcher crossover', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-concurrent-e2e-'));
  try {
    const paths = testPaths(root); const payload = join(root, 'payload');
    await cp(join(import.meta.dirname, '..', 'dist'), join(payload, 'dist'), { recursive: true });
    await mkdir(join(payload, 'integrations', 'linear-watcher', 'dist'), { recursive: true });
    await writeFile(join(payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), 'setInterval(()=>{},1000);process.on("SIGTERM",()=>process.exit(0));\n');
    const projects = ['one', 'two'];
    for (const name of projects) { await mkdir(join(root, name, '.linear'), { recursive: true }); await writeFile(join(root, name, '.linear', 'auth.json'), '{}'); await writeFile(join(root, name, 'agent-registry.json'), `{"project":"${name}"}`); }
    const starts = await Promise.all(projects.flatMap((name) => [0, 1].map(() => startWatcher({ paths, cwd: join(root, name), intervalMs: 1_000, projectId: 'P-NIN-22', payload, version: '0.1.0' }).catch((error) => error))));
    for (const name of projects) {
      const changed = starts.filter((item) => item && 'manifest' in item && item.manifest.canonicalCwd.endsWith(`/${name}`));
      assert.equal(changed.filter((item) => item && 'changed' in item && item.changed).length, 1);
      assert.equal(changed.length >= 1, true);
      assert.equal(await readFile(join(root, name, 'agent-registry.json'), 'utf8'), `{"project":"${name}"}`);
    }
    for (const name of projects) await stopWatcher({ paths, cwd: join(root, name), force: true, graceMs: 500 });
  } finally { await rm(root, { recursive: true, force: true }); }
});
