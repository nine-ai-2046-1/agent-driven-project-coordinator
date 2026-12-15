import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicJson, ensurePrivateDir, exists, readJson, writePrivate } from './fs.js';
import { assertOwned, assertSafeParent, isWithin, type AdpcPaths, getPaths } from './paths.js';
import { assetsForHarness } from './setup-assets.js';
import { probeHarness } from './setup-probe.js';
import type { HarnessName, HarnessProbe, SetupAsset, SetupEntry, SetupHarnessResult, SetupManifest, SetupReport } from './setup-types.js';

export interface SetupOptions {
  paths?: AdpcPaths;
  home?: string;
  payload?: string;
  target?: HarnessName;
  check?: boolean;
  force?: boolean;
  adpcVersion?: string;
  probes?: Partial<Record<HarnessName, HarnessProbe>>;
}

const names: HarnessName[] = ['opencode', 'copilot', 'cursor', 'doubao'];

export async function setup(options: SetupOptions = {}): Promise<SetupReport> {
  const paths = options.paths ?? getPaths();
  const home = options.home ?? paths.home;
  const payload = options.payload ?? await activePayload(paths);
  const version = options.adpcVersion ?? await payloadVersion(payload);
  const selected = options.target ? [options.target] : names;
  const lock = join(paths.state, 'setup.lock');
  await ensurePrivateDir(paths.state);
  if (!options.check) await writePrivate(lock, `${process.pid}\n`);
  const plans: Array<{ harness: HarnessName; probe: HarnessProbe; result?: SetupHarnessResult }> = [];
  try {
    for (const harness of selected) {
      const probe = options.probes?.[harness] ?? await probeHarness(harness);
      if (!probe.detected) plans.push({ harness, probe, result: { harness, probe, status: 'missing', changed: 0, unchanged: 0, skipped: 1, entries: [] } });
      else plans.push({ harness, probe });
    }
    if (!options.check) {
      for (const plan of plans) {
        if (plan.result) continue;
        try {
          const preflight = await setupHarness(plan.harness, { paths, home, payload, version, probe: plan.probe, check: true, force: options.force ?? false });
          if (preflight.status === 'drift' || preflight.status === 'error') plan.result = preflight;
        } catch (error) { plan.result = { harness: plan.harness, probe: plan.probe, status: 'error', changed: 0, unchanged: 0, skipped: 1, entries: [], error: error instanceof Error ? error.message : 'unknown setup error' }; }
      }
      if (plans.some((plan) => plan.result?.status === 'error' || plan.result?.status === 'drift')) return { ok: false, check: false, adpcVersion: version, results: plans.map((plan) => plan.result ?? { harness: plan.harness, probe: plan.probe, status: 'unchanged', changed: 0, unchanged: 0, skipped: 1, entries: [{ path: '', state: 'aborted' }] }) };
    }
    for (const plan of plans) {
      if (plan.result) continue;
      try { plan.result = await setupHarness(plan.harness, { paths, home, payload, version, probe: plan.probe, check: options.check ?? false, force: options.force ?? false }); }
      catch (error) { plan.result = { harness: plan.harness, probe: plan.probe, status: 'error', changed: 0, unchanged: 0, skipped: 1, entries: [], error: error instanceof Error ? error.message : 'unknown setup error' }; }
    }
    const results = plans.map((plan) => plan.result!);
    return { ok: results.every((result) => result.status !== 'error' && result.status !== 'drift'), check: options.check ?? false, adpcVersion: version, results };
  } finally {
    if (!options.check) await rm(lock, { force: true });
  }
}

