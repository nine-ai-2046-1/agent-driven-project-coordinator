import type { HarnessName } from './setup-types.js';

const harnessNames: HarnessName[] = ['opencode', 'copilot', 'cursor', 'doubao'];
const harnessList = 'opencode, copilot, cursor, or doubao';
function isHarness(value: string | undefined): value is HarnessName { return value !== undefined && (harnessNames as string[]).includes(value); }

export interface CliOptions {
  command: 'help' | 'version' | 'doctor' | 'upgrade' | 'rollback' | 'uninstall' | 'setup' | 'init' | 'watcher-start' | 'watcher-stop' | 'watcher-status' | 'watcher-restart' | 'watcher-sweep' | 'watcher-dry-run' | 'watchers-list' | 'pc-start' | 'pc-stop' | 'progress';
  json: boolean;
  check: boolean;
  force: boolean;
  all: boolean;
  kill: boolean;
  projectDir?: string;
  dryRun?: boolean;
  sourceType: 'release' | 'source';
  payload?: string;
  target?: HarnessName;
  harness?: HarnessName;
  sessionId?: string;
  agentMonitor?: string;
  interval: string;
  /** Absent means "every issue assigned to the viewer" — the D5 default. No silent P-NIN-22. */
  projectId?: string;
  allProjects: boolean;
  graceMs: number;
  timezone: 'UTC' | 'UTC+8';
  issue?: string;
  phase?: string;
  summary?: string;
  reason?: string;
  evidenceFile?: string;
  files?: string;
  risk?: string;
  next?: string;
}

