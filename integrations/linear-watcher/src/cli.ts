#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './validate.js';
import { hostname } from 'node:os';
import { runDoctor } from './doctor.js';
import { clearPreemptionStreak } from './doubao-run.js';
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
const usage = `Usage: watcher.sh [doctor | clear-streak <ISSUE>] [--harness opencode|doubao] [--binary <path>] [--every 5m] [--project-dir <path>] [--workspace-dir <path>] [--project-id P-NIN-22] [--busy-ttl 30m] [--dispatch-timeout 15m] [--dry-run]\n\nLinear auth is required in --project-dir. Omit --every for one shot.\n\`clear-streak\` is the human exit from PREEMPTED_ESCALATE: it zeroes the counter and nothing else.`;

async function once(options: Awaited<ReturnType<typeof parseOptions>>): Promise<void> {
  const result = await pollWithLock(options);
  console.log(JSON.stringify({ ok: true, ...result }));
}
function parseOptions() { return parseArgs(process.argv.slice(2), defaults); }

/**
 * `watcher doctor` — read-only (§9.2). It prints the findings and sets a non-zero exit code; there is no
 * repair path in P1, and nothing below writes to the registry or to a lock.
 */
async function doctor(): Promise<void> {
  // The real entry point passes the scope it was started with: without it the SCOPE_* checks can never fire
  // for the one caller that actually dispatches (review round 1, should-fix).
  let projectId = defaults.projectId;
  try { projectId = parseOptions().projectId; } catch { /* doctor must still report with a bad argv */ }
  const report = await runDoctor({ workspaceDir, host: hostname(), argvScope: { kind: 'project', projectId } });
  console.log(JSON.stringify(report, null, 2));
  if (report.migrationRecipe) console.error(report.migrationRecipe);
  if (!report.ok) process.exitCode = 1;
}

/**
 * `watcher clear-streak <ISSUE>` — the only write the CLI performs outside a tick. It exists because
 * §4.3.1 escalates to a human: without a documented, narrow way to say "I looked, try again", the escalation
 * is a dead end and an operator's next move is to hand-edit the registry.
 */
async function clearStreak(identifier: string | undefined): Promise<void> {
  if (!identifier) throw new Error('clear-streak requires an issue identifier like NIN-123');
  const options = parseOptions();
  const result = await clearPreemptionStreak(options.workspaceDir, identifier);
  console.log(JSON.stringify({ ok: result.changed, ...result }));
  if (!result.changed) process.exitCode = 1;
}

async function main(): Promise<void> {
  if (process.argv[2] === 'doctor') { await doctor(); return; }
  if (process.argv[2] === 'clear-streak') { await clearStreak(process.argv[3]); return; }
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
