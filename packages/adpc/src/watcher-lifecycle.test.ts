import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireLifecycleLock, dryRunWatcher, lifecycleSocketPath, listWatchers, restartWatcher, startWatcher, stopWatcher, watcherStatus } from './watcher-lifecycle.js';
import { testPaths } from './test-helpers.js';
import { watcherPaths } from './watcher-paths.js';

async function fixture(root: string) {
  const paths = testPaths(root);
  const payload = join(root, 'payload');
  await mkdir(join(payload, 'dist'), { recursive: true });
  await mkdir(join(payload, 'integrations', 'linear-watcher', 'dist'), { recursive: true });
  await cp(import.meta.dirname, join(payload, 'dist'), { recursive: true });
  await writeFile(join(payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), `setInterval(() => {}, 1000); process.on('SIGTERM', () => process.exit(0));\n`, { mode: 0o700 });
  const makeProject = async (name: string) => { const project = join(root, name); await mkdir(join(project, '.linear'), { recursive: true }); await writeFile(join(project, '.linear', 'auth.json'), '{}'); await writeFile(join(project, 'agent-registry.json'), '{"version":1,"agents":[]}'); return project; };
  return { paths, payload, makeProject };
}

test('two projects stay isolated and duplicate start reuses PID', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-life-'));
  try {
    const f = await fixture(root);
    const a = await f.makeProject('a'); const b = await f.makeProject('b');
    const first = await startWatcher({ paths: f.paths, cwd: a, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    const duplicate = await startWatcher({ paths: f.paths, cwd: a, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    const second = await startWatcher({ paths: f.paths, cwd: b, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    assert.equal(first.changed, true); assert.equal(duplicate.changed, false); assert.equal(first.manifest.pid, duplicate.manifest.pid); assert.notEqual(first.manifest.pid, second.manifest.pid);
    const items = await listWatchers(f.paths); assert.equal(items.length, 2); assert.notEqual(items[0]?.projectKey, items[1]?.projectKey);
    assert.equal(await readFile(join(a, 'agent-registry.json'), 'utf8'), '{"version":1,"agents":[]}');
    assert.equal((await watcherStatus(f.paths, a) as { status: string }).status, 'running');
    await stopWatcher({ paths: f.paths, cwd: b, force: true }); await stopWatcher({ paths: f.paths, cwd: a, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('watcher start rejects configured monitor project and re-reads config next command', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-monitor-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project'); await mkdir(join(root, 'config', 'adpc'), { recursive: true });
    const path = join(root, 'config', 'adpc', 'config.json'); await writeFile(path, JSON.stringify({ schemaVersion: 1, agentMonitor: { projectNumber: 24, projectId: 'P-NIN-24', providerProjectId: 'c4edb311-f863-4ac9-a1d6-09af2cd916f1', configuredAt: new Date().toISOString(), displayTimezone: 'UTC+8' } }));
    await assert.rejects(startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-24', payload: f.payload, version: '0.1.0', monitorConfig: path }), /MONITOR_CONTROL_TICKET/);
    await writeFile(path, JSON.stringify({ schemaVersion: 1 }));
    const started = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-24', payload: f.payload, version: '0.1.0', monitorConfig: path }); assert.equal(started.changed, true);
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('failed start and stale lifecycle lock leave safe diagnostics', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-failed-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const wp = watcherPaths(f.paths, project); await mkdir(wp.projectState, { recursive: true }); await writeFile(wp.lifecycleLockPath, '999999\n'); // a crash's leftover: legacy shape, pid long gone
    // A lock with no pid is a crashed writer's leftover: the command reclaims it instead of dying on EEXIST.
    const reclaimed = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    assert.equal(reclaimed.changed, true);
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
    await rm(join(f.payload, 'dist', 'watcher-child.js'));
    await assert.rejects(startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' }), /required watcher file/);
    // The replaced payload fails before anything is spawned, so the record keeps the `stopped` state the
    // successful stop wrote. Pinned on purpose: this test is here to catch a start that half-applies.
    assert.equal((await watcherStatus(f.paths, project) as { status: string }).status, 'stopped');
  } finally { await stopWatcher({ paths: testPaths(root), cwd: join(root, 'project'), force: true }).catch(() => undefined); await rm(root, { recursive: true, force: true }); }
});

test('missing auth and stale foreign PID fail before duplicate takeover', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-stale-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    await rm(join(project, '.linear', 'auth.json'));
    await assert.rejects(startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' }), /folder-local Linear auth/);
    await writeFile(join(project, '.linear', 'auth.json'), '{}');
    const wp = watcherPaths(f.paths, project); await mkdir(join(f.paths.state, 'watchers'), { recursive: true }); await mkdir(wp.projectState, { recursive: true });
    const foreign = { schemaVersion: 1, projectKey: wp.projectKey, canonicalCwd: project, pid: process.pid, processStartToken: '0'.repeat(64), executablePath: process.execPath, adpcVersion: '0.1.0', intervalMs: 1_000, startedAt: new Date().toISOString(), status: 'running', heartbeatAt: null, endedAt: null, logPath: wp.logPath, enginePath: join(f.payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), lastError: null };
    await writeFile(wp.manifestPath, JSON.stringify(foreign));
    await writeFile(wp.ownerPath, JSON.stringify({ schemaVersion: 1, projectKey: wp.projectKey, canonicalCwd: wp.canonicalCwd, pid: process.pid, processStartToken: '0'.repeat(64), executablePath: foreign.executablePath, adpcVersion: '0.1.0', intervalMs: 1_000, startedAt: foreign.startedAt }));
    await assert.rejects(startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' }), /ownership|refusing|verified/i);
    const recorded = JSON.parse(await readFile(wp.manifestPath, 'utf8')); assert.ok(['stopped', 'stale', 'failed'].includes(recorded.status));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('restart produces new PID and records stopped history', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-restart-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const first = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    const restarted = await restartWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0', force: true, graceMs: 500 });
    assert.notEqual(first.manifest.pid, restarted.manifest.pid);
    const projectPaths = watcherPaths(f.paths, project); assert.ok((await readFile(projectPaths.manifestPath, 'utf8')).includes('running'));
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('stop closes out a watcher whose process is already gone', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-dead-stop-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const wp = watcherPaths(f.paths, project);
    await mkdir(wp.projectState, { recursive: true });
    await mkdir(join(f.paths.state, 'watchers'), { recursive: true });
    const crashed = { schemaVersion: 1, projectKey: wp.projectKey, canonicalCwd: project, pid: 999_999, processStartToken: '0'.repeat(64), executablePath: join(f.payload, 'dist', 'watcher-child.js'), adpcVersion: '0.1.0', intervalMs: 1_000, startedAt: new Date().toISOString(), status: 'running', heartbeatAt: null, endedAt: null, logPath: wp.logPath, enginePath: join(f.payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), lastError: null };
    await writeFile(wp.manifestPath, JSON.stringify(crashed));
    assert.equal((await watcherStatus(f.paths, project) as { status: string }).status, 'stale');

    const closed = await stopWatcher({ paths: f.paths, cwd: project });
    assert.equal(closed.status, 'stopped');
    assert.ok(closed.endedAt);
    const again = await stopWatcher({ paths: f.paths, cwd: project });
    assert.equal(again.status, 'stopped');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('stop still refuses a live process it does not own', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-foreign-stop-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const wp = watcherPaths(f.paths, project);
    await mkdir(wp.projectState, { recursive: true });
    await mkdir(join(f.paths.state, 'watchers'), { recursive: true });
    const foreign = { schemaVersion: 1, projectKey: wp.projectKey, canonicalCwd: project, pid: process.pid, processStartToken: '0'.repeat(64), executablePath: process.execPath, adpcVersion: '0.1.0', intervalMs: 1_000, startedAt: new Date().toISOString(), status: 'running', heartbeatAt: null, endedAt: null, logPath: wp.logPath, enginePath: join(f.payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), lastError: null };
    await writeFile(wp.manifestPath, JSON.stringify(foreign));
    await assert.rejects(stopWatcher({ paths: f.paths, cwd: project }), /ownership cannot be verified/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a recorded PID reused by an unrelated process does not block cleanup', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-pid-reuse-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const wp = watcherPaths(f.paths, project);
    await mkdir(wp.projectState, { recursive: true });
    await mkdir(join(f.paths.state, 'watchers'), { recursive: true });
    // The recorded PID is alive, but it is the test runner, not our watcher binary.
    const reused = { schemaVersion: 1, projectKey: wp.projectKey, canonicalCwd: project, pid: process.pid, processStartToken: '0'.repeat(64), executablePath: join(f.payload, 'dist', 'watcher-child.js'), adpcVersion: '0.1.0', intervalMs: 1_000, startedAt: new Date().toISOString(), status: 'running', heartbeatAt: null, endedAt: null, logPath: wp.logPath, enginePath: join(f.payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), lastError: null };
    await writeFile(wp.manifestPath, JSON.stringify(reused));

    const closed = await stopWatcher({ paths: f.paths, cwd: project });
    assert.equal(closed.status, 'stopped');
    const started = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    assert.equal(started.changed, true);
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

// --- 0.1.6 / NIN-438: one state file, one poller -------------------------
async function spawnLegacyEngine(enginePath: string, cwd: string, statePath: string, lockPath: string) {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [enginePath, '--every', '5m', '--project-dir', cwd, '--workspace-dir', cwd, '--state-path', statePath, '--lock-path', lockPath, '--project-id', 'P-NIN-22'], { cwd, stdio: 'ignore' });
  child.unref();
  if (!child.pid) throw new Error('legacy engine failed to start');
  return child.pid;
}
async function alive(pid: number): Promise<boolean> {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('start sweeps a pre-manifest engine instead of leaving two pollers', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-orphan-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const wp = watcherPaths(f.paths, project); await mkdir(wp.projectState, { recursive: true });
    const legacy = await spawnLegacyEngine(join(f.payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), project, wp.statePath, wp.pollLockPath);
    assert.equal(await alive(legacy), true);

    const started = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.6', graceMs: 2_000 });
    assert.equal(started.changed, true);
    assert.equal(await alive(legacy), false, 'the pre-manifest poller must be gone');
    assert.deepEqual(started.manifest.lastSweep?.pids, [legacy]);
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('start terminates a live process whose record says it is not running', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-stalelive-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const wp = watcherPaths(f.paths, project); await mkdir(wp.projectState, { recursive: true });
    await mkdir(join(f.paths.state, 'watchers'), { recursive: true });
    const enginePath = join(f.payload, 'integrations', 'linear-watcher', 'dist', 'cli.js');
    const legacy = await spawnLegacyEngine(enginePath, project, wp.statePath, wp.pollLockPath);
    // Legacy record: the PID is ours and alive, but the status is `stale`.
    const identity = await (await import('./watcher-process.js')).processIdentity(legacy);
    const stale = { schemaVersion: 1, projectKey: wp.projectKey, canonicalCwd: wp.canonicalCwd, pid: legacy, processStartToken: identity.startToken, executablePath: join(f.payload, 'dist', 'watcher-child.js'), adpcVersion: '0.1.1', intervalMs: 300_000, startedAt: new Date().toISOString(), status: 'stale', heartbeatAt: null, endedAt: null, logPath: wp.logPath, enginePath, lastError: null };
    await writeFile(wp.manifestPath, JSON.stringify(stale));
    // proof is 'foreign' because executablePath does not match the engine we spawned;
    // force the owned path by pointing executablePath at the real engine and
    // recording the owner file the way a real 0.1.1 watcher would have.
    const owned = { ...stale, executablePath: enginePath };
    await writeFile(wp.manifestPath, JSON.stringify(owned));
    await writeFile(wp.ownerPath, JSON.stringify({ schemaVersion: 1, projectKey: wp.projectKey, canonicalCwd: wp.canonicalCwd, pid: legacy, processStartToken: identity.startToken, executablePath: enginePath, adpcVersion: '0.1.1', intervalMs: 300_000, startedAt: stale.startedAt }));

    const started = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.6', graceMs: 2_000 });
    assert.equal(started.changed, true);
    assert.equal(await alive(legacy), false, 'a stale record must not keep a live poller alive next to the new one');
    assert.notEqual(started.manifest.pid, legacy);
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('stop sweeps an engine left behind by a desynced manifest', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-stopsweep-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const wp = watcherPaths(f.paths, project); await mkdir(wp.projectState, { recursive: true });
    const started = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.6' });
    const stray = await spawnLegacyEngine(join(f.payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), project, wp.statePath, wp.pollLockPath);

    const stopped = await stopWatcher({ paths: f.paths, cwd: project, force: true, graceMs: 2_000 });
    assert.equal(stopped.status, 'stopped');
    assert.equal(await alive(stray), false, 'stop must clear the stray poller too');
    assert.deepEqual(stopped.lastSweep?.pids, [stray]);
    assert.equal(stopped.pid, started.manifest.pid);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a running watcher cannot be re-labelled as another harness or scope (review blocker)', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-mismatch-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    await assert.rejects(
      startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0', harness: 'doubao' }),
      /HARNESS_MISMATCH/
    );
    await assert.rejects(
      startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-ENG-2', payload: f.payload, version: '0.1.0' }),
      /SCOPE_MISMATCH/
    );
    // The same request stays a no-op, and the record still says what is actually running.
    const again = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    assert.equal(again.changed, false);
    assert.equal(again.manifest.harness, 'opencode');
    assert.equal(again.manifest.projectId, 'P-NIN-22');
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('watcher start refuses --dry-run instead of quietly polling', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-dryrefuse-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('p');
    await assert.rejects(
      startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.3.2', dryRun: true }),
      /use `adpc watcher dry-run`/,
    );
    // Refusing must leave nothing behind: no manifest, and nothing to stop later.
    assert.equal((await listWatchers(f.paths)).length, 0);
    assert.equal((await watcherStatus(f.paths, project) as { status: string }).status, 'missing');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('watcher dry-run runs one engine tick with --dry-run and writes no manifest', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-dryrun-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('p');
    const argvOut = join(root, 'argv.json');
    const config = join(root, 'config.json'); await writeFile(config, JSON.stringify({ schemaVersion: 1 }));
    // The engine is the only thing that decides a real dispatch, so the rehearsal must reach it with its own
    // flag rather than re-implementing the decision in the CLI layer.
    await writeFile(join(f.payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(argvOut)}, JSON.stringify(process.argv.slice(2))); process.exit(0);\n`, { mode: 0o700 });
    const code = await dryRunWatcher({ paths: f.paths, cwd: project, projectId: 'P-NIN-22', payload: f.payload, harness: 'doubao', monitorConfig: config });
    assert.equal(code, 0);
    const args = JSON.parse(await readFile(argvOut, 'utf8')) as string[];
    assert.ok(args.includes('--dry-run'), 'engine must receive --dry-run');
    assert.ok(!args.includes('--every'), 'no --every means the engine takes exactly one shot');
    assert.equal(args[args.indexOf('--harness') + 1], 'doubao');
    assert.equal(args[args.indexOf('--scope') + 1], 'P-NIN-22');
    assert.equal((await listWatchers(f.paths)).length, 0);
    assert.equal((await watcherStatus(f.paths, project) as { status: string }).status, 'missing');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('start --dry-run refuses before touching a running watcher', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-dryrun-live-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('p');
    const running = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.3.4' });
    try {
      // The guard is the first statement in startWatcher, so this must not stop, restart or rewrite anything.
      await assert.rejects(
        startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.3.4', dryRun: true }),
        /use `adpc watcher dry-run`/,
      );
      const after = await watcherStatus(f.paths, project) as { status: string; pid: number };
      assert.equal(after.status, 'running');
      assert.equal(after.pid, running.manifest.pid);
    } finally { await stopWatcher({ paths: f.paths, cwd: project, force: true }); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('restart --dry-run refuses before stopping anything', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-dryrun-restart-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('p');
    const running = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.3.4' });
    try {
      await assert.rejects(
        restartWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.3.4', dryRun: true }),
        /nothing is stopped/,
      );
      // Still the same live process: a refused rehearsal must not leave the project with nothing running.
      const after = await watcherStatus(f.paths, project) as { status: string; pid: number };
      assert.equal(after.status, 'running');
      assert.equal(after.pid, running.manifest.pid);
    } finally { await stopWatcher({ paths: f.paths, cwd: project, force: true }); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

// A CLI killed inside the critical section used to leave watcher-lifecycle.lock behind, and because the file was
// created O_EXCL and only removed on the way out, every later start/stop answered
// "EEXIST: file already exists, open '…/watcher-lifecycle.lock'" with no command able to clear it. The lock is a
// listening unix socket now, and the acquire path never deletes a name it did not create (no compare-and-unlink
// exists, so any automatic takeover can delete a successor's live lock). A dead holder's socket is therefore
// refused with the one command that clears it, and the text file beside it is diagnostics only.
async function socketExists(socketPath: string): Promise<boolean> {
  return await lstat(socketPath).then(() => true, () => false);
}

// A socket file whose owner died: it exists, it refuses connections, it is nobody's lock. Node unlinks the path
// on a clean close(), so the realistic leftover needs a holder that is actually killed.
async function leaveDeadSocket(socketPath: string): Promise<void> {
  const script = "const { createServer } = await import('node:net'); createServer().listen(process.argv[1], () => process.stdout.write('up'));";
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, socketPath], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.once('data', () => resolve());
    child.on('close', () => reject(new Error('the socket holder exited before it listened')));
  });
  child.kill('SIGKILL');
  await exited;
  // A socket is not readable — only its existence can be checked.
  assert.ok(await socketExists(socketPath), 'this test needs a real leftover socket file');
}

test('a dead process socket is refused with the exact remedy, and start works once it is removed', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-stale-lock-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const lockPath = watcherPaths(f.paths, project).lifecycleLockPath;
    await mkdir(join(project, '.project-coordinator'), { recursive: true });
    // A legacy text-only leftover (dead pid, no socket) is diagnostics: it must not block anything.
    await writeFile(lockPath, '999999\n');
    try {
      const started = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
      assert.equal(started.changed, true);
    } finally { await stopWatcher({ paths: f.paths, cwd: project, force: true }).catch(() => undefined); }
    // A socket whose owner died refuses connections; the refusal names the file to remove, and nothing removes it
    // on our behalf -- refusing instead of racing is the whole point.
    const socketPath = await lifecycleSocketPath(lockPath);
    await leaveDeadSocket(socketPath);
    const refused = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' }).then(() => null, (error: Error) => error);
    assert.ok(refused !== null, 'a dead socket must refuse the command');
    assert.match(refused.message, /a dead adpc process left the lifecycle socket/);
    // The remedy is quoted for a shell and does not claim to know that nothing is running — only that nobody answered.
    assert.ok(refused.message.includes(`rm '${await lifecycleSocketPath(lockPath)}'`), 'the remedy is a copy-pasteable rm');
    assert.match(refused.message, /Check first that no adpc command is running/);
    assert.doesNotMatch(refused.message, /nothing is running/);
    assert.ok(refused.message.includes(`rm '${socketPath}'`), 'the error must carry the exact command');
    assert.ok(await socketExists(socketPath), 'the dead socket is left in place for a human, not deleted on a guess');
    await rm(socketPath, { force: true }); // the human's step, exactly as printed
    const started = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    assert.equal(started.changed, true);
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a lifecycle lock held by a live process is refused by name, not with a raw EEXIST', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-busy-lock-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const lockPath = watcherPaths(f.paths, project).lifecycleLockPath;
    await mkdir(join(project, '.project-coordinator'), { recursive: true });
    const lock = await acquireLifecycleLock(lockPath);
    try {
      await assert.rejects(startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' }), /WATCHER_BUSY: another adpc process is holding/);
    } finally { await lock.release(); }
    // Once the holder lets go, the same command goes through.
    const started = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    assert.equal(started.changed, true);
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

// --- concurrency (§5 races) ---------------------------------------------------------------------------------
// The whole point of the lock is that two commands never enter the critical section together. These tests run
// real processes, and each child writes its own in/out line: the parent never invents evidence on its behalf.

const LOCK_CHILD = `
const [modulePath, lockPath, logPath, holdMs] = process.argv.slice(1);
const { appendFile } = await import('node:fs/promises');
const { acquireLifecycleLock } = await import(modulePath);
let lock = null;
for (let attempt = 0; attempt < 400 && lock === null; attempt++) {
  try { lock = await acquireLifecycleLock(lockPath); }
  catch (error) { if (!String(error && error.message).includes('WATCHER_BUSY')) throw error; await new Promise((r) => setTimeout(r, 15)); }
}
if (lock === null) { console.error('gave up waiting for the lock'); process.exit(3); }
await appendFile(logPath, 'in ' + process.pid + '\\n');
process.stdout.write(process.pid + '\\n');
await new Promise((resolve) => setTimeout(resolve, Number(holdMs)));
await appendFile(logPath, 'out ' + process.pid + '\\n');
await lock.release();
`;

async function runLockChildren(count: number, lockPath: string, holdMs: number, root: string): Promise<{ failures: string[] }> {
  const modulePath = new URL('./watcher-lifecycle.js', import.meta.url).href;
  const logPath = join(root, 'lock-log.txt');
  await writeFile(logPath, '');
  const failures: string[] = [];
  await Promise.all(Array.from({ length: count }, async (_unused, index) => {
    await new Promise((resolve) => setTimeout(resolve, index * 15));
    const child = spawn(process.execPath, ['--input-type=module', '-e', LOCK_CHILD, modulePath, lockPath, logPath, String(holdMs)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.stdout.on('data', () => undefined);
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    if (code !== 0) failures.push(`child ${index} exited ${String(code)}: ${err.trim().split('\n').slice(0, 4).join(' | ')}`);
  }));
  return { failures };
}

function assertExclusive(log: string): void {
  const lines = log.split('\n').filter((line) => line !== '');
  assert.equal(lines.length % 2, 0, `unpaired in/out in:\n${log}`);
  lines.forEach((line, index) => {
    const expected = index % 2 === 0 ? 'in' : 'out';
    assert.ok(line.startsWith(expected), `line ${String(index)} should be "${expected}", got "${line}" — two processes were inside at once:\n${log}`);
  });
  for (let index = 1; index < lines.length; index += 2) {
    assert.equal(lines[index]?.split(' ')[1], lines[index - 1]?.split(' ')[1], `out at line ${String(index)} must belong to the process that wrote in:\n${log}`);
  }
}

// The starting point here is a *free* name, not a leftover: eight live commands contending for an unheld lock. Stale
// takeover is not covered, and cannot be — acquire never reclaims. See the refused-and-removed test above for that.
test('eight commands racing one free lock enter the critical section one at a time', { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-lock-race-'));
  try {
    const lockPath = join(root, 'watcher-lifecycle.lock');
    const { failures } = await runLockChildren(8, lockPath, 120, root);
    assert.deepEqual(failures, [], 'every contender should eventually get the lock');
    const log = await readFile(join(root, 'lock-log.txt'), 'utf8');
    assert.equal(log.split('\n').filter((line) => line !== '').length, 16, `every child must have written its own pair:\n${log}`);
    assertExclusive(log);
    assert.equal(await socketExists(await lifecycleSocketPath(lockPath)), false, 'the last holder releases and leaves nothing behind');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the socket name does not move when the diagnostics file appears', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-lock-long-'));
  const deep = join(root, ...Array.from({ length: 4 }, (_unused, index) => `segment-${String(index)}-${'x'.repeat(24)}`));
  const link = join(root, 'link');
  try {
    await mkdir(deep, { recursive: true });
    await symlink(deep, link);
    const viaLink = join(link, 'watcher-lifecycle.lock');
    assert.ok(Buffer.byteLength(`${viaLink}.sock`) > 100, 'the fixture has to take the long-path branch');
    const before = await lifecycleSocketPath(viaLink);
    assert.equal(await lifecycleSocketPath(join(deep, 'watcher-lifecycle.lock')), before, 'a symlinked parent and its target are one lock');
    // The lock file is diagnostics and does not exist yet; writing it used to change the digest and split the lock in two.
    await writeFile(viaLink, `${String(process.pid)} token\n`);
    assert.equal(await lifecycleSocketPath(viaLink), before, 'creating the diagnostics file must not move the socket');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release keeps a diagnostics file that no longer names us', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-lock-diag-'));
  const lockPath = join(root, 'watcher-lifecycle.lock');
  try {
    const lock = await acquireLifecycleLock(lockPath);
    // A successor got in (a human cleared our name, or the test fakes it) and wrote its own diagnostics.
    await writeFile(lockPath, '999999 token\n');
    await lock.release();
    assert.equal(await readFile(lockPath, 'utf8'), '999999 token\n', 'the successor\'s diagnostics survive our release');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a live holder is never taken over, and a second command refuses by name', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-lock-live-'));
  const lockPath = join(root, 'watcher-lifecycle.lock');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', LOCK_CHILD, new URL('./watcher-lifecycle.js', import.meta.url).href, lockPath, join(root, 'lock-log.txt'), '2000'], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const held = await new Promise<string>((resolve, reject) => {
      holder.stdout.on('data', (chunk: Buffer) => resolve(chunk.toString().trim()));
      holder.on('close', (code) => reject(new Error(`holder exited early with ${String(code)}`)));
    });
    assert.ok(Number(held) > 0);
    const diagnostics = await readFile(lockPath, 'utf8');
    await assert.rejects(acquireLifecycleLock(lockPath), /WATCHER_BUSY: another adpc process is holding/);
    assert.equal(await readFile(lockPath, 'utf8'), diagnostics, 'the live holder\'s diagnostics are untouched by a refused acquire');
    // The holder is still inside: exactly one "in" and no "out" yet, so nobody has been let in beside it.
    assert.deepEqual((await readFile(join(root, 'lock-log.txt'), 'utf8')).trim().split('\n').map((line) => line.split(' ')[0]), ['in']);
  } finally {
    holder.kill('SIGKILL');
    await new Promise((resolve) => holder.on('close', resolve)).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('a socket abandoned by a killed holder is refused, and a fresh name lets the lock be taken', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-lock-killed-'));
  const lockPath = join(root, 'watcher-lifecycle.lock');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', LOCK_CHILD, new URL('./watcher-lifecycle.js', import.meta.url).href, lockPath, join(root, 'lock-log.txt'), '60_000'], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise<string>((resolve, reject) => {
      holder.stdout.on('data', (chunk: Buffer) => resolve(chunk.toString().trim()));
      holder.on('close', () => reject(new Error('holder exited early')));
    });
    await assert.rejects(acquireLifecycleLock(lockPath), /WATCHER_BUSY: another adpc process is holding/);
    holder.kill('SIGKILL');
    await new Promise((resolve) => holder.on('close', resolve));
    // Dead holder: refused, not taken over behind anyone's back.
    await assert.rejects(acquireLifecycleLock(lockPath), /a dead adpc process left the lifecycle socket/);
    await rm(await lifecycleSocketPath(lockPath), { force: true });
    const lock = await acquireLifecycleLock(lockPath);
    await lock.release();
    assert.equal(await socketExists(await lifecycleSocketPath(lockPath)), false, 'the release leaves nothing behind');
  } finally {
    holder.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  }
});
