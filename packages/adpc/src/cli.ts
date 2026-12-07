#!/usr/bin/env node
import { realpath } from 'node:fs/promises';
import { getPaths } from './paths.js';
import { doctor, install, rollback, safeError, uninstall } from './installer.js';
import { parseArgs } from './options.js';
import { setup } from './setup.js';
import { listWatchers, restartWatcher, startWatcher, stopWatcher, watcherStatus, displayTimestamp } from './watcher-lifecycle.js';
import { parseInterval } from './watcher-validate.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startCoordinator, stopCoordinator } from './coordinator-adapter.js';
import { resolveMonitorProject } from './monitor-linear.js';
import { monitorConfigPath, saveAgentMonitor } from './monitor-config.js';
import { runProgress } from './progress.js';
import { initProject } from './init.js';

const usage = `Usage: adpc <command> [options]\n\nCommands:\n  version [--json]\n  setup [--check] [--json] [--target opencode|copilot|cursor] [--force] [--agent-monitor 24|P-NIN-24]\n  init [--harness opencode] [--session ses_...] [--json]\n  watcher start [--every 5m] [--project-id P-NIN-22] [--force]\n  watcher stop [--grace 5000] [--force]\n  watcher restart [--every 5m] [--force]\n  watcher status [--json]\n  watchers list [--json] [--timezone UTC|UTC+8]\n  pc-start-coordinator <opencode|copilot|cursor>\n  pc-stop-coordinator <opencode|copilot|cursor>\n  progress --issue NIN-x --phase <phase> --summary <s> --reason <r> --files <a,b> --evidence-file <f> --risk <rk> --next <n> [--dry-run] [--json]\n  doctor [--json]\n  upgrade --payload <dir> [--source release|source] [--force]\n  rollback\n  uninstall\n  --help\n`;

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
      const result = await startWatcher({ paths, intervalMs: parseInterval(options.interval), projectId: options.projectId, version, force: options.force, graceMs: options.graceMs });
      console.log(JSON.stringify({ ok: true, changed: result.changed, watcher: renderWatcher(result.manifest, options.timezone) }, null, options.json ? 0 : 2));
      break;
    }
    case 'watcher-stop': console.log(JSON.stringify({ ok: true, watcher: renderWatcher(await stopWatcher({ paths, force: options.force, graceMs: options.graceMs }), options.timezone) }, null, options.json ? 0 : 2)); break;
    case 'watcher-restart': {
      const version = await adpcVersion(paths.current);
      console.log(JSON.stringify({ ok: true, watcher: renderWatcher((await restartWatcher({ paths, intervalMs: parseInterval(options.interval), projectId: options.projectId, version, force: options.force, graceMs: options.graceMs })).manifest, options.timezone) }, null, options.json ? 0 : 2));
      break;
    }
    case 'watcher-status': console.log(JSON.stringify(await watcherStatus(paths), null, options.json ? 0 : 2)); break;
    case 'watchers-list': {
      const watchers = (await listWatchers(paths)).map((watcher) => renderWatcher(watcher, options.timezone));
      console.log(JSON.stringify({ ok: true, watchers }, null, options.json ? 0 : 2));
      break;
    }
    case 'pc-start': {
      const version = await adpcVersion(paths.current);
      const report = await startCoordinator({ paths, harness: options.harness!, intervalMs: parseInterval(options.interval), projectId: options.projectId, version, ...(options.force ? { force: true } : {}) });
      console.log(JSON.stringify(report, null, options.json ? 0 : 2));
      break;
    }
    case 'pc-stop': {
      const version = await adpcVersion(paths.current);
      const report = await stopCoordinator({ paths, harness: options.harness!, intervalMs: parseInterval(options.interval), projectId: options.projectId, version, force: options.force, graceMs: options.graceMs });
      console.log(JSON.stringify(report, null, options.json ? 0 : 2));
      break;
    }
    case 'upgrade': {
      const payload = await realpath(options.payload ?? '');
      const result = await install({ paths, payload, sourceType: options.sourceType, force: options.force });
      console.log(JSON.stringify({ ok: true, ...result }));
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
main().catch((error) => { console.error(`adpc: ${safeError(error)}`); process.exitCode = typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1; });
