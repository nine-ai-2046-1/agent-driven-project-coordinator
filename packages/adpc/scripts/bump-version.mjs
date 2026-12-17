#!/usr/bin/env node
// Bump the adpc version in packages/adpc/package.json (single source of truth).
// Usage: node packages/adpc/scripts/bump-version.mjs [patch|minor|major|X.Y.Z]
//   default = patch
// Every PR that changes shipped code must bump the version; see docs/VERSIONING.md.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const packagePath = join(packageDir, 'package.json');
const lockPath = join(packageDir, 'package-lock.json');

function fail(message) {
  console.error(`bump-version: ${message}`);
  process.exit(1);
}

function parse(version) {
  const match = SEMVER.exec(version);
  if (!match) fail(`not a plain semver version: ${version}`);
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function format({ major, minor, patch }) {
  return `${major}.${minor}.${patch}`;
}

function compare(a, b) {
  // Objects compare as "[object Object]" in both directions, so `parse(x) <= parse(y)` was always true and
  // every explicit X.Y.Z bump was refused. Compare the numbers.
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function next(current, target) {
  if (SEMVER.test(target)) {
    if (compare(parse(target), parse(current)) <= 0) fail(`explicit version ${target} must be greater than current ${current}`);
    return target;
  }
  const base = parse(current);
  if (target === 'patch') return format({ ...base, patch: base.patch + 1 });
  if (target === 'minor') return format({ major: base.major, minor: base.minor + 1, patch: 0 });
  if (target === 'major') return format({ major: base.major + 1, minor: 0, patch: 0 });
  return fail(`unknown bump kind: ${target} (use patch|minor|major|X.Y.Z)`);
}

const kind = process.argv[2] ?? 'patch';
const packageJson = JSON.parse(await readFile(packagePath, 'utf8'));
const currentVersion = packageJson.version;
if (typeof currentVersion !== 'string') fail('packages/adpc/package.json has no version field');
const updatedVersion = next(currentVersion, kind);

packageJson.version = updatedVersion;
await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);

let lockNote = '';
try {
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  lock.version = updatedVersion;
  if (lock.packages?.['']) lock.packages[''].version = updatedVersion;
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  lockNote = ' (+ package-lock.json)';
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}

console.log(`adpc ${currentVersion} -> ${updatedVersion}${lockNote}`);
console.log('Next: commit this with your change; `adpc version` on an instance will report the new number after reinstall.');
