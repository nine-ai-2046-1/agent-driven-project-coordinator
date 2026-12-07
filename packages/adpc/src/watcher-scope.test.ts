import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath as fsRealpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listManifests, payloadVersion, resolveScope, sweepReport } from './watcher-scope.js';
import { testPaths } from './test-helpers.js';
import { watcherPaths } from './watcher-paths.js';

const realpath = (path: string): Promise<string> => fsRealpath(path);

async function fixture(root: string, projects: string[]) {
  const paths = testPaths(root);
  await mkdir(join(paths.state, 'watchers'), { recursive: true });
  for (const [index, name] of projects.entries()) {
    const project = join(root, name);
    await mkdir(join(project, '.project-coordinator'), { recursive: true });
    const canonical = await realpath(project);
    const projectKey = createHash('sha256').update(canonical).digest('hex');
    const pathsForProject = watcherPaths(paths, canonical);
    await writeFile(join(paths.state, 'watchers', `${projectKey}.json`), JSON.stringify({
      schemaVersion: 1, projectKey, canonicalCwd: canonical, pid: 10_000 + index, processStartToken: 'a'.repeat(64),
      executablePath: join(root, 'payload', 'dist', 'watcher-child.js'), adpcVersion: '0.1.7', intervalMs: 300_000,
      startedAt: new Date().toISOString(), status: index === 0 ? 'running' : 'stopped', heartbeatAt: new Date().toISOString(),
      endedAt: null, logPath: pathsForProject.logPath, enginePath: join(root, 'payload', 'integrations', 'linear-watcher', 'dist', 'cli.js'), lastError: null
    }));
  }
  return paths;
}

test('payloadVersion reads the version out of the payload path', () => {
  assert.equal(payloadVersion('/home/u/.local/share/adpc/versions/0.1.7-abcdef123456/integrations/linear-watcher/dist/cli.js'), '0.1.7');
  assert.equal(payloadVersion('/usr/bin/node /x/versions/0.1.3-db49435b62fb/dist/watcher-child.js'), '0.1.3');
  assert.equal(payloadVersion('node /opt/payload/integrations/linear-watcher/dist/cli.js'), null);
});

test('resolveScope honours --project-dir even when nothing is recorded yet', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-scope-test-')); try {
    const paths = await fixture(root, ['alpha']);
    const target = join(root, 'greenfield');
    await mkdir(target, { recursive: true });
    const scope = await resolveScope(paths, { projectDir: target });
    assert.equal(scope.reason, 'project-dir');
    assert.equal(scope.targets.length, 1);
    assert.equal(scope.targets[0]!.canonicalCwd, await realpath(target));
    assert.equal(scope.known.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('resolveScope uses cwd when that project has a record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-scope-test-')); try {
    const paths = await fixture(root, ['alpha']);
    const scope = await resolveScope(paths, { cwd: join(root, 'alpha') });
    assert.equal(scope.reason, 'cwd');
    assert.equal(scope.targets[0]!.canonicalCwd, await realpath(join(root, 'alpha')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('resolveScope reports candidates instead of silently missing on a foreign cwd', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-scope-test-')); try {
    const paths = await fixture(root, ['alpha', 'beta']);
    await mkdir(join(root, 'elsewhere'), { recursive: true });
    const scope = await resolveScope(paths, { cwd: join(root, 'elsewhere') });
    assert.equal(scope.reason, 'none');
    assert.deepEqual(scope.targets, []);
    // NIN-439: the whole point is that the caller can show *what* exists.
    assert.equal(scope.known.length, 2);
    assert.deepEqual(scope.known.map((manifest) => manifest.canonicalCwd).sort(), [await realpath(join(root, 'alpha')), await realpath(join(root, 'beta'))]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('resolveScope --all targets only live records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-scope-test-')); try {
    const paths = await fixture(root, ['alpha', 'beta']);
    const scope = await resolveScope(paths, { all: true });
    assert.equal(scope.reason, 'all');
    assert.equal(scope.targets.length, 1, 'beta is already stopped and must not be re-stopped');
    assert.equal(scope.targets[0]!.canonicalCwd, await realpath(join(root, 'alpha')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('sweepReport without --kill never signals anything', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-scope-test-')); try {
    const paths = await fixture(root, ['alpha']);
    const report = await sweepReport(paths);
    assert.deepEqual(report.killed, []);
    assert.deepEqual(report.survivors, []);
    assert.ok(Array.isArray(report.engines));
    assert.equal(await listManifests(paths).then((manifests) => manifests.length), 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a record outliving its directory is still addressable (vm-3 stale case)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-scope-test-')); try {
    const paths = await fixture(root, ['alpha']);
    const gone = join(root, 'alpha');
    const canonical = await realpath(gone);
    // The project directory is deleted but its record remains — exactly what
    // made `watcher sweep` die with ENOENT on a real machine.
    await rm(gone, { recursive: true, force: true });

    const scope = await resolveScope(paths, { all: true });
    assert.equal(scope.reason, 'all');
    assert.equal(scope.targets.length, 1);
    assert.equal(scope.targets[0]!.canonicalCwd, canonical, 'the recorded cwd is used verbatim, no realpath');
    assert.equal(scope.targets[0]!.projectKey, createHash('sha256').update(canonical).digest('hex'));

    const byDir = await resolveScope(paths, { projectDir: canonical });
    assert.equal(byDir.reason, 'project-dir');
    assert.equal(byDir.targets[0]!.canonicalCwd, canonical);

    const report = await sweepReport(paths);
    assert.ok(Array.isArray(report.engines));
    assert.equal((await listManifests(paths)).length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
