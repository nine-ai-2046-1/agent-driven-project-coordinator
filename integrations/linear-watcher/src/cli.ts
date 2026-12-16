#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './validate.js';
import { hostname } from 'node:os';
import { runDoctor } from './doctor.js';
import { clearDuplicateBrief, clearPreemptionStreak } from './doubao-run.js';
import { parseClearArguments } from './cli-args.js';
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
  monitorConfigPath: resolve(process.env.XDG_CONFIG_HOME ?? resolve(process.env.HOME ?? '', '.config'), 'adpc', 'config.json')
  // No `projectId` default on purpose: v0.1.x defaulted to `P-NIN-22`, so forgetting `--project-id` silently
  // watched the coordinator's own project instead of everything assigned to the viewer (D5, breaking change).
};
const usage = `Usage: watcher.sh [doctor | clear-streak <ISSUE> | clear-duplicate <ISSUE> [--all | --hash <sha256:...>]] [--harness opencode|doubao] [--binary <path>] [--every 5m] [--project-dir <path>] [--workspace-dir <path>] [--project-id P-NIN-22 | --all-projects] [--busy-ttl 30m] [--dispatch-timeout 60m] [--dry-run]\n\nLinear auth is required in --project-dir. Omit --every for one shot. --dry-run reads the state to decide but never writes it: no lock, no comment, no persistence.\n\`clear-streak\` is the human exit from PREEMPTED_ESCALATE: it zeroes the counter and nothing else.\n\`clear-duplicate\` is the human exit from DUPLICATE_BRIEF: it forgets the last delivered brief, the one named by --hash (the refusal message prints the exact hash; the match is exact, and a missing value is an error), or all of them with --all, so the same brief may be sent again.\nDispatch timeout, highest first: a \`timeout:90m\` label on the card, then .project-coordinator/watcher-runtime.json ({\\"dispatchTimeoutMs\\":\\"90m\\"}, re-read every tick), then --dispatch-timeout / ADPC_DISPATCH_TIMEOUT, then 60m. Several \`timeout:\` labels on one card resolve to the largest budget; the ones that do not parse are reported once per change.`;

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
  let argvScope: { kind: 'all' } | { kind: 'project'; projectId: string } = { kind: 'all' };
  try {
    const parsed = parseOptions();
    const projectId = parsed.projectId;
    argvScope = projectId === undefined ? { kind: 'all' } : { kind: 'project', projectId };
  } catch { /* doctor must still report with a bad argv */ }
  const report = await runDoctor({ workspaceDir, host: hostname(), argvScope });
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
  const parsed = parseClearArguments('clear-streak', process.argv.slice(3));
  const options = parseArgs(parsed.flags, defaults);
  const result = await clearPreemptionStreak(options.workspaceDir, parsed.identifier);
  console.log(JSON.stringify({ ok: result.changed, ...result }));
  if (!result.changed) process.exitCode = 1;
}

async function clearDuplicate(): Promise<void> {
  const parsed = parseClearArguments('clear-duplicate', process.argv.slice(3));
  const options = parseArgs(parsed.flags, defaults);
  const result = await clearDuplicateBrief(options.workspaceDir, parsed.identifier, { all: parsed.all, ...(parsed.hash === undefined ? {} : { hash: parsed.hash }) });
  console.log(JSON.stringify({ ok: result.changed, ...result }));
  if (!result.changed) process.exitCode = 1;
}

async function main(): Promise<void> {
  if (process.argv[2] === 'doctor') { await doctor(); return; }
  if (process.argv[2] === 'clear-streak') { await clearStreak(process.argv[3]); return; }
  if (process.argv[2] === 'clear-duplicate') { await clearDuplicate(); return; }
  let options;
  try { options = parseOptions(); }
  catch (error) {
    if ((error as Error).message === 'HELP') { console.log(usage); return; }
    throw error;
  }
  // 3.2: the first line of the log says what this watcher is looking at, so a forgotten flag is visible
  // without waiting for a card to (not) appear.
  const scope = options.projectId === undefined ? 'all assigned issues' : `project ${options.projectId}`;
  console.error(`linear-watcher: scope: ${scope}${options.allProjects === true ? ' (--all-projects)' : ''}`);
  if (!options.everyMs) { await once(options); return; }
  await runIntervalLoop({ everyMs: options.everyMs, worker: async () => { await once(options); } });
}

main().catch((error) => {
  console.error(`linear-watcher: ${(error as Error).message}`);
  process.exitCode = 1;
});
