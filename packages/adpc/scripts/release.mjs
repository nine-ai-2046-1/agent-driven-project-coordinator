#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const output = resolve(process.argv[2] ?? 'release');
const identity = process.argv[3] ?? process.env.GITHUB_SHA;
if (!identity || !/^[0-9a-f]{40}$/i.test(identity)) throw new Error('release requires a 40-character commit identity');
const packageDir = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const payload = join(output, 'payload');
const packageResult = spawnSync(process.execPath, [join(packageDir, 'scripts', 'package.mjs'), payload, identity], { stdio: 'inherit' });
if (packageResult.status !== 0) process.exit(packageResult.status ?? 1);
const artifact = join(output, 'adpc.tar.gz');
const tar = spawnSync('tar', ['-czf', artifact, '-C', output, 'payload'], { stdio: 'inherit' });
if (tar.status !== 0) process.exit(tar.status ?? 1);
const digest = createHash('sha256').update(await readFile(artifact)).digest('hex');
const manifest = { schemaVersion: 1, version: pkg.version, identity, artifact: 'adpc.tar.gz', integrity: { algorithm: 'sha256', digest } };
await writeFile(join(output, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
await writeFile(join(output, 'SHA256SUMS'), `${digest}  adpc.tar.gz\n`, { mode: 0o600 });
