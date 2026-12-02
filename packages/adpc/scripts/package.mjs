#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

const [output, identity = process.argv[3] ?? 'development'] = process.argv.slice(2);
if (!output) throw new Error('usage: package.mjs <output> [identity]');
const packageDir = resolve(import.meta.dirname, '..');
const packageJson = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
const target = resolve(output);
await mkdir(target, { recursive: false });
await cp(join(packageDir, 'dist'), join(target, 'dist'), { recursive: true });
await cp(join(packageDir, 'package.json'), join(target, 'package.json'));
await cp(join(packageDir, 'package-lock.json'), join(target, 'package-lock.json'));
await cp(join(packageDir, '..', '..', 'COORDINATOR.md'), join(target, 'COORDINATOR.md'));
await cp(join(packageDir, '..', '..', 'shared'), join(target, 'shared'), { recursive: true });
await cp(join(packageDir, '..', '..', 'integrations', 'linear-watcher'), join(target, 'integrations', 'linear-watcher'), { recursive: true, filter: (source) => !source.includes('/node_modules') });
const files = {};
for (const path of await walk(target)) {
  if (path === 'payload.json') continue;
  files[path] = await hash(join(target, path));
}
const manifest = { schemaVersion: 1, version: packageJson.version, identity, files };
await writeFile(join(target, 'payload.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });

async function walk(root, current = root) {
  const output = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) output.push(...await walk(root, path));
    else if (entry.isFile()) output.push(relative(root, path));
    else throw new Error(`unsupported payload entry: ${relative(root, path)}`);
  }
  return output.sort();
}
async function hash(path) {
  const hash = createHash('sha256');
  hash.update(await readFile(path));
  return hash.digest('hex');
}
