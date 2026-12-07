import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { exists, readJson } from './fs.js';
import type { AdpcPaths } from './paths.js';
import { watcherPaths, watcherPathsFor, type WatcherPaths } from './watcher-paths.js';
import { engineStatePath, isEngineCommand, listEngineProcesses } from './watcher-process.js';
import type { WatcherManifest } from './watcher-types.js';
import { parseManifest } from './watcher-validate.js';

// --- project scope resolution (0.1.7, NIN-439) ---------------------------
// `watcher stop` used to derive the project key from process.cwd() only. Run it
// from anywhere else ($HOME, a sibling repo, a launchd unit) and it answered
// "missing" with exit 0 while a poller kept dispatching. Scope resolution makes
// the target explicit and, when cwd cannot identify a project, reports what *is*
// recorded instead of pretending there is nothing.

export type ScopeReason = 'cwd' | 'project-dir' | 'all' | 'scan' | 'none';

export interface ScopeOptions { projectDir?: string; cwd?: string; all?: boolean }
export interface ScopeResolution {
  targets: WatcherPaths[];
  reason: ScopeReason;
  /** Every manifest recorded on this machine; lets the caller show candidates. */
  known: WatcherManifest[];
}

const ACTIVE = new Set(['starting', 'running', 'stopping', 'stale']);

export async function listManifests(paths: AdpcPaths): Promise<WatcherManifest[]> {
  const directory = join(paths.state, 'watchers');
  if (!await exists(directory)) return [];
  const manifests: WatcherManifest[] = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).filter((item) => item.isFile() && item.name.endsWith('.json'))) {
    try { manifests.push(parseManifest(await readJson(join(directory, entry.name)))); } catch { /* a corrupt record is not a candidate */ }
  }
  return manifests.sort((a, b) => a.canonicalCwd.localeCompare(b.canonicalCwd));
}

export async function resolveScope(paths: AdpcPaths, options: ScopeOptions = {}): Promise<ScopeResolution> {
  const known = await listManifests(paths);
  if (options.all) {
    const targets = known.filter((manifest) => ACTIVE.has(manifest.status)).map((manifest) => targetOf(paths, manifest));
    return { targets: dedupe(targets), reason: targets.length > 0 ? 'all' : 'none', known };
  }
  if (options.projectDir) {
    // Explicit beats derived: the caller said which project, so honour it even
    // when no record exists yet (start needs that) — existence is judged later.
    // A directory that no longer exists still resolves when a record names it.
    const recorded = known.find((manifest) => sameCwd(manifest.canonicalCwd, options.projectDir!));
    if (recorded) return { targets: [targetOf(paths, recorded)], reason: 'project-dir', known };
    return { targets: [watcherPaths(paths, options.projectDir)], reason: 'project-dir', known };
  }
  const candidate = watcherPaths(paths, options.cwd ?? process.cwd());
  if (await exists(candidate.manifestPath)) return { targets: [candidate], reason: 'cwd', known };
  // Same project expressed through a different cwd (symlink, relative path, or a
  // stale key) still resolves, because canonicalProject collapses both sides.
  const twin = known.filter((manifest) => sameCwd(manifest.canonicalCwd, candidate.canonicalCwd));
  if (twin.length === 1) return { targets: [targetOf(paths, twin[0]!)], reason: 'scan', known };
  return { targets: [], reason: 'none', known };
}

function targetOf(paths: AdpcPaths, manifest: WatcherManifest): WatcherPaths { return watcherPathsFor(paths, manifest.canonicalCwd, manifest.projectKey); }
function dedupe(targets: WatcherPaths[]): WatcherPaths[] {
  const seen = new Map<string, WatcherPaths>();
  for (const target of targets) seen.set(target.projectKey, target);
  return [...seen.values()];
}
function sameCwd(left: string, right: string): boolean { return resolve(left) === resolve(right); }

// --- sweep report (0.1.7, NIN-439) ---------------------------------------
// NIN-438 taught the watcher to sweep engines bound to *its own* state path.
// This is the operator-facing view across the whole machine: which engines are
// alive, what version they belong to, and which project they write.

export interface EngineRecord {
  pid: number;
  ppid: number;
  version: string | null;
  statePath: string | null;
  projectCwd: string | null;
  recorded: boolean;
}

export interface SweepReport {
  engines: EngineRecord[];
  killed: number[];
  skipped: number[];
  survivors: number[];
}

export async function sweepReport(paths: AdpcPaths, options: { kill?: boolean; force?: boolean; graceMs?: number } = {}): Promise<SweepReport> {
  const known = await listManifests(paths);
  const owners = new Map<string, string>();
  for (const manifest of known) owners.set(resolve(targetOf(paths, manifest).statePath), manifest.canonicalCwd);
  const engines: EngineRecord[] = (await listEngineProcesses())
    .filter((process) => isEngineCommand(process.command))
    .map((process) => {
      const statePath = engineStatePath(process.command);
      const owner = statePath ? owners.get(resolve(statePath)) ?? null : null;
      return { pid: process.pid, ppid: process.ppid, version: payloadVersion(process.command), statePath, projectCwd: owner, recorded: owner !== null };
    });
  const report: SweepReport = { engines, killed: [], skipped: [], survivors: [] };
  if (!options.kill) return report;
  // Only engines that write a *recorded* project's state file are killed. An
  // unrecorded engine is listed for a human to decide on, never guessed at —
  // guessing here is how a monitor or one's own tooling gets killed by mistake.
  for (const engine of engines) {
    if (!engine.recorded) { report.skipped.push(engine.pid); continue; }
    try { process.kill(engine.pid, 'SIGTERM'); report.killed.push(engine.pid); } catch { report.skipped.push(engine.pid); }
  }
  const deadline = Date.now() + (options.graceMs ?? 5_000);
  while (report.killed.length > 0 && Date.now() < deadline) {
    const alive = report.killed.filter((pid) => !isGone(pid));
    if (alive.length === 0) break;
    await new Promise((done) => setTimeout(done, 200));
  }
  for (const pid of report.killed) {
    if (isGone(pid)) continue;
    if (!options.force) { report.survivors.push(pid); continue; }
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    if (isGone(pid)) report.survivors = report.survivors.filter((value) => value !== pid);
    else report.survivors.push(pid);
  }
  return report;
}

function isGone(pid: number): boolean { try { process.kill(pid, 0); return false; } catch { return true; } }

/** `.../versions/0.1.6-791f80313a79/integrations/...` -> `0.1.6` */
export function payloadVersion(command: string): string | null {
  const match = /[\\/]versions[\\/]([^\\/]+?)(?:-[0-9a-f]{7,})?[\\/]/.exec(command);
  return match?.[1] ?? null;
}
