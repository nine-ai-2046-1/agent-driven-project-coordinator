import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

export async function fixturePayload(root: string, version: string, identity: string, cli = '#!/usr/bin/env node\n'): Promise<string> {
  const payload = join(root, `payload-${version}`);
  await mkdir(join(payload, 'dist'), { recursive: true });
  await mkdir(join(payload, 'integrations', 'linear-watcher', 'dist'), { recursive: true });
  await writeFile(join(payload, 'package.json'), JSON.stringify({ name: 'adpc-fixture', version }));
  await writeFile(join(payload, 'dist', 'cli.js'), cli, { mode: 0o600 });
  await writeFile(join(payload, 'dist', 'watcher-child.js'), '// fixture watcher child\n', { mode: 0o600 });
  await writeFile(join(payload, 'integrations', 'linear-watcher', 'dist', 'cli.js'), '// fixture watcher engine\n', { mode: 0o600 });
  const files: Record<string, string> = {};
  for (const file of await walk(payload)) if (file !== 'payload.json') files[file] = hash(await readFile(join(payload, file)));
  await writeFile(join(payload, 'payload.json'), JSON.stringify({ schemaVersion: 1, version, identity, files }));
  return payload;
}
export function testPaths(home: string): { home: string; bin: string; data: string; state: string; versions: string; current: string; install: string; lock: string; staging: string } {
  return { home, bin: join(home, '.local/bin/adpc'), data: join(home, '.local/share/adpc'), state: join(home, '.local/state/adpc'), versions: join(home, '.local/share/adpc/versions'), current: join(home, '.local/share/adpc/current.json'), install: join(home, '.local/state/adpc/install.json'), lock: join(home, '.local/state/adpc/install.lock'), staging: join(home, '.local/state/adpc/staging') };
}
export async function walk(root: string, current = root): Promise<string[]> {
  const output: string[] = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) output.push(...await walk(root, path));
    else output.push(relative(root, path));
  }
  return output.sort();
}
function hash(value: Buffer): string { return createHash('sha256').update(value).digest('hex'); }
