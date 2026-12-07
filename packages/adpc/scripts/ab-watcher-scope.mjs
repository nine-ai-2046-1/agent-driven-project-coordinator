#!/usr/bin/env node
// A/B evidence for NIN-439 (0.1.7 project scope + sweep).
//
// Both sides get the same fixture: one healthy watcher inside a project, then
// `watcher stop` is run from a *foreign* cwd (a sibling directory, like $HOME or
// a launchd unit). Old code: exit 0, "missing", poller keeps dispatching.
// New code: exit 4 with the candidates listed, and only stops when the target is
// named (--project-dir) or --all is asked for.
//
//   node scripts/ab-watcher-scope.mjs --old /tmp/adpc-main/packages/adpc/dist --new ./dist
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const get = (name) => { const i = args.indexOf(`--${name}`); return i === -1 ? null : args[i + 1]; };
const oldDist = get('old'); const newDist = get('new');
if (!oldDist || !newDist) { console.error('usage: ab-watcher-scope.mjs --old <dist> --new <dist>'); process.exit(2); }

const realpath = (p) => execFileSync('python3', ['-c', 'import os,sys;print(os.path.realpath(sys.argv[1]))', p]).toString().trim();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Count engines from `ps`, deliberately independent of either dist under test.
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

async function fixture(distDir) {
  const root = await mkdtemp(join(tmpdir(), 'adpc-scope-'));
  const home = join(root, 'home');
  const payload = join(home, '.local', 'share', 'adpc', 'versions', '0.1.6-aaaaaaaaaaaa');
  const project = join(root, 'project');
  const foreign = join(root, 'foreign');
  await mkdir(home, { recursive: true });
  await mkdir(foreign, { recursive: true });
  await mkdir(join(project, '.linear'), { recursive: true });
  await mkdir(join(project, '.project-coordinator'), { recursive: true });
  await mkdir(join(payload, 'integrations', 'linear-watcher', 'dist'), { recursive: true });
  await mkdir(join(home, '.local', 'share', 'adpc', 'versions'), { recursive: true });
  await mkdir(join(home, '.local', 'state', 'adpc'), { recursive: true });
  await cp(distDir, join(payload, 'dist'), { recursive: true });
  // A stand-in engine that just sleeps: we only care whether a poller exists.
  await writeFile(join(payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), 'setInterval(() => {}, 1000);\n', { mode: 0o700 });
  await writeFile(join(home, '.local', 'share', 'adpc', 'current.json'), JSON.stringify({ schemaVersion: 1, activeVersion: '0.1.6', activeIdentity: 'f'.repeat(40), payloadRoot: payload, integrity: { algorithm: 'sha256', digest: '0'.repeat(64) } }));
  await writeFile(join(project, '.linear', 'auth.json'), '{}');
  await writeFile(join(project, 'agent-registry.json'), '{"version":1,"agents":[]}');
  const canonical = realpath(project);
  const statePath = join(canonical, '.project-coordinator', 'linear-watcher-state.json');
  // A stub `linear` so preflight passes on machines whose real CLI is broken.
  const stubDir = join(root, 'bin');
  await mkdir(stubDir, { recursive: true });
  await writeFile(join(stubDir, 'linear'), '#!/bin/sh\ncase "$1" in --version) echo 1.9.0; exit 0;; esac\nexit 0\n', { mode: 0o700 });
  const env = { ...process.env, HOME: home, PATH: `${stubDir}:${process.env.PATH ?? ''}` };
  const run = (argv, cwd) => {
    const result = spawnSync(process.execPath, [join(payload, 'dist', 'cli.js'), ...argv], { cwd, env, encoding: 'utf8', timeout: 60_000 });
    let parsed = null; try { parsed = JSON.parse(result.stdout); } catch { /* not json */ }
    return { code: result.status, parsed, raw: (result.stdout || result.stderr || '').trim().slice(0, 220) };
  };
  return { root, canonical, statePath, env, run, project, foreign };
}

