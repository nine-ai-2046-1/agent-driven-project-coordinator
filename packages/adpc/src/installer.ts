import { chmod, lstat, mkdir, readlink, rename, rm, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { atomicJson, ensurePrivateDir, exists, hashFile, readJson, remove, writePrivate, writeTextAtomic } from './fs.js';
import { assertOwned, assertSafeParent, isWithin, type AdpcPaths, getPaths } from './paths.js';
import { verifyPayload } from './payload.js';
import { ensureShellPath, removeShellPath, shellPathStatus } from './shell-path.js';
import { parseCurrent, parseInstall } from './validate.js';
import type { CurrentManifest, InstallManifest } from './types.js';

export interface InstallOptions {
  paths?: AdpcPaths;
  payload: string;
  sourceType: 'release' | 'source';
  force?: boolean;
}

export async function install(options: InstallOptions): Promise<{ changed: boolean; version: string }> {
  const paths = options.paths ?? getPaths();
  await assertInstallRoots(paths);
  return await withInstallLock(paths, async () => {
  const stage = `${paths.staging}-${process.pid}-${Date.now()}`;
  try {
    const prior = await loadInstall(paths);
    const current = await stagePayload(options.payload, stage);
    const payloadRoot = join(paths.versions, `${current.version}-${current.identity.slice(0, 12)}`);
    if (prior?.activeIdentity === current.identity && !options.force) {
      try {
        await verifyActive(paths, prior, current.version);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT' && await exists(prior.payloadRoot)) {
          await activateEntrypoint(paths, prior.payloadRoot);
          await verifyActive(paths, prior, current.version);
        } else {
          throw err;
        }
      }
      return { changed: false, version: current.version };
    }
    if (await exists(payloadRoot)) await remove(payloadRoot);
    await ensurePrivateDir(paths.versions);
    await rename(stage, payloadRoot);
    const nextIntegrity = { algorithm: 'sha256' as const, digest: await hashFile(join(payloadRoot, 'dist', 'cli.js')) };
    const manifest: CurrentManifest = { schemaVersion: 1, activeVersion: current.version, activeIdentity: current.identity, payloadRoot, integrity: nextIntegrity };
    try {
      await atomicJson(paths.current, manifest);
      await activateEntrypoint(paths, payloadRoot);
      await atomicJson(paths.install, makeInstall(manifest, prior, options.sourceType));
      await verifyActive(paths, parseInstall(await readJson(paths.install)), current.version);
    } catch (error) {
      if (prior) await restorePrior(paths, prior);
      else await removeActive(paths);
      throw error;
    }
    // Best effort: a read-only or symlinked rc file must not undo an otherwise valid installation. The shim is
    // already active, so the worst case is the pre-fix behaviour (`adpc` needs an explicit path).
    try {
      await ensureShellPath(paths.home, process.env.XDG_CONFIG_HOME);
    } catch (error) {
      console.error(`adpc installer: could not add ~/.local/bin to your shell PATH — ${safeError(error)}`);
      console.error('adpc installer: run `adpc doctor` to check, or add ~/.local/bin to PATH yourself');
    }
    return { changed: true, version: current.version };
  } finally {
    await remove(stage);
  }
  });
}

export async function rollback(paths = getPaths()): Promise<{ version: string }> {
  await assertInstallRoots(paths);
  return await withInstallLock(paths, async () => {
  const active = await loadInstall(paths);
  if (!active?.previousVersion || !active.previousIdentity) throw new Error('no previous ADPC version is available');
  const root = join(paths.versions, `${active.previousVersion}-${active.previousIdentity.slice(0, 12)}`);
  const payload = await verifyPayload(root);
  if (payload.identity !== active.previousIdentity) throw new Error('previous payload identity no longer matches the install manifest');
  const manifest: CurrentManifest = { schemaVersion: 1, activeVersion: payload.version, activeIdentity: payload.identity, payloadRoot: root, integrity: { algorithm: 'sha256', digest: await hashFile(join(root, 'dist', 'cli.js')) } };
  await atomicJson(paths.current, manifest);
  await activateEntrypoint(paths, root);
  await atomicJson(paths.install, makeInstall(manifest, active, active.sourceType));
  return { version: payload.version };
  });
}

export async function doctor(paths = getPaths()): Promise<Record<string, unknown>> {
  await assertInstallRoots(paths);
  const install = await loadInstall(paths);
  if (!install) return { ok: false, installed: false, error: 'ADPC is not installed' };
  try {
    await verifyActive(paths, install, install.activeVersion);
    const shell = await shellPathStatus(paths.home, process.env.XDG_CONFIG_HOME).catch(() => null);
    return {
      ok: true,
      installed: true,
      version: install.activeVersion,
      identity: install.activeIdentity,
      payloadRoot: install.payloadRoot,
      shellPath: shell
        ? { envFile: shell.envFile, present: shell.present, sourcedIn: shell.sourcedIn, onPath: shell.present && shell.sourcedIn.length > 0 }
        : { onPath: false, error: 'shell PATH status unavailable' }
    };
  } catch (error) {
    return { ok: false, installed: true, version: install.activeVersion, error: safeError(error) };
  }
}

