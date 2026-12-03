#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

const INTEGRITY_EXIT = 6;
const USAGE_EXIT = 2;

function fail(code, message) {
  console.error(`adpc package: ${message}`);
  process.exit(code);
}

function isSameOrChild(candidate, parent) {
  const rel = relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

const [output, identity = process.argv[3] ?? 'development'] = process.argv.slice(2);
if (!output) fail(USAGE_EXIT, 'usage: package.mjs <output> [identity]');

const packageDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(packageDir, '..', '..');
const adpcDist = join(packageDir, 'dist');
const watcherDir = join(repoRoot, 'integrations', 'linear-watcher');
const watcherDist = join(watcherDir, 'dist');
const target = resolve(output);

if (isSameOrChild(target, adpcDist) || isSameOrChild(target, watcherDist) || isSameOrChild(target, packageDir)) {
  fail(INTEGRITY_EXIT, `output directory must be outside source tree: ${target}`);
}

const requiredSources = [
  join(packageDir, 'dist', 'cli.js'),
  join(packageDir, 'dist', 'watcher-child.js'),
  join(packageDir, 'package.json'),
  join(packageDir, 'package-lock.json'),
  join(repoRoot, 'COORDINATOR.md'),
  join(watcherDir, 'dist', 'cli.js'),
];

for (const req of requiredSources) {
  const info = await lstat(req).catch(() => null);
  if (!info || !info.isFile()) {
    fail(INTEGRITY_EXIT, `required runtime file is missing: ${req}`);
  }
}

const packageJson = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
await mkdir(target, { recursive: false });
await cp(adpcDist, join(target, 'dist'), { recursive: true });
await cp(join(packageDir, 'package.json'), join(target, 'package.json'));
await cp(join(packageDir, 'package-lock.json'), join(target, 'package-lock.json'));
await cp(join(repoRoot, 'COORDINATOR.md'), join(target, 'COORDINATOR.md'));
await cp(join(repoRoot, 'shared'), join(target, 'shared'), { recursive: true });
await cp(watcherDir, join(target, 'integrations', 'linear-watcher'), {
  recursive: true,
  filter: (source) => !source.includes('/node_modules'),
});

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
    else fail(INTEGRITY_EXIT, `unsupported payload entry: ${relative(root, path)}`);
  }
  return output.sort();
}
async function hash(path) {
  const h = createHash('sha256');
  h.update(await readFile(path));
  return h.digest('hex');
}
