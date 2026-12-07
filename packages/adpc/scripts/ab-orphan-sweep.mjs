#!/usr/bin/env node
// A/B evidence for NIN-438 (0.1.6 orphan sweep).
//
// Both sides get the *same* fixture: one pre-manifest poller already writing the
// project state file, then a normal `watcher start`. We then count, with `ps`
// only (no code shared with either side), how many engines still write that
// project's state file. Old code: 2 (the damage). New code: 1.
//
//   node scripts/ab-orphan-sweep.mjs --old /tmp/adpc-main/packages/adpc/dist --new ./dist
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const get = (name) => { const i = args.indexOf(`--${name}`); return i === -1 ? null : args[i + 1]; };
const oldDist = get('old'); const newDist = get('new');
if (!oldDist || !newDist) { console.error('usage: ab-orphan-sweep.mjs --old <dist> --new <dist>'); process.exit(2); }

function testPaths(home) {
  return { home, bin: join(home, '.local/bin/adpc'), data: join(home, '.local/share/adpc'), state: join(home, '.local/state/adpc'), versions: join(home, '.local/share/adpc/versions'), current: join(home, '.local/share/adpc/current.json'), install: join(home, '.local/state/adpc/install.json'), lock: join(home, '.local/state/adpc/install.lock'), staging: join(home, '.local/state/adpc/staging') };
}
const realpath = (p) => execFileSync('python3', ['-c', 'import os,sys;print(os.path.realpath(sys.argv[1]))', p]).toString().trim();

