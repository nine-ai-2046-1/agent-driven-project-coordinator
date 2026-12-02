export interface CliOptions {
  command: 'help' | 'version' | 'doctor' | 'upgrade' | 'rollback' | 'uninstall' | 'setup';
  json: boolean;
  check: boolean;
  force: boolean;
  sourceType: 'release' | 'source';
  payload?: string;
  target?: 'opencode' | 'copilot' | 'cursor';
}

export function parseArgs(args: string[]): CliOptions {
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) return { command: 'help', json: false, check: false, force: false, sourceType: 'release' };
  const command = args[0];
  if (!['version', 'doctor', 'upgrade', 'rollback', 'uninstall', 'setup'].includes(command ?? '')) throw new Error(`unknown command: ${command}`);
  const result: CliOptions = { command: command as CliOptions['command'], json: false, check: false, force: false, sourceType: 'release' };
  for (let index = 1; index < args.length; index++) {
    const item = args[index];
    if (item === '--json') result.json = true;
    else if (item === '--check') result.check = true;
    else if (item === '--force') result.force = true;
    else if (item === '--target') { const value = args[++index]; if (value !== 'opencode' && value !== 'copilot' && value !== 'cursor') throw new Error('--target must be opencode, copilot, or cursor'); result.target = value; }
    else if (item === '--payload') { const value = args[++index]; if (!value) throw new Error('--payload requires a directory'); result.payload = value; }
    else if (item === '--source') { const value = args[++index]; if (value !== 'release' && value !== 'source') throw new Error('--source must be release or source'); result.sourceType = value; }
    else throw new Error(`unknown option: ${item}`);
  }
  if (result.command === 'upgrade' && !result.payload) throw new Error('upgrade requires --payload <dir>');
  if (result.command !== 'upgrade' && (result.payload || result.sourceType !== 'release')) throw new Error('upgrade-only option supplied');
  if (result.command !== 'setup' && (result.target || result.check)) throw new Error('--target/--check are setup-only');
  if (result.force && result.command !== 'upgrade' && result.command !== 'setup') throw new Error('--force is supported only by setup or upgrade');
  if (result.json && result.command !== 'doctor' && result.command !== 'setup') throw new Error('--json is supported only by doctor or setup');
  return result;
}
