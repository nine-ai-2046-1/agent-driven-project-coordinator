import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startCoordinator, stopCoordinator, capabilities } from './coordinator-adapter.js';
import { testPaths } from './test-helpers.js';
import { stopWatcher } from './watcher-lifecycle.js';

/**
 * These tests spawn a real detached watcher child (the payload's engine is a fake `setInterval`), so removing
 * the temp root in `finally` used to leave it polling forever as an orphan — six of them, at a one-second
 * interval, were found still alive on this machine hours later. Every test that starts one now stops it first.
 */
async function stopSpawnedWatcher(root: string, project: string): Promise<void> {
  await stopWatcher({ paths: testPaths(root), cwd: project }).catch(() => undefined);
}


async function fixture(root: string) {
  let project = join(root, 'project'); const payload = join(root, 'payload'); const bin = join(root, 'bin', 'opencode');
  await mkdir(join(project, '.project-coordinator'), { recursive: true }); project = await realpath(project); await mkdir(join(project, '.linear'), { recursive: true });
  await writeFile(join(project, '.linear', 'auth.json'), '{}'); await writeFile(join(project, 'agent-registry.json'), '{"version":1,"agents":[]}');
  await cp(join(import.meta.dirname, '..', 'dist'), join(payload, 'dist'), { recursive: true });
  await mkdir(join(payload, 'integrations', 'linear-watcher', 'dist'), { recursive: true });
  await writeFile(join(payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), 'setInterval(()=>{},1000); process.on("SIGTERM",()=>process.exit(0));\n');
  await mkdir(join(root, 'bin'), { recursive: true });
  await writeFile(bin, `#!/usr/bin/env node\nconst fs=require('fs'); const args=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(join(root, 'calls.jsonl'))}, JSON.stringify(args)+'\\n'); if(args[0]==='session') { console.log(JSON.stringify([{id:'ses_existing',directory:${JSON.stringify(project)}}])); process.exit(0); } process.exit(0);\n`);
  await chmod(bin, 0o700);
  const now = new Date().toISOString();
  await writeFile(join(project, '.project-coordinator', 'adpc-session.json'), JSON.stringify({ schemaVersion: 1, harness: 'opencode', sessionId: 'ses_existing', canonicalCwd: project, createdAt: now, updatedAt: now, status: 'inactive' }));
  return { project, payload, bin, paths: testPaths(root), calls: join(root, 'calls.jsonl') };
}

