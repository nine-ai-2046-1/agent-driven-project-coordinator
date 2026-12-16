import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readlink } from 'node:fs/promises';
import type { ProcessIdentity } from './watcher-types.js';

export async function processIdentity(pid: number): Promise<ProcessIdentity> {
  if (process.platform === 'linux') return await linuxIdentity(pid);
  return await psIdentity(pid);
}

// Linux: derive the identity from kernel counters, never from a wall-clock
// rendering. `ps -o lstart` is formatted in the ambient timezone and shifts when
// the system clock is stepped (typical on a fresh VM right after boot), which
// used to turn a live watcher into an unverifiable "foreign" process that
// `adpc watcher stop` refused to signal.
async function linuxIdentity(pid: number): Promise<ProcessIdentity> {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => { throw new Error(`process ${pid} is not running`); });
  const close = stat.lastIndexOf(')');
  if (close === -1) throw new Error(`cannot parse process identity for ${pid}`);
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const starttime = fields[19];
  if (!starttime || !/^\d+$/.test(starttime)) throw new Error(`cannot parse process start time for ${pid}`);
  const cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
  const command = cmdline.split('\0').filter(Boolean).join(' ').trim();
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => '')).trim();
  const startToken = createHash('sha256').update(`linux\n${bootId}\n${pid}\n${starttime}`).digest('hex');
  return { pid, command, startToken };
}

// `ps -o lstart=` renders a wall-clock string in the ambient locale: the same process reads
// "Thu Dec 17 00:02:44 2026" under LC_ALL=C and "四 12月/17 00:02:44 2026" under LC_ALL=zh_CN.UTF-8.
// Hashing that made the start token depend on which shell ran start and which ran stop — a live watcher
// started from a Chinese-locale shell could not be stopped from an English-locale one, and `adpc watcher
// stop` answered "ownership cannot be verified; refusing to signal". Read under a fixed C locale, and keep
// the ambient rendering as an accepted alternative so records written before this change stay stoppable.
const C_LOCALE = { ...process.env, LC_ALL: 'C', LANG: 'C', LC_TIME: 'C' };

async function psIdentity(pid: number): Promise<ProcessIdentity> {
  const stable = await readPs(pid, C_LOCALE);
  const ambient = await readPs(pid, process.env).catch(() => null);
  const alt = ambient !== null && ambient.token !== stable.token ? [ambient.token] : [];
  return { pid, command: stable.command, startToken: stable.token, ...(alt.length === 0 ? {} : { altStartTokens: alt }) };
}

async function readPs(pid: number, env: NodeJS.ProcessEnv): Promise<{ token: string; command: string }> {
  const result = await run('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'command='], env);
  if (result.code !== 0 || !result.stdout.trim()) throw new Error(`process ${pid} is not running`);
  const raw = result.stdout.trim();
  const match = /^(.{24})\s+(.*)$/s.exec(raw);
  if (!match) throw new Error(`cannot parse process identity for ${pid}`);
  return { token: createHash('sha256').update(`${pid}\n${match[1]!.trim()}`).digest('hex'), command: match[2]!.trim() };
}

/** One comparison for every caller: a record matches if it holds the stable token or an accepted legacy one. */
export function startTokenMatches(identity: ProcessIdentity, expected: string): boolean {
  return identity.startToken === expected || (identity.altStartTokens ?? []).includes(expected);
}
export async function identityMatches(pid: number, expected: string): Promise<ProcessIdentity | null> {
  try { const actual = await processIdentity(pid); return startTokenMatches(actual, expected) ? actual : null; }
  catch { return null; }
}
export async function currentCwd(pid: number): Promise<string> {
  if (process.platform === 'linux') return await readlink(`/proc/${pid}/cwd`);
  const result = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
  if (result.code !== 0) throw new Error(`cannot determine working directory for process ${pid}`);
  const line = result.stdout.split('\n').find((value) => value.startsWith('n'));
  if (!line) throw new Error(`process ${pid} has no discoverable working directory`);
  return line.slice(1);
}
export async function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env });
    const out: Buffer[] = []; const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
}

// --- orphan detection (0.1.6) -------------------------------------------
// A watcher engine is the only process that carries this marker *and* the
// project's own --state-path. Matching on both is what makes the sweep safe:
// the agent monitor runs a different state path, and a shell that merely
// mentions the marker in its argv has no --state-path.
const ENGINE_MARKER = /linear-watcher[\\/]dist[\\/]cli\.js/;
const SHELL_WRAPPER = /^(?:\S*[\\/])?(?:ba|z|k|da)?sh$/;

export function isEngineCommand(command: string): boolean {
  if (!ENGINE_MARKER.test(command)) return false;
  if (!command.includes('--state-path')) return false;
  const first = command.trim().split(/\s+/)[0] ?? '';
  return !SHELL_WRAPPER.test(first);
}
export function engineStatePath(command: string): string | null {
  const match = /--state-path\s+(\S+)/.exec(command);
  return match?.[1] ?? null;
}
export async function listEngineProcesses(): Promise<{ pid: number; ppid: number; command: string }[]> {
  if (process.platform === 'linux') return await linuxEngineProcesses();
  const result = await run('ps', ['-axo', 'pid=,ppid=,command=']);
  if (result.code !== 0) return [];
  return result.stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) return [];
    const command = match[3]!.trim();
    return isEngineCommand(command) ? [{ pid: Number(match[1]), ppid: Number(match[2]), command }] : [];
  });
}
async function linuxEngineProcesses(): Promise<{ pid: number; ppid: number; command: string }[]> {
  const { readdir } = await import('node:fs/promises');
  const entries = await readdir('/proc').catch(() => [] as string[]);
  const output: { pid: number; ppid: number; command: string }[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const raw = await readFile(`/proc/${entry}/cmdline`, 'utf8').catch(() => null);
    if (!raw) continue;
    const command = raw.split('\0').filter(Boolean).join(' ').trim();
    if (!isEngineCommand(command)) continue;
    const stat = await readFile(`/proc/${entry}/stat`, 'utf8').catch(() => '');
    const close = stat.lastIndexOf(')');
    const ppid = close === -1 ? 0 : Number(stat.slice(close + 2).trim().split(/\s+/)[1] ?? 0);
    output.push({ pid, ppid, command });
  }
  return output;
}