export function parseArgs(args: string[]): CliOptions {
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) return { command: 'help', json: false, check: false, force: false, all: false, kill: false, sourceType: 'release', interval: '5m', graceMs: 5_000, timezone: 'UTC+8', allProjects: false };
  let command = args[0] ?? '';
  let offset = 1;
  let harness: HarnessName | undefined;
  if (command === 'pc-start-coordinator' || command === 'pc-stop-coordinator') {
    const candidate = args[1];
    if (!isHarness(candidate)) throw new Error(`${command} requires ${harnessList}`);
    harness = candidate; command = command.startsWith('pc-start') ? 'pc-start' : 'pc-stop'; offset = 2;
  }
  if (command === 'watcher') { const action = args[1]; if (!action || !['start', 'stop', 'status', 'restart', 'sweep', 'dry-run'].includes(action)) throw new Error('watcher requires start, stop, status, restart, sweep, or dry-run'); command = `watcher-${action}`; offset = 2; }
  else if (command === 'watchers' && args[1] === 'list') { command = 'watchers-list'; offset = 2; }
  if (!['version', 'doctor', 'upgrade', 'rollback', 'uninstall', 'setup', 'init', 'watcher-start', 'watcher-stop', 'watcher-status', 'watcher-restart', 'watcher-sweep', 'watcher-dry-run', 'watchers-list', 'pc-start', 'pc-stop', 'progress'].includes(command)) throw new Error(`unknown command: ${command}`);
  const result: CliOptions = { command: command as CliOptions['command'], json: false, check: false, force: false, all: false, kill: false, sourceType: 'release', interval: '5m', graceMs: 5_000, timezone: 'UTC+8', allProjects: false, ...(harness ? { harness } : {}) };
  const seen = new Set<string>();
  for (let index = offset; index < args.length; index++) {
    const item = args[index];
    if (item !== undefined) seen.add(item);
    if (item === '--json') result.json = true;
    else if (item === '--check') result.check = true;
    else if (item === '--force') result.force = true;
    else if (item === '--all') result.all = true;
    else if (item === '--kill') result.kill = true;
    else if (item === '--project-dir') { const value = args[++index]; if (!value) throw new Error('--project-dir requires a directory'); result.projectDir = value; }
    else if (item === '--target') { const value = args[++index]; if (!isHarness(value)) throw new Error(`--target must be ${harnessList}`); result.target = value; }
    else if (item === '--harness') { const value = args[++index]; if (!isHarness(value)) throw new Error(`--harness must be ${harnessList}`); result.harness = value; }
    else if (item === '--session') { const value = args[++index]; if (!value) throw new Error('--session requires a session ID'); result.sessionId = value; }
    else if (item === '--agent-monitor') { const value = args[++index]; if (!value) throw new Error('--agent-monitor requires a project number or ID'); result.agentMonitor = value; }
    else if (item === '--payload') { const value = args[++index]; if (!value) throw new Error('--payload requires a directory'); result.payload = value; }
    else if (item === '--source') { const value = args[++index]; if (value !== 'release' && value !== 'source') throw new Error('--source must be release or source'); result.sourceType = value; }
    else if (item === '--every') { const value = args[++index]; if (!value) throw new Error('--every requires an interval'); result.interval = value; }
    // A project scope is either Linear's canonical project id (`P-<TEAM>-<n>`) or the project's own UUID:
    // Linear exposes a canonical id only for some projects, and the watcher passes the value straight to
    // `linear issue list --project`, which accepts either form.
    else if (item === '--project-id') { const value = args[++index]; if (!value || !/^(?:P-[A-Z]+-\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(value)) throw new Error('--project-id must be canonical or a project UUID'); result.projectId = value; }
    else if (item === '--all-projects') result.allProjects = true;
    else if (item === '--grace') { const value = Number(args[++index]); if (!Number.isSafeInteger(value) || value < 0 || value > 60_000) throw new Error('--grace must be 0-60000ms'); result.graceMs = value; }
    else if (item === '--timezone') { const value = args[++index]; if (value !== 'UTC' && value !== 'UTC+8') throw new Error('--timezone must be UTC or UTC+8'); result.timezone = value; }
    else if (item === '--issue') { const v = args[++index]; if (v !== undefined) result.issue = v; }
    else if (item === '--phase') { const v = args[++index]; if (v !== undefined) result.phase = v; }
    else if (item === '--summary') { const v = args[++index]; if (v !== undefined) result.summary = v; }
    else if (item === '--reason') { const v = args[++index]; if (v !== undefined) result.reason = v; }
    else if (item === '--evidence-file') { const v = args[++index]; if (v !== undefined) result.evidenceFile = v; }
    else if (item === '--files') { const v = args[++index]; if (v !== undefined) result.files = v; }
    else if (item === '--risk') { const v = args[++index]; if (v !== undefined) result.risk = v; }
    else if (item === '--next') { const v = args[++index]; if (v !== undefined) result.next = v; }
    else if (item === '--dry-run') { result.dryRun = true; }
    else throw new Error(`unknown option: ${item}`);
  }
  if (result.command === 'upgrade' && !result.payload) throw new Error('upgrade requires --payload <dir>');
  if (result.command !== 'upgrade' && (result.payload || result.sourceType !== 'release')) throw new Error('upgrade-only option supplied');
  if (result.command !== 'setup' && (result.target || result.check || result.agentMonitor)) throw new Error('--target/--check/--agent-monitor are setup-only');
  const watcherCommands = ['watcher-start', 'watcher-stop', 'watcher-status', 'watcher-restart', 'watcher-dry-run'];
  if (result.projectDir && !watcherCommands.includes(result.command)) throw new Error('--project-dir is supported by watcher start/stop/status/restart/dry-run only');
  if (result.all && !['watcher-stop', 'watcher-status'].includes(result.command)) throw new Error('--all is supported by watcher stop/status only');
  if (result.kill && result.command !== 'watcher-sweep') throw new Error('--kill is supported by watcher sweep only');
  if (result.force && !['upgrade', 'setup', 'watcher-stop', 'watcher-restart', 'pc-stop', 'watcher-sweep'].includes(result.command)) throw new Error('--force is supported only by setup, upgrade, watcher stop/restart/sweep, or pc-stop');
  // `--dry-run` is not a magic "rehearse this" prefix. `watcher stop --dry-run` used to stop for real and
  // `uninstall --dry-run` used to uninstall for real, which is the same swallowed-flag bug that made
  // `watcher start --dry-run` dangerous. Only the two watcher commands that refuse by name, plus `progress`
  // (which implements it), may carry it; everything else is told rather than obeyed.
  if (result.dryRun && !['watcher-start', 'watcher-restart', 'progress', 'watcher-dry-run'].includes(result.command)) {
    throw new Error(`--dry-run is not supported for ${result.command.replace('-', ' ')}; it is not a rehearsal for every action (use \`adpc watcher dry-run\` for a watcher rehearsal)`);
  }
  if (result.command === 'watcher-dry-run') {
    // The rehearsal is exactly one foreground tick: an interval, a stop grace or a display timezone would be
    // silently ignored, and silently ignored options are how the original bug read.
    for (const [flag, why] of [['--every', 'a dry run is one tick, not an interval'], ['--grace', 'a dry run stops nothing'], ['--timezone', 'the engine prints plain decision lines, not a status table']] as const) {
      if (seen.has(flag)) throw new Error(`${flag} is not supported by watcher dry-run: ${why}`);
    }
    if (result.dryRun) throw new Error('watcher dry-run is already a dry run; the --dry-run flag is redundant');
  }
  if (result.json && !['version', 'doctor', 'setup', 'watcher-start', 'watcher-stop', 'watcher-status', 'watcher-restart', 'watcher-sweep', 'watchers-list', 'pc-start', 'pc-stop', 'progress'].includes(result.command)) throw new Error('--json is unsupported for this command');
  return result;
}
