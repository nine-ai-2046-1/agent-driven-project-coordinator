#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
const [manifestPath, artifactPath] = process.argv.slice(2);
if (!manifestPath || !artifactPath) throw new Error('usage: verify-release.mjs <release.json> <artifact>');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
if (manifest.schemaVersion !== 1 || typeof manifest.version !== 'string' || typeof manifest.identity !== 'string' || manifest.artifact !== 'adpc.tar.gz') throw new Error('invalid release manifest');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(manifest.version)) throw new Error('invalid release version');
if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/.test(manifest.identity)) throw new Error('invalid release identity');
if (manifest.integrity?.algorithm !== 'sha256' || !/^[a-f0-9]{64}$/.test(manifest.integrity.digest)) throw new Error('invalid release digest');
const actual = createHash('sha256').update(await readFile(artifactPath)).digest('hex');
if (actual !== manifest.integrity.digest) throw new Error('release manifest digest mismatch');
console.log(JSON.stringify({ version: manifest.version, identity: manifest.identity }));
