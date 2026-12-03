import { cp, lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { hashFile, readJson } from './fs.js';
import { parsePayload } from './validate.js';

const required = ['package.json', 'dist/cli.js', 'dist/watcher-child.js', 'integrations/linear-watcher/dist/cli.js'];

export function assertArchiveName(name: string): void {
  if (name.includes('..') || name.startsWith('/') || name.startsWith('\\') || name.includes('\0')) throw new Error(`unsafe archive path: ${name}`);
}
export async function verifyPayload(root: string): Promise<ReturnType<typeof parsePayload>> {
  const payloadPath = join(root, 'payload.json');
  const manifest = parsePayload(await readJson(payloadPath));
  for (const entry of required) {
    if (!(await existsWithin(root, entry))) throw new Error(`payload is missing ${entry}`);
  }
  const actual = new Set<string>([...await walkFiles(root)].filter((path) => path !== 'payload.json'));
  const expected = new Set(Object.keys(manifest.files));
  if (actual.size !== expected.size || [...expected].some((path) => !actual.has(path))) throw new Error('payload file inventory does not match manifest');
  for (const [path, expectedDigest] of Object.entries(manifest.files)) {
    assertArchiveName(path);
    const full = resolve(root, path);
    if (!full.startsWith(`${resolve(root)}${sep}`)) throw new Error(`unsafe payload path: ${path}`);
    const item = await lstat(full);
    if (!item.isFile() || item.isSymbolicLink()) throw new Error(`payload entry is not a regular file: ${path}`);
    if (await hashFile(full) !== expectedDigest) throw new Error(`payload checksum mismatch: ${path}`);
  }
  return manifest;
}
export async function copyPayload(source: string, target: string): Promise<void> {
  const sourceReal = resolve(source);
  await cp(sourceReal, target, { recursive: true, dereference: false, errorOnExist: true, force: false });
}
export async function makePayloadManifest(root: string, version: string, identity: string): Promise<ReturnType<typeof parsePayload>> {
  const files: Record<string, string> = {};
  for (const path of await walkFiles(root)) {
    if (path === 'payload.json') continue;
    assertArchiveName(path);
    const full = join(root, path);
    const item = await lstat(full);
    if (!item.isFile() || item.isSymbolicLink()) throw new Error(`payload entry is not a regular file: ${path}`);
    files[path] = await hashFile(full);
  }
  const manifest = parsePayload({ schemaVersion: 1, version, identity, files });
  return manifest;
}
async function existsWithin(root: string, path: string): Promise<boolean> {
  try { return (await lstat(join(root, path))).isFile(); } catch { return false; }
}
async function walkFiles(root: string, current = root): Promise<string[]> {
  const output: string[] = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`payload contains symlink: ${relative(root, full)}`);
    if (entry.isDirectory()) output.push(...await walkFiles(root, full));
    else if (entry.isFile()) output.push(relative(root, full));
  }
  return output.sort();
}
