#!/usr/bin/env node
// Single-side lifecycle check for a real Linux box: one project dir, one state
// file, count engines with `ps` before/after start and stop.
//   HOME=/tmp/adpc-sandbox node vm3-lifecycle-check.mjs --dist <dist> --mode orphan|stale
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const get = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const dist = get('dist'); const mode = get('mode') ?? 'orphan';
if (!dist) { console.error('usage: --dist <dist> [--mode orphan|stale]'); process.exit(2); }

const paths = { home: process.env.HOME, bin: join(process.env.HOME, '.local/bin/adpc'), data: join(process.env.HOME, '.local/share/adpc'), state: join(process.env.HOME, '.local/state/adpc'), versions: join(process.env.HOME, '.local/share/adpc/versions'), current: join(process.env.HOME, '.local/share/adpc/current.json'), install: join(process.env.HOME, '.local/state/adpc/install.json'), lock: join(process.env.HOME, '.local/state/adpc/install.lock'), staging: join(process.env.HOME, '.local/state/adpc/staging') };

function enginePids(statePath) {
  const out = execFileSync('ps', ['-eo', 'pid=,command=']).toString();
  return out.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line); if (!m) return [];
    const command = m[2];
    if (!command.includes('linear-watcher/dist/cli.js')) return [];
    if (!command.includes(`--state-path ${statePath}`)) return [];
    if (/\bsh -l?c\b/.test(command)) return [];
    return [Number(m[1])];
  });
}

const root = await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'adpc-vm3-'));
const payload = join(root, 'payload');
await mkdir(join(payload, 'dist'), { recursive: true });
await mkdir(join(payload, 'integrations', 'linear-watcher', 'dist'), { recursive: true });
await cp(dist, join(payload, 'dist'), { recursive: true });
const enginePath = join(payload, 'integrations', 'linear-watcher', 'dist', 'cli.js');
await writeFile(enginePath, 'setInterval(() => {}, 1000);\n', { mode: 0o700 });
const project = await realpath(await (async () => { const d = join(root, 'project'); await mkdir(join(d, '.linear'), { recursive: true }); await mkdir(join(d, '.project-coordinator'), { recursive: true }); await writeFile(join(d, '.linear', 'auth.json'), '{}'); await writeFile(join(d, 'agent-registry.json'), '{"version":1,"agents":[]}'); return d; })());
const projectKey = createHash('sha256').update(project).digest('hex');
const statePath = join(project, '.project-coordinator', 'linear-watcher-state.json');
const lockPath = join(project, '.project-coordinator', 'linear-watcher.lock');

const legacy = spawn(process.execPath, [enginePath, '--every', '5m', '--project-dir', project, '--workspace-dir', project, '--state-path', statePath, '--lock-path', lockPath, '--project-id', 'P-NIN-22'], { cwd: project, stdio: 'ignore', detached: true });
legacy.unref();
await new Promise((r) => setTimeout(r, 400));
const before = enginePids(statePath);

const mod = await import(pathToFileURL(join(dist, 'watcher-lifecycle.js')).href);
if (mode === 'stale') {
  const { processIdentity } = await import(pathToFileURL(join(dist, 'watcher-process.js')).href);
  const identity = await processIdentity(legacy.pid);
  const owner = { schemaVersion: 1, projectKey, canonicalCwd: project, pid: legacy.pid, processStartToken: identity.startToken, executablePath: enginePath, adpcVersion: '0.1.1', intervalMs: 300_000, startedAt: new Date().toISOString() };
  await mkdir(join(paths.state, 'watchers'), { recursive: true });
  await writeFile(join(paths.state, 'watchers', `${projectKey}.json`), JSON.stringify({ ...owner, status: 'stale', heartbeatAt: null, endedAt: null, logPath: join(paths.state, 'logs', 'watcher.log'), enginePath, lastError: null }));
  await writeFile(join(project, '.project-coordinator', 'watcher-owner.json'), JSON.stringify(owner));
}

let startError = null;
try { await mod.startWatcher({ paths, cwd: project, intervalMs: 1_000, projectId: 'P-NIN-22', payload, version: '0.1.6', graceMs: 2_000 }); }
catch (error) { startError = error.message; }
await new Promise((r) => setTimeout(r, 1_200));
const afterStart = enginePids(statePath);
let afterStop = null;
if (!startError) { await mod.stopWatcher({ paths, cwd: project, force: true, graceMs: 2_000 }); await new Promise((r) => setTimeout(r, 800)); afterStop = enginePids(statePath); }
for (const pid of [...afterStart, ...(afterStop ?? [])]) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
await rm(root, { recursive: true, force: true });

console.log(JSON.stringify({ host: execFileSync('uname', ['-srm']).toString().trim(), mode, before: before.length, afterStart: afterStart.length, afterStop: afterStop === null ? null : afterStop.length, startError }, null, 2));
process.exit(afterStart.length === 1 && (afterStop === null || afterStop.length === 0) ? 0 : 1);
