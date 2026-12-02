#!/usr/bin/env node
import { realpath } from 'node:fs/promises';
import { install, safeError } from './installer.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] !== 'install') throw new Error('internal installer entry accepts install only');
  const payloadIndex = args.indexOf('--payload');
  const sourceIndex = args.indexOf('--source');
  const payload = payloadIndex >= 0 ? args[payloadIndex + 1] : undefined;
  const source = sourceIndex >= 0 ? args[sourceIndex + 1] : undefined;
  if (!payload || (source !== 'release' && source !== 'source')) throw new Error('invalid internal installer arguments');
  const result = await install({ payload: await realpath(payload), sourceType: source });
  console.log(JSON.stringify({ ok: true, ...result }));
}
main().catch((error) => { console.error(`adpc installer: ${safeError(error)}`); process.exitCode = 1; });