async function side(distDir) {
  const fx = await fixture(distDir);
  const started = fx.run(['watcher', 'start', '--every', '5m'], fx.project);
  await new Promise((r) => setTimeout(r, 1_500));
  const before = enginePids(fx.statePath).length;

  // 1a. status from a foreign cwd — the "missing, exit 0" half of NIN-439
  const foreignStatus = fx.run(['watcher', 'status', '--json'], fx.foreign);

  // 1b. stop from a foreign cwd — the NIN-439 case
  const foreignStop = fx.run(['watcher', 'stop', '--json'], fx.foreign);
  await new Promise((r) => setTimeout(r, 1_200));
  const afterForeignStop = enginePids(fx.statePath).length;

  // 2. name the project explicitly
  const namedStop = fx.run(['watcher', 'stop', '--project-dir', fx.project, '--json'], fx.foreign);
  await new Promise((r) => setTimeout(r, 2_000));
  const afterNamedStop = enginePids(fx.statePath).length;
  if (afterNamedStop > 0) for (const pid of enginePids(fx.statePath)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }

  // 3. sweep report + --all
  fx.run(['watcher', 'start', '--every', '5m'], fx.project);
  await new Promise((r) => setTimeout(r, 1_500));
  const sweep = fx.run(['watcher', 'sweep', '--json'], fx.foreign);
  const allStop = fx.run(['watcher', 'stop', '--all', '--json'], fx.foreign);
  // Idempotence: a second --all is a satisfied request, not a "missing" failure.
  const allStopAgain = fx.run(['watcher', 'stop', '--all', '--json'], fx.foreign);
  await new Promise((r) => setTimeout(r, 2_000));
  const afterAll = enginePids(fx.statePath).length;
  for (const pid of enginePids(fx.statePath)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  await new Promise((r) => setTimeout(r, 300));
  await rm(fx.root, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* fixture lives in tmpdir */ });
  return {
    startCode: started.code, enginesBefore: before,
    foreignStatus: { code: foreignStatus.code, status: foreignStatus.parsed?.status ?? null, known: Array.isArray(foreignStatus.parsed?.known) ? foreignStatus.parsed.known.length : null },
    foreignStop: { code: foreignStop.code, status: foreignStop.parsed?.status ?? foreignStop.parsed?.watcher?.status ?? null, hint: foreignStop.parsed?.hint ?? null, known: Array.isArray(foreignStop.parsed?.known) ? foreignStop.parsed.known.length : null },
    enginesAfterForeignStop: afterForeignStop,
    namedStop: { code: namedStop.code, status: namedStop.parsed?.watcher?.status ?? namedStop.parsed?.status ?? null },
    enginesAfterNamedStop: afterNamedStop,
    sweep: { code: sweep.code, engines: Array.isArray(sweep.parsed?.engines) ? sweep.parsed.engines.filter((e) => e.statePath === fx.statePath).map((e) => ({ pid: e.pid, version: e.version, recorded: e.recorded })) : null },
    allStop: { code: allStop.code, watchers: Array.isArray(allStop.parsed?.watchers) ? allStop.parsed.watchers.length : null },
    allStopAgain: { code: allStopAgain.code, ok: allStopAgain.parsed?.ok ?? null },
    enginesAfterAll: afterAll
  };
}

const oldSide = await side(oldDist);
const newSide = await side(newDist);

console.log(JSON.stringify({ old: oldSide, new: newSide }, null, 2));
console.log('\nbehaviour                                | old (0.1.6)            | new (0.1.7)');
const rows = [
  ['`status` from foreign cwd: exit code', oldSide.foreignStatus.code, newSide.foreignStatus.code],
  ['`status` from foreign cwd: reported', oldSide.foreignStatus.status ?? '-', newSide.foreignStatus.status ?? '-'],
  ['`status` from foreign cwd: candidates', oldSide.foreignStatus.known ?? '-', newSide.foreignStatus.known ?? '-'],
  ['`stop` from foreign cwd: exit code', oldSide.foreignStop.code, newSide.foreignStop.code],
  ['`stop` from foreign cwd: reported', oldSide.foreignStop.status ?? '-', newSide.foreignStop.status ?? '-'],
  ['`stop` from foreign cwd: candidates', oldSide.foreignStop.known ?? '-', newSide.foreignStop.known ?? '-'],
  ['pollers left by foreign stop', oldSide.enginesAfterForeignStop, newSide.enginesAfterForeignStop],
  ['`stop --project-dir`: exit code', oldSide.namedStop.code, newSide.namedStop.code],
  ['pollers left by --project-dir stop', oldSide.enginesAfterNamedStop, newSide.enginesAfterNamedStop],
  ['`sweep --json`: engines listed', oldSide.sweep.engines === null ? 'unsupported' : oldSide.sweep.engines.length, newSide.sweep.engines === null ? 'unsupported' : newSide.sweep.engines.length],
  ['`stop --all`: watchers stopped', oldSide.allStop.watchers ?? 'unsupported', newSide.allStop.watchers ?? 'unsupported'],
  ['pollers left by --all', oldSide.enginesAfterAll, newSide.enginesAfterAll],
  ['`stop --all` again: exit code', oldSide.allStopAgain.code ?? '-', newSide.allStopAgain.code ?? '-']
];
for (const [label, before, after] of rows) console.log(`${String(label).padEnd(40)} | ${String(before).padEnd(22)} | ${after}`);

const pass = [0, 1].includes(oldSide.foreignStop.code) && oldSide.foreignStop.known === null && oldSide.enginesAfterForeignStop === 1
  && newSide.foreignStop.code === 4 && newSide.foreignStop.known === 1 && newSide.enginesAfterForeignStop === 1
  && newSide.namedStop.status === 'stopped' && newSide.enginesAfterNamedStop === 0
  && newSide.sweep.engines?.length === 1 && newSide.sweep.engines.some((e) => e.recorded === true)
  && newSide.allStop.watchers === 1 && newSide.enginesAfterAll === 0 && newSide.allStopAgain.code === 0;
if (pass) { console.log('\nPASS: old silently reports "missing" and leaves the poller running; new refuses with exit 4 + candidates, then stops exactly what was named (--project-dir / --all) and reports engines on demand.'); process.exit(0); }
console.error('\nFAIL: expected old: no candidate list + poller survives; new: exit 4 + 1 candidate + poller survives, then --project-dir stops it (0), sweep lists 1 recorded engine with a parsed version, --all stops 1.');
process.exit(1);
