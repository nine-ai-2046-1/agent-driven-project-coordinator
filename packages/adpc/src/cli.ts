#!/usr/bin/env node
import { realpath } from 'node:fs/promises';
import { getPaths } from './paths.js';
import { doctor, install, rollback, safeError, uninstall } from './installer.js';
import { parseArgs } from './options.js';
import { setup } from './setup.js';
import { dryRunWatcher, listWatchers, restartWatcher, startWatcher, stopWatcher, watcherStatus, displayTimestamp } from './watcher-lifecycle.js';
import type { WatcherManifest } from './watcher-types.js';
import { resolveScope, sweepReport } from './watcher-scope.js';
import { parseInterval } from './watcher-validate.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startCoordinator, stopCoordinator } from './coordinator-adapter.js';
import { resolveMonitorProject } from './monitor-linear.js';
import { monitorConfigPath, saveAgentMonitor } from './monitor-config.js';
import { runProgress } from './progress.js';
import { initProject } from './init.js';
import type { HarnessName } from './setup-types.js';

const usage = `Usage: adpc <command> [options]\n\nCommands:\n  version [--json]\n  setup [--check] [--json] [--target opencode|copilot|cursor|doubao] [--force] [--agent-monitor 24|P-NIN-24]\n  init [--harness opencode] [--session ses_...] [--json]\n  watcher start [--harness opencode|doubao] [--every 5m] [--project-id P-NIN-22] [--project-dir <dir>] [--force]\n  watcher stop [--project-dir <dir>] [--all] [--grace 5000] [--force]\n  watcher restart [--harness opencode|doubao] [--every 5m] [--project-dir <dir>] [--force]\n  watcher status [--project-dir <dir>] [--all] [--json]\n  watcher dry-run [--harness opencode|doubao] [--project-id P-NIN-22] [--project-dir <dir>]\n  watcher sweep [--kill] [--force] [--json]\n  watchers list [--json] [--timezone UTC|UTC+8]\n  pc-start-coordinator <opencode|copilot|cursor|doubao>\n  pc-stop-coordinator <opencode|copilot|cursor|doubao>\n  progress --issue NIN-x --phase <phase> --summary <s> --reason <r> --files <a,b> --evidence-file <f> --risk <rk> --next <n> [--dry-run] [--json]\n  doctor [--json]\n  upgrade --payload <dir> [--source release|source] [--force]\n  rollback\n  uninstall\n  --help\n`;

