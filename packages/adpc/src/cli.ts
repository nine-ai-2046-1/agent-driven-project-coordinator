#!/usr/bin/env node
import { realpath } from 'node:fs/promises';
import { getPaths } from './paths.js';
import { doctor, install, rollback, safeError, uninstall } from './installer.js';
import { parseArgs } from './options.js';
import { setup } from './setup.js';

const usage = `Usage: adpc <command> [options]\n\nCommands:\n  version\n  setup [--check] [--json] [--target opencode|copilot|cursor] [--force]\n  doctor [--json]\n  upgrade --payload <dir> [--source release|source] [--force]\n  rollback\n  uninstall\n  --help\n`;

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === 'help') { console.log(usage); return; }
  const paths = getPaths();
  switch (options.command) {
    case 'version': {
      const result = await doctor(paths);
      if (!result.ok) throw new Error(String(result.error));
      console.log(result.version);
      break;
    }
    case 'doctor': console.log(JSON.stringify(await doctor(paths), null, options.json ? 0 : 2)); break;
    case 'setup': {
      const report = await setup({ paths, check: options.check, force: options.force, ...(options.target ? { target: options.target } : {}) });
      console.log(JSON.stringify(report, null, options.json ? 0 : 2));
      if (!report.ok) process.exitCode = 5;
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
  }
}

main().catch((error) => { console.error(`adpc: ${safeError(error)}`); process.exitCode = 1; });