async function setupHarness(harness: HarnessName, options: { paths: AdpcPaths; home: string; payload: string; version: string; probe: HarnessProbe; check: boolean; force: boolean }): Promise<SetupHarnessResult> {
  const assets = await assetsForHarness(harness, { home: options.home, payload: options.payload });
  const manifestPath = join(options.paths.state, 'setup', `${harness}.json`);
  const previous = await loadManifest(manifestPath);
  const knownEntries = await loadAllEntries(options.paths.state);
  const priorByPath = new Map(previous?.entries.map((entry) => [entry.path, entry]) ?? []);
  for (const entry of knownEntries) if (!priorByPath.has(entry.path)) priorByPath.set(entry.path, entry);
  const result: SetupHarnessResult = { harness, probe: options.probe, status: 'unchanged', changed: 0, unchanged: 0, skipped: 0, entries: [] };
  const changes: Array<{ asset: SetupAsset; prior: SetupEntry | undefined; priorBytes: Buffer | null; destinationDigest: string; backupPath: string | null }> = [];
  let conflict = false;
  for (const asset of assets) {
    await assertDestination(asset.destination, options.home, options.paths.state);
    const destinationExists = await exists(asset.destination);
    const currentBytes = destinationExists ? await regularFileBytes(asset.destination) : null;
    const destinationDigest = currentBytes ? digest(currentBytes) : null;
    const prior = priorByPath.get(asset.destination);
    if (destinationDigest === asset.sourceDigest) {
      result.unchanged++;
      result.entries.push({ path: asset.destination, state: 'unchanged' });
      continue;
    }
    if (!currentBytes) {
      result.changed++;
      result.entries.push({ path: asset.destination, state: 'create' });
      changes.push({ asset, prior, priorBytes: null, destinationDigest: asset.sourceDigest, backupPath: null });
      continue;
    }
    const managed = prior?.destinationDigest === destinationDigest;
    if (!managed && !options.force) {
      conflict = true;
      result.skipped++;
      result.entries.push({ path: asset.destination, state: 'drift', message: prior ? 'managed destination was modified by the user' : 'destination exists but is not owned by ADPC' });
      continue;
    }
    const backupPath = join(options.paths.state, 'setup', 'backups', harness, `${digest(currentBytes)}.bak`);
    result.changed++;
    result.entries.push({ path: asset.destination, state: options.force ? 'forced' : 'update' });
    changes.push({ asset, prior, priorBytes: currentBytes, destinationDigest: asset.sourceDigest, backupPath });
  }
  if (conflict) { result.status = 'drift'; return result; }
  if (options.check) { result.status = result.changed > 0 ? 'changed' : 'unchanged'; return result; }
  if (changes.length === 0) return result;
  const applied: typeof changes = [];
  try {
    for (const change of changes) {
      await mkdir(dirname(change.asset.destination), { recursive: true, mode: 0o700 });
      if (change.priorBytes) await privateBackup(change.backupPath!, change.priorBytes);
      const temporary = `${change.asset.destination}.adpc-${process.pid}-${Date.now()}`;
      await writeFile(temporary, change.asset.bytes, { mode: 0o600, flag: 'wx' });
      await chmod(temporary, 0o600);
      await rename(temporary, change.asset.destination);
      applied.push(change);
    }
    const entries: SetupEntry[] = [];
    for (const asset of assets) {
      const destinationBytes = await regularFileBytes(asset.destination);
      const change = changes.find((item) => item.asset.destination === asset.destination);
      const prior = priorByPath.get(asset.destination);
      entries.push({ path: asset.destination, kind: asset.kind, sourceDigest: asset.sourceDigest, destinationDigest: digest(destinationBytes), ownership: change ? (change.priorBytes ? (options.force ? 'forced' : 'managed') : prior ? 'managed' : 'created') : 'managed', backupPath: change?.backupPath ?? prior?.backupPath ?? null, updatedAt: new Date().toISOString() });
    }
    const manifest: SetupManifest = { schemaVersion: 1, transactionId: randomUUID(), harness, adpcVersion: options.version, probe: options.probe, entries, updatedAt: new Date().toISOString() };
    await atomicJson(manifestPath, manifest);
    result.status = 'changed';
    return result;
  } catch (error) {
    for (const change of [...applied].reverse()) {
      if (change.priorBytes) await privateRestore(change.asset.destination, change.priorBytes);
      else await rm(change.asset.destination, { force: true });
    }
    result.status = 'error';
    result.error = error instanceof Error ? error.message : 'unknown setup transaction error';
    return result;
  }
}

async function assertDestination(path: string, home: string, state: string): Promise<void> {
  // `~/.project-coordinator` is ADPC's own directory, so exactly two files there may be written: the
  // protocol every harness reads, and the worker role a headless harness has to be handed by name.
  const globalFiles = [join(home, '.project-coordinator', 'COORDINATOR.md'), join(home, '.project-coordinator', 'WORKER.md')];
  if (!isWithin(home, path) || (isWithin(join(home, '.project-coordinator'), path) && !globalFiles.includes(path))) throw new Error(`refusing setup destination outside harness roots: ${path}`);
  assertSafeParent(path, [home]);
  assertOwned(path);
  assertSafeParent(state, [dirname(state)]);
}
async function regularFileBytes(path: string): Promise<Buffer> {
  const item = await lstat(path);
  if (!item.isFile() || item.isSymbolicLink()) throw new Error(`setup destination is not a regular file: ${path}`);
  return await readFile(path);
}
async function privateBackup(path: string, bytes: Buffer): Promise<void> {
  await ensurePrivateDir(dirname(path));
  if (!await exists(path)) await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
}
async function privateRestore(path: string, bytes: Buffer): Promise<void> { await writeFile(path, bytes, { mode: 0o600 }); }
function digest(value: Buffer): string { return createHash('sha256').update(value).digest('hex'); }
async function activePayload(paths: AdpcPaths): Promise<string> {
  const current = await readJson(paths.current) as { payloadRoot?: unknown };
  if (typeof current.payloadRoot !== 'string') throw new Error('ADPC current manifest has no payloadRoot');
  return current.payloadRoot;
}
async function payloadVersion(payload: string): Promise<string> {
  const pkg = await readJson(join(payload, 'package.json')) as { version?: unknown };
  if (typeof pkg.version !== 'string') throw new Error('ADPC payload package has no version');
  return pkg.version;
}
async function loadManifest(path: string): Promise<SetupManifest | null> {
  if (!await exists(path)) return null;
  const value = await readJson(path) as Partial<SetupManifest>;
  if (value.schemaVersion !== 1 || !['opencode', 'copilot', 'cursor', 'doubao'].includes(value.harness ?? '') || !Array.isArray(value.entries)) throw new Error(`invalid setup manifest: ${path}`);
  return value as SetupManifest;
}
async function loadAllEntries(state: string): Promise<SetupEntry[]> {
  const output: SetupEntry[] = [];
  for (const harness of names) {
    const manifest = await loadManifest(join(state, 'setup', `${harness}.json`));
    if (manifest) output.push(...manifest.entries);
  }
  return output;
}