/** Only two harnesses have a dispatcher; refusing the others here keeps `adpc` from starting a watcher that cannot dispatch. */
function dispatcherHarness(value: HarnessName | undefined): { harness?: 'opencode' | 'doubao' } {
  if (value === undefined) return {};
  if (value !== 'opencode' && value !== 'doubao') { const error = new Error(`UNSUPPORTED_CAPABILITY: ${value} has no watcher dispatcher`) as Error & { code: number }; error.code = 3; throw error; }
  return { harness: value };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === 'help') { console.log(usage); return; }
  const paths = getPaths();
  switch (options.command) {
    case 'version': {
      const result = await doctor(paths);
      if (!result.ok) throw new Error(String(result.error));
      if (options.json) {
        console.log(JSON.stringify({ version: result.version, identity: result.identity, payloadRoot: result.payloadRoot }, null, 0));
        break;
      }
      console.log(result.version);
      break;
    }
    case 'doctor': console.log(JSON.stringify(await doctor(paths), null, options.json ? 0 : 2)); break;
    case 'setup': {
      let monitor: Awaited<ReturnType<typeof resolveMonitorProject>> | undefined;
      if (options.agentMonitor) { monitor = await resolveMonitorProject(options.agentMonitor, process.cwd()); if (options.check) { console.log(JSON.stringify({ ok: true, check: true, agentMonitor: monitor }, null, options.json ? 0 : 2)); break; } await saveAgentMonitor(monitor, monitorConfigPath()); }
      const report = await setup({ paths, check: options.check, force: options.force, ...(options.target ? { target: options.target } : {}) });
      const output = { ...report, ...(monitor ? { agentMonitor: monitor } : {}) };
      if (options.json) {
        console.log(JSON.stringify(output));
      } else {
        const summary = report.results.map((r) => `${r.harness}=${r.status}${r.skipped > 0 ? ` (${r.skipped} skipped; re-run with --force to update)` : ''}`).join(', ');
        console.log(`adpc setup: ${summary}${monitor ? ` | monitor=${monitor.projectId}` : ''}`);
      }
      if (!report.ok) process.exitCode = 5;
      break;
    }
    case 'init': {
      const report = await initProject({
        ...(options.harness ? { harness: options.harness } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      });
      if (options.json) {
        console.log(JSON.stringify(report));
      } else {
        console.log(`adpc init: bound ${report.harness} session ${report.sessionId}${report.sessionCreated ? ' (created)' : ' (existing)'} -> ${report.sessionPath}`);
        console.log(`Next: adpc pc-start-coordinator ${report.harness} --project-id P-NIN-22`);
      }
      break;
    }
    case 'watcher-start': {
      const version = await adpcVersion(paths.current);
      const result = await startWatcher({ paths, intervalMs: parseInterval(options.interval), ...(options.projectId === undefined ? {} : { projectId: options.projectId }), ...(options.allProjects ? { allProjects: true } : {}), version, force: options.force, graceMs: options.graceMs, ...(options.projectDir ? { cwd: options.projectDir } : {}), ...(dispatcherHarness(options.harness)), ...(options.dryRun ? { dryRun: true } : {}) });
      console.log(JSON.stringify({ ok: true, changed: result.changed, watcher: renderWatcher(result.manifest, options.timezone) }, null, options.json ? 0 : 2));
      break;
    }
    case 'watcher-dry-run': {
      // Foreground rehearsal: one engine tick with --dry-run. It creates the .project-coordinator directory if
      // this project has never run, and a monitor-project refusal still lands in the log — everything that
      // decides a dispatch (poll lock, state, manifest, registry, comment) is skipped.
      const code = await dryRunWatcher({ paths, ...(options.projectId === undefined ? {} : { projectId: options.projectId }), ...(options.allProjects ? { allProjects: true } : {}), ...(options.projectDir ? { cwd: options.projectDir } : {}), ...(dispatcherHarness(options.harness)) });
      if (code !== 0) process.exitCode = code;
      break;
    }
    case 'watcher-stop': {
      const scope = await resolveScope(paths, { ...(options.projectDir ? { projectDir: options.projectDir } : {}), ...(options.all ? { all: true } : {}) });
      if (scope.targets.length === 0) { reportNoScope('stop', scope.known, options.all); break; }
      // One unreachable record must never abort the rest of an --all sweep: the
      // whole point of 0.1.7 is that "stop" finishes what it can and says what it
      // could not, instead of dying halfway and leaving pollers behind.
      const rendered: unknown[] = [];
      const failures: Array<{ projectKey: string; canonicalCwd: string; error: string }> = [];
      for (const target of scope.targets) {
        try { rendered.push(renderWatcher(await stopWatcher({ paths, cwd: target.canonicalCwd, force: options.force, graceMs: options.graceMs }), options.timezone)); }
        catch (error) {
          const message = safeError(error);
          if (message.includes('no watcher is recorded')) rendered.push({ projectKey: target.projectKey, canonicalCwd: target.canonicalCwd, status: 'missing' });
          else failures.push({ projectKey: target.projectKey, canonicalCwd: target.canonicalCwd, error: message });
        }
      }
      console.log(JSON.stringify({ ok: failures.length === 0, ...(options.all || rendered.length > 1 ? { watchers: rendered, scope: scope.reason } : { watcher: rendered[0], scope: scope.reason }), ...(failures.length > 0 ? { failures } : {}) }, null, options.json ? 0 : 2));
      if (failures.length > 0) process.exitCode = 1;
      break;
    }
    case 'watcher-restart': {
      const version = await adpcVersion(paths.current);
      console.log(JSON.stringify({ ok: true, watcher: renderWatcher((await restartWatcher({ paths, intervalMs: parseInterval(options.interval), ...(options.projectId === undefined ? {} : { projectId: options.projectId }), ...(options.allProjects ? { allProjects: true } : {}), version, force: options.force, graceMs: options.graceMs, ...(options.projectDir ? { cwd: options.projectDir } : {}), ...(dispatcherHarness(options.harness)), ...(options.dryRun ? { dryRun: true } : {}) })).manifest, options.timezone) }, null, options.json ? 0 : 2));
      break;
    }
    case 'watcher-status': {
      const scope = await resolveScope(paths, { ...(options.projectDir ? { projectDir: options.projectDir } : {}), ...(options.all ? { all: true } : {}) });
      if (scope.targets.length === 0) { reportNoScope('status', scope.known, options.all); break; }
      const statuses = [];
      for (const target of scope.targets) statuses.push(await watcherStatus(paths, target.canonicalCwd));
      console.log(JSON.stringify(options.all || statuses.length > 1 ? { ok: true, watchers: statuses, scope: scope.reason } : statuses[0], null, options.json ? 0 : 2));
      break;
    }
    case 'watcher-sweep': {
      const report = await sweepReport(paths, { kill: Boolean(options.kill), force: options.force, graceMs: options.graceMs });
      console.log(JSON.stringify({ ok: report.survivors.length === 0, ...(options.kill ? {} : { note: 'report only; rerun with --kill to terminate recorded engines' }), ...report }, null, options.json ? 0 : 2));
      if (report.survivors.length > 0) process.exitCode = 1;
      break;
    }
    case 'watchers-list': {
      const watchers = (await listWatchers(paths)).map((watcher) => renderWatcher(watcher, options.timezone));
      console.log(JSON.stringify({ ok: true, watchers }, null, options.json ? 0 : 2));
      break;
    }
    case 'pc-start': {
      const version = await adpcVersion(paths.current);
      const report = await startCoordinator({ paths, harness: options.harness!, intervalMs: parseInterval(options.interval), ...(options.projectId === undefined ? {} : { projectId: options.projectId }), ...(options.allProjects ? { allProjects: true } : {}), version, ...(options.force ? { force: true } : {}) });
      console.log(JSON.stringify(report, null, options.json ? 0 : 2));
      break;
    }
    case 'pc-stop': {
      const version = await adpcVersion(paths.current);
      const report = await stopCoordinator({ paths, harness: options.harness!, intervalMs: parseInterval(options.interval), ...(options.projectId === undefined ? {} : { projectId: options.projectId }), ...(options.allProjects ? { allProjects: true } : {}), version, force: options.force, graceMs: options.graceMs });
      console.log(JSON.stringify(report, null, options.json ? 0 : 2));
      break;
    }
    case 'upgrade': {
      const payload = await realpath(options.payload ?? '');
      const result = await install({ paths, payload, sourceType: options.sourceType, force: options.force });
      // 0.1.7 (NIN-439): installing a payload never touched the pollers 0.1.6
      // sweeps, so tell the operator right here instead of letting them discover
      // two engines on one state file later.
      const stale = (await sweepReport(paths)).engines.filter((engine) => engine.version !== (result as { version?: string }).version);
      console.log(JSON.stringify({ ok: true, ...result, ...(stale.length > 0 ? { staleEngines: stale, warning: `${stale.length} watcher engine(s) still run an older payload; run adpc watcher sweep --kill or restart the affected project` } : {}) }));
      break;
    }
    case 'rollback': console.log(JSON.stringify({ ok: true, ...await rollback(paths) })); break;
    case 'uninstall': await uninstall(paths); console.log(JSON.stringify({ ok: true })); break;
    case 'progress': {
      const result = await runProgress({
        ...(options.issue ? { issue: options.issue } : {}),
        ...(options.phase ? { phase: options.phase } : {}),
        ...(options.summary ? { summary: options.summary } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
        ...(options.evidenceFile ? { evidenceFile: options.evidenceFile } : {}),
        ...(options.files ? { files: options.files } : {}),
        ...(options.risk ? { risk: options.risk } : {}),
        ...(options.next ? { next: options.next } : {}),
        dryRun: Boolean(options.dryRun),
      });
      if (options.json) console.log(JSON.stringify(result));
      else process.stdout.write(result.body);
      break;
    }
  }
}

async function adpcVersion(current: string): Promise<string> { const value = JSON.parse(await readFile(current, 'utf8')) as { activeVersion?: unknown }; if (typeof value.activeVersion !== 'string') throw new Error('ADPC current version is unavailable'); return value.activeVersion; }
function renderWatcher(watcher: object, timezone: 'UTC' | 'UTC+8'): Record<string, unknown> {
  const record = watcher as Record<string, unknown>;
  return { ...record, startedAt: displayTimestamp(typeof record.startedAt === 'string' ? record.startedAt : null, timezone), endedAt: displayTimestamp(typeof record.endedAt === 'string' ? record.endedAt : null, timezone), heartbeatAt: displayTimestamp(typeof record.heartbeatAt === 'string' ? record.heartbeatAt : null, timezone), timezone };
}
function reportNoScope(action: string, known: WatcherManifest[], all = false): void {
  const rendered = known.map((manifest) => ({ projectKey: manifest.projectKey, canonicalCwd: manifest.canonicalCwd, status: manifest.status, pid: manifest.pid }));
  // `--all` means "every live watcher"; when none is live the request is satisfied
  // by doing nothing, so saying "missing" with exit 4 would be a lie about the user's
  // own intent. Only a *directory-derived* miss is ambiguous and worth failing on.
  if (all) { console.log(JSON.stringify({ ok: true, action, scope: 'all', watchers: [], note: 'no live watcher on this machine', known: rendered }, null, 2)); return; }
  const hint = known.length === 0 ? 'no watcher is recorded on this machine' : 'this directory has no watcher record; pass --project-dir <dir> or --all';
  console.log(JSON.stringify({ ok: false, status: 'missing', action, hint, known: rendered }, null, 2));
  // 0.1.7 (NIN-439): a scope miss is not success. Exit 4 = NOT_FOUND, matching
  // the CLI's existing error mapping, so a script can tell a real stop from a no-op.
  if (known.length > 0) process.exitCode = 4;
}

main().catch((error) => { console.error(`adpc: ${safeError(error)}`); process.exitCode = typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1; });