test('OpenCode start resumes explicit existing session then delegates watcher start', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-adapter-'));
  let project = '';
  try {
    const f = await fixture(root); project = f.project;
    const report = await startCoordinator({ paths: f.paths, harness: 'opencode', cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.1.0', executable: f.bin, watcherPayload: f.payload });
    assert.equal(report.ok, true); assert.equal(report.sessionId, 'ses_existing'); assert.equal(report.watcherStatus, 'running');
    const calls = (await readFile(f.calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(calls[0], ['session', 'list', '--format', 'json']); assert.deepEqual(calls[1], ['run', '--session', 'ses_existing', '/pc-start-coordinator']);
    assert.ok(!calls.flat().includes('-c'));
    const session = JSON.parse(await readFile(join(f.project, '.project-coordinator', 'adpc-session.json'), 'utf8')); assert.equal(session.status, 'active');
    assert.equal(await readFile(join(f.project, 'agent-registry.json'), 'utf8'), '{"version":1,"agents":[]}');
  } finally { await stopSpawnedWatcher(root, project); await rm(root, { recursive: true, force: true }); }
});

test('OpenCode start initializes agent-registry.json in an empty workspace when missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-adapter-init-reg-'));
  let project = '';
  try {
    const f = await fixture(root); project = f.project;
    await rm(join(f.project, 'agent-registry.json'));
    const report = await startCoordinator({ paths: f.paths, harness: 'opencode', cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.1.0', executable: f.bin, watcherPayload: f.payload });
    assert.equal(report.watcherStatus, 'running');
    const created = JSON.parse(await readFile(join(f.project, 'agent-registry.json'), 'utf8')) as { version: number; workspace: string; agents: unknown[] };
    assert.equal(created.version, 1);
    assert.equal(created.workspace, f.project);
    assert.deepEqual(created.agents, []);
  } finally { await stopSpawnedWatcher(root, project); await rm(root, { recursive: true, force: true }); }
});

test('watcher failure never claims active coordinator metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-adapter-watcher-fail-'));
  try {
    const f = await fixture(root); await rm(join(f.payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'));
    await assert.rejects(startCoordinator({ paths: f.paths, harness: 'opencode', cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.1.0', executable: f.bin, watcherPayload: f.payload }), /required watcher file/);
    const session = JSON.parse(await readFile(join(f.project, '.project-coordinator', 'adpc-session.json'), 'utf8')); assert.equal(session.status, 'inactive');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('OpenCode stop delegates watcher stop and leaves worker registry untouched', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-adapter-stop-'));
  try {
    const f = await fixture(root);
    await startCoordinator({ paths: f.paths, harness: 'opencode', cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.1.0', executable: f.bin, watcherPayload: f.payload });
    const report = await stopCoordinator({ paths: f.paths, harness: 'opencode', cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.1.0', executable: f.bin, force: true } as never);
    assert.equal(report.watcherStatus, 'stopped'); const session = JSON.parse(await readFile(join(f.project, '.project-coordinator', 'adpc-session.json'), 'utf8')); assert.equal(session.status, 'inactive');
    const calls = (await readFile(f.calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)); assert.deepEqual(calls.at(-1), ['run', '--session', 'ses_existing', '/pc-stop-coordinator']);
    assert.equal(await readFile(join(f.project, 'agent-registry.json'), 'utf8'), '{"version":1,"agents":[]}');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Copilot and Cursor fail unsupported before session or process side effects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-adapter-unsupported-'));
  try {
    const f = await fixture(root);
    for (const harness of ['copilot', 'cursor'] as const) {
      await assert.rejects(startCoordinator({ paths: f.paths, harness, cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.1.0' }), (error: Error & { code?: number }) => error.code === 3 && /UNSUPPORTED_CAPABILITY/.test(error.message));
      await assert.rejects(stopCoordinator({ paths: f.paths, harness, cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.1.0' }), (error: Error & { code?: number }) => error.code === 3);
    }
    assert.equal(await readFile(join(f.project, 'agent-registry.json'), 'utf8'), '{"version":1,"agents":[]}');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('missing, wrong-project, and wrong-harness session metadata fail closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-adapter-confusion-'));
  try {
    const f = await fixture(root); const path = join(f.project, '.project-coordinator', 'adpc-session.json');
    const original = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...original, canonicalCwd: join(root, 'other') }));
    await assert.rejects(startCoordinator({ paths: f.paths, harness: 'opencode', cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.1.0', executable: f.bin, watcherPayload: f.payload }), /path mismatch/);
    await writeFile(path, JSON.stringify({ ...original, harness: 'cursor' }));
    await assert.rejects(startCoordinator({ paths: f.paths, harness: 'opencode', cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.1.0', executable: f.bin, watcherPayload: f.payload }), /harness mismatch/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('coordinator command rejects freshly configured monitor project before session spawn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-adapter-monitor-'));
  try {
    const f = await fixture(root); await mkdir(join(root, 'config', 'adpc'), { recursive: true });
    const monitorConfig = join(root, 'config', 'adpc', 'config.json'); await writeFile(monitorConfig, JSON.stringify({ schemaVersion: 1, agentMonitor: { projectNumber: 24, projectId: 'P-NIN-24', providerProjectId: 'c4edb311-f863-4ac9-a1d6-09af2cd916f1', configuredAt: new Date().toISOString(), displayTimezone: 'UTC+8' } }));
    await assert.rejects(startCoordinator({ paths: f.paths, harness: 'opencode', cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-24', version: '0.1.0', executable: f.bin, watcherPayload: f.payload, monitorConfig }), /MONITOR_CONTROL_TICKET/);
    await assert.rejects(readFile(f.calls));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('capability records distinguish static support from lifecycle support', () => {
  assert.equal(capabilities.opencode.sessionLifecycle, true); assert.equal(capabilities.copilot.staticIntegration, true); assert.equal(capabilities.copilot.sessionLifecycle, false); assert.equal(capabilities.cursor.sessionLifecycle, false);
});

test('Doubao can run the watcher without pretending to own a resumable session', () => {
  // Two different questions, two different answers: P1's dispatcher makes the poller runnable, and the
  // absence of `--session` keeps session lifecycle honest. Collapsing them is how a harness ends up
  // advertising a resume it will refuse at runtime.
  assert.equal(capabilities.doubao.startSupported, true);
  assert.equal(capabilities.doubao.stopSupported, true);
  assert.equal(capabilities.doubao.sessionLifecycle, false);
});

test('Doubao start needs no adpc-session.json and hands the watcher --harness doubao', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-doubao-start-'));
  try {
    const f = await fixture(root);
    const report = await startCoordinator({ paths: f.paths, harness: 'doubao', cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.2.0', watcherPayload: f.payload });
    assert.equal(report.harness, 'doubao');
    assert.equal(report.sessionId, '', 'no session id is invented for a harness that has no session to bind');
    assert.equal(report.watcherStatus, 'running');
    const registry = await readFile(join(f.project, 'agent-registry.json'), 'utf8');
    assert.match(registry, /"agents"\s*:\s*\[\]/, 'the record the watcher fills in starts empty');
    // The session file the fixture seeded is OpenCode's; a Doubao start must neither resume it nor rewrite it.
    const session = JSON.parse(await readFile(join(f.project, '.project-coordinator', 'adpc-session.json'), 'utf8'));
    assert.equal(session.harness, 'opencode');
    assert.equal(session.status, 'inactive');
    const calls = await readFile(f.calls, 'utf8').catch(() => '');
    assert.equal(calls.includes('pc-start-coordinator'), false, 'no coordinator prompt is sent to any CLI');
    await stopCoordinator({ paths: f.paths, harness: 'doubao', cwd: f.project, intervalMs: 1_000, projectId: 'P-NIN-22', version: '0.2.0' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
