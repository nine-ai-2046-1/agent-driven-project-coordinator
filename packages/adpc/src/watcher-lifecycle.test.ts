import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dryRunWatcher, listWatchers, restartWatcher, startWatcher, stopWatcher, watcherStatus } from './watcher-lifecycle.js';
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
    const wp = watcherPaths(f.paths, project); await mkdir(wp.projectState, { recursive: true }); await writeFile(wp.lifecycleLockPath, 'stale\n');
    // A lock with no pid is a crashed writer's leftover: the command reclaims it instead of dying on EEXIST.
    const reclaimed = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    assert.equal(reclaimed.changed, true);
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
    await rm(join(f.payload, 'dist', 'watcher-child.js'));
    await assert.rejects(startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' }), /required watcher file/);
    // The replaced payload fails before anything is spawned; the record stays a safe terminal shape.
    assert.ok(['missing', 'stopped', 'failed'].includes((await watcherStatus(f.paths, project) as { status: string }).status));
  } finally { await rm(root, { recursive: true, force: true }); }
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

// A CLI killed inside the critical section used to leave watcher-lifecycle.lock behind, and because the file is
// created O_EXCL and only removed on the way out, every later start/stop answered
// "EEXIST: file already exists, open '…/watcher-lifecycle.lock'" with no command able to clear it.
test('a lifecycle lock left by a dead process is reclaimed instead of blocking every command', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-stale-lock-'));
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const lockPath = watcherPaths(f.paths, project).lifecycleLockPath;
    await mkdir(join(project, '.project-coordinator'), { recursive: true });
    await writeFile(lockPath, '999999\n');
    const started = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    assert.equal(started.changed, true);
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
    // and an empty lock, the shape a crash during write leaves
    await writeFile(lockPath, '');
    const again = await startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' });
    assert.equal(again.manifest.pid !== undefined, true);
    await stopWatcher({ paths: f.paths, cwd: project, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a lifecycle lock held by a live process is refused by name, not with a raw EEXIST', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-busy-lock-'));
  const holder = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    const f = await fixture(root); const project = await f.makeProject('project');
    const lockPath = watcherPaths(f.paths, project).lifecycleLockPath;
    await mkdir(join(project, '.project-coordinator'), { recursive: true });
    await writeFile(lockPath, `${holder.pid}\n`);
    await assert.rejects(startWatcher({ paths: f.paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload: f.payload, version: '0.1.0' }), /WATCHER_BUSY: another adpc process \(pid \d+\) is holding/);
    assert.equal(await readFile(lockPath, 'utf8'), `${holder.pid}\n`, 'the live holder\'s lock is untouched');
  } finally { holder.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); }
});