// Count engines by scanning ps ourselves — deliberately independent of both dists.
function enginePids(statePath) {
  const out = execFileSync('ps', ['-axo', 'pid=,command=']).toString();
  return out.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line); if (!m) return [];
    const command = m[2];
    if (!/linear-watcher[\\/]dist[\\/]cli\.js/.test(command)) return [];
    if (!command.includes(`--state-path ${statePath}`)) return [];
    if (/(^|\/)(ba|z|k)?sh\s/.test(command)) return [];
    return [Number(m[1])];
  });
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function scenario(dist, mode) {
  const orphanAtStart = mode === 'orphan' || mode === 'stale';
  const root = await mkdtemp(join(tmpdir(), 'adpc-ab-'));
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const paths = testPaths(home);
  const payload = join(root, 'payload');
  await mkdir(join(payload, 'dist'), { recursive: true });
  await mkdir(join(payload, 'integrations', 'linear-watcher', 'dist'), { recursive: true });
  await cp(dist, join(payload, 'dist'), { recursive: true });
  const enginePath = join(payload, 'integrations', 'linear-watcher', 'dist', 'cli.js');
  await writeFile(enginePath, 'setInterval(() => {}, 1000);\n', { mode: 0o700 });
  const project = join(root, 'project');
  await mkdir(join(project, '.linear'), { recursive: true });
  await mkdir(join(project, '.project-coordinator'), { recursive: true });
  await writeFile(join(project, '.linear', 'auth.json'), '{}');
  await writeFile(join(project, 'agent-registry.json'), '{"version":1,"agents":[]}');
  const canonical = realpath(project);
  const projectKey = createHash('sha256').update(canonical).digest('hex');
  const statePath = join(canonical, '.project-coordinator', 'linear-watcher-state.json');
  const lockPath = join(canonical, '.project-coordinator', 'linear-watcher.lock');

  let orphan = null;
  if (orphanAtStart) {
    // Exactly the 0.1.1 argv: engine spawned directly, no --owner / --manifest.
    const child = spawn(process.execPath, [enginePath, '--every', '5m', '--project-dir', canonical, '--workspace-dir', canonical, '--state-path', statePath, '--lock-path', lockPath, '--project-id', 'P-NIN-22'], { cwd: canonical, stdio: 'ignore', detached: true });
    child.unref();
    orphan = child.pid;
  }
  await new Promise((r) => setTimeout(r, 400));
  const mod = await import(pathToFileURL(join(dist, 'watcher-lifecycle.js')).href);
  if (mode === 'stale') {
    // The upgrade case: the record is ours and the process is alive, but the
    // status says the watcher is not running. Old code marks it dead and spawns
    // a second poller next to it; new code terminates it first.
    const { processIdentity } = await import(pathToFileURL(join(dist, 'watcher-process.js')).href);
    const identity = await processIdentity(orphan);
    const owner = { schemaVersion: 1, projectKey, canonicalCwd: canonical, pid: orphan, processStartToken: identity.startToken, executablePath: enginePath, adpcVersion: '0.1.1', intervalMs: 300_000, startedAt: new Date().toISOString() };
    const manifest = { ...owner, status: 'stale', heartbeatAt: null, endedAt: null, logPath: join(paths.state, 'logs', 'watcher.log'), enginePath, lastError: null };
    await mkdir(join(paths.state, 'watchers'), { recursive: true });
    await writeFile(join(paths.state, 'watchers', `${projectKey}.json`), JSON.stringify(manifest));
    await writeFile(join(canonical, '.project-coordinator', 'watcher-owner.json'), JSON.stringify(owner));
  }
  let startError = null;
  try { await mod.startWatcher({ paths, cwd: canonical, intervalMs: 1_000, projectId: 'P-NIN-22', payload, version: '0.1.6', graceMs: 2_000 }); }
  catch (error) { startError = error.message; }
  await new Promise((r) => setTimeout(r, 1_200));
  const afterStart = enginePids(statePath);

  let afterStop = null;
  if (!startError) {
    try { await mod.stopWatcher({ paths, cwd: canonical, force: true, graceMs: 2_000 }); } catch { /* stop may refuse; we still count */ }
    await new Promise((r) => setTimeout(r, 800));
    afterStop = enginePids(statePath);
  }
  for (const pid of [...afterStart, ...(afterStop ?? [])]) if (pid !== process.pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  if (orphan && alive(orphan)) { try { process.kill(orphan, 'SIGKILL'); } catch { /* gone */ } }
  await rm(root, { recursive: true, force: true });
  return { afterStart: afterStart.length, afterStop: afterStop === null ? null : afterStop.length, startError };
}

const results = {};
for (const mode of ['orphan', 'stale']) {
  results[mode] = { old: await scenario(oldDist, mode), new: await scenario(newDist, mode) };
}
console.log(JSON.stringify(results, null, 2));
console.log('\nscenario                                                    | 0.1.5 (old) | 0.1.6 (new)');
const rows = [
  ['pre-manifest poller: pollers after `watcher start`', 'orphan', 'afterStart'],
  ['pre-manifest poller: pollers left after `watcher stop`', 'orphan', 'afterStop'],
  ['stale record over a live poller: pollers after start', 'stale', 'afterStart'],
  ['stale record over a live poller: pollers after stop', 'stale', 'afterStop'],
];
for (const [label, mode, key] of rows) {
  const before = results[mode].old[key]; const after = results[mode].new[key];
  console.log(`${String(label).padEnd(59)} | ${String(before ?? 'start failed').padStart(11)} | ${String(after ?? 'start failed').padStart(11)}`);
}
const ok = (mode, start, stop) => results[mode].old.afterStart === start && results[mode].old.afterStop === stop;
const okNew = (mode, start, stop) => results[mode].new.afterStart === start && results[mode].new.afterStop === stop;
if (ok('orphan', 2, 1) && ok('stale', 2, 1) && okNew('orphan', 1, 0) && okNew('stale', 1, 0)) {
  console.log('\nPASS: both upgrade paths leak a poller on 0.1.5 (2 -> 1 after stop); 0.1.6 keeps exactly one and stop reaches it (1 -> 0).');
  process.exit(0);
}
console.error('\nFAIL: expected each scenario old=2/1 and new=1/0.'); process.exit(1);