export async function uninstall(paths = getPaths()): Promise<void> {
  await assertInstallRoots(paths);
  return await withInstallLock(paths, async () => {
  const install = await loadInstall(paths);
  if (!install) throw new Error('ADPC is not installed');
  await verifyActive(paths, install, install.activeVersion);
  const link = await readlink(paths.bin).catch(() => '');
  if (link !== join(install.payloadRoot, 'dist', 'cli.js')) throw new Error('entrypoint ownership drift; uninstall refused');
  // Remove exactly the blocks we added; a failure here must not strand the install in a half-removed state.
  try { await removeShellPath(paths.home, process.env.XDG_CONFIG_HOME); }
  catch (error) { console.error(`adpc installer: could not remove the shell PATH block — ${safeError(error)}`); }
  await rm(paths.bin, { force: true });
  await rm(paths.current, { force: true });
  await rm(paths.install, { force: true });
  await rm(paths.versions, { recursive: true, force: true });
  });
}

async function withInstallLock<T>(paths: AdpcPaths, action: () => Promise<T>): Promise<T> {
  await ensurePrivateDir(paths.state);
  await writePrivate(paths.lock, `${process.pid}\n`);
  try { return await action(); }
  finally { await rm(paths.lock, { force: true }); }
}

async function assertInstallRoots(paths: AdpcPaths): Promise<void> {
  for (const path of [paths.bin, dirname(paths.bin), paths.data, paths.state, paths.versions, paths.current, paths.install, paths.lock, paths.staging]) {
    const isBin = path === paths.bin || path === dirname(paths.bin);
    const root = isBin ? paths.home : path.startsWith(paths.data) ? paths.data : paths.state;
    const boundary = isWithin(paths.home, root) ? paths.home : root;
    assertSafeParent(path, [boundary], path === paths.bin);
    assertOwned(path);
  }
  await ensurePrivateDir(paths.data);
  await ensurePrivateDir(paths.state);
  await ensurePrivateDir(dirname(paths.bin));
}
async function stagePayload(source: string, stage: string): Promise<{ version: string; identity: string }> {
  await remove(stage);
  await mkdir(dirname(stage), { recursive: true, mode: 0o700 });
  const payload = await verifyPayload(resolve(source));
  const { cp } = await import('node:fs/promises');
  await cp(resolve(source), stage, { recursive: true, dereference: false, errorOnExist: true });
  await verifyPayload(stage);
  return { version: payload.version, identity: payload.identity };
}
async function loadInstall(paths: AdpcPaths): Promise<InstallManifest | null> {
  if (!await exists(paths.install)) return null;
  return parseInstall(await readJson(paths.install));
}
function makeInstall(current: CurrentManifest, prior: InstallManifest | null, sourceType: 'release' | 'source'): InstallManifest {
  return { ...current, previousVersion: prior?.activeVersion ?? null, previousIdentity: prior?.activeIdentity ?? null, sourceType, updatedAt: new Date().toISOString() };
}
async function activateEntrypoint(paths: AdpcPaths, payloadRoot: string): Promise<void> {
  const target = join(payloadRoot, 'dist', 'cli.js');
  await chmod(target, 0o700);
  const temp = `${paths.bin}.tmp-${process.pid}-${Date.now()}`;
  await rm(temp, { force: true });
  await symlink(target, temp);
  const oldTarget = await readlink(paths.bin).catch(() => null);
  if (oldTarget !== null) await rm(paths.bin, { force: true });
  try { await rename(temp, paths.bin); }
  catch (error) { if (oldTarget !== null) await symlink(oldTarget, paths.bin); throw error; }
}
async function verifyActive(paths: AdpcPaths, manifest: CurrentManifest, version: string): Promise<void> {
  const current = parseCurrent(await readJson(paths.current));
  if (current.activeVersion !== version || current.activeIdentity !== manifest.activeIdentity) throw new Error('current manifest mismatch');
  const payload = await verifyPayload(current.payloadRoot);
  if (payload.version !== current.activeVersion || payload.identity !== current.activeIdentity) throw new Error('active payload identity mismatch');
  const actualCli = await hashFile(join(current.payloadRoot, 'dist', 'cli.js'));
  if (actualCli !== current.integrity.digest) throw new Error('active CLI integrity mismatch');
  const link = await readlink(paths.bin);
  if (link !== join(current.payloadRoot, 'dist', 'cli.js')) throw new Error('entrypoint identity mismatch');
}
async function restorePrior(paths: AdpcPaths, prior: InstallManifest): Promise<void> {
  const current: CurrentManifest = { schemaVersion: 1, activeVersion: prior.activeVersion, activeIdentity: prior.activeIdentity, payloadRoot: prior.payloadRoot, integrity: prior.integrity };
  await atomicJson(paths.current, current);
  if (await exists(prior.payloadRoot)) await activateEntrypoint(paths, prior.payloadRoot);
}
async function removeActive(paths: AdpcPaths): Promise<void> {
  await rm(paths.bin, { force: true });
  await rm(paths.current, { force: true });
}
export function safeError(error: unknown): string { return error instanceof Error ? error.message.replace(/(token|secret|password|authorization)=[^\s]+/gi, '$1=<redacted>') : 'unknown error'; }
