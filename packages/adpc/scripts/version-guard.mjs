#!/usr/bin/env node
// Compare packages/adpc/package.json against a base git revision.
// Exit 0 = head version is strictly greater (PR is fine)
// Exit 2 = head version is not greater (needs a bump)
// Exit 3 = version is not plain X.Y.Z, or the base revision is unreadable
// Usage: node packages/adpc/scripts/version-guard.mjs [--base <git-rev>] [--path <file>] [--json]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const baseRev = arg('--base', 'HEAD~1');
const relPath = arg('--path', 'packages/adpc/package.json');
const json = process.argv.includes('--json');

function fail(code, message) {
  if (json) console.log(JSON.stringify({ ok: false, code, error: message }));
  else console.error(`version-guard: ${message}`);
  process.exit(code);
}

function read(version, where) {
  const match = SEMVER.exec(version ?? '');
  if (!match) fail(3, `${where} version is not plain X.Y.Z: ${JSON.stringify(version)}`);
  return match.slice(1).map(Number);
}

function readBase() {
  try {
    const raw = execFileSync('git', ['show', `${baseRev}:${relPath}`], { cwd: join(packageDir, '..', '..'), encoding: 'utf8' });
    return JSON.parse(raw).version;
  } catch (error) {
    return fail(3, `cannot read ${relPath} at ${baseRev}: ${String(error.message ?? error).split('\n')[0]}`);
  }
}

const headVersion = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).version;
const baseVersion = readBase();
const head = read(headVersion, 'head');
const base = read(baseVersion, 'base');

let relation = 'equal';
for (let index = 0; index < 3; index += 1) {
  if (head[index] > base[index]) { relation = 'greater'; break; }
  if (head[index] < base[index]) { relation = 'lower'; break; }
}

const payload = { ok: relation === 'greater', base: baseVersion, head: headVersion, relation };
if (json) console.log(JSON.stringify(payload));
else console.log(`version-guard: ${baseVersion} -> ${headVersion} (${relation})`);

if (relation !== 'greater') {
  console.error('version-guard: bump packages/adpc/package.json before merging (node packages/adpc/scripts/bump-version.mjs)');
  process.exit(2);
}
