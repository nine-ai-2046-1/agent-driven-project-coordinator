import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { constants, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await stat(path);
  if (!info.isDirectory()) throw new Error(`expected directory: ${path}`);
  await (await import('node:fs/promises')).chmod(path, 0o700).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTSUP') throw error;
  });
}
export async function readJson(path: string): Promise<unknown> {
  const raw = await readFile(path, 'utf8');
  try { return JSON.parse(raw); } catch { throw new Error(`${path} contains invalid JSON`); }
}
export async function atomicJson(path: string, value: unknown): Promise<void> {
  await ensurePrivateDir(dirname(path));
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally { await handle.close(); }
  try { await rename(temporary, path); } catch (error) { await rm(temporary, { force: true }); throw error; }
}
export async function hashFile(path: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', () => resolve(hash.digest('hex')));
  });
}
export async function writePrivate(path: string, value: string): Promise<void> {
  await ensurePrivateDir(dirname(path));
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try { await handle.writeFile(value, 'utf8'); await handle.sync(); } finally { await handle.close(); }
}
export async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
export async function remove(path: string): Promise<void> { await rm(path, { recursive: true, force: true }); }
export async function writeTextAtomic(path: string, value: string): Promise<void> {
  await ensurePrivateDir(dirname(path));
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, value, { mode: 0o600, flag: 'wx' });
  try { await rename(temporary, path); } catch (error) { await rm(temporary, { force: true }); throw error; }
}
