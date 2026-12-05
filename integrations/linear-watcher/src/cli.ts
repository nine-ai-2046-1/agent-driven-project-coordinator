#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './validate.js';
import { pollWithLock } from './watcher.js';
import { runIntervalLoop } from './loop.js';

const moduleDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(moduleDir, '..');
const workspaceDir = resolve(packageDir, '..', '..');
const defaults = {
  projectDir: workspaceDir,
  workspaceDir,
  statePath: resolve(workspaceDir, '.project-coordinator', 'linear-watcher-state.json'),
  lockPath: resolve(workspaceDir, '.project-coordinator', 'linear-watcher.lock'),
  monitorConfigPath: resolve(process.env.XDG_CONFIG_HOME ?? resolve(process.env.HOME ?? '', '.config'), 'adpc', 'config.json'),
  projectId: 'P-NIN-22'
};
const usage = `Usage: watcher.sh [--every 5m] [--project-dir <path>] [--workspace-dir <path>] [--project-id P-NIN-22] [--busy-ttl 30m] [--dispatch-timeout 15m] [--dry-run]\n\nLinear auth is required in --project-dir. Omit --every for one shot.`;

async function once(options: Awaited<ReturnType<typeof parseOptions>>): Promise<void> {
  const result = await pollWithLock(options);
  console.log(JSON.stringify({ ok: true, ...result }));
}
function parseOptions() { return parseArgs(process.argv.slice(2), defaults); }

async function main(): Promise<void> {
  let options;
  try { options = parseOptions(); }
  catch (error) {
    if ((error as Error).message === 'HELP') { console.log(usage); return; }
    throw error;
  }
  if (!options.everyMs) { await once(options); return; }
  await runIntervalLoop({ everyMs: options.everyMs, worker: async () => { await once(options); } });
}

main().catch((error) => {
  console.error(`linear-watcher: ${(error as Error).message}`);
  process.exitCode = 1;
});
