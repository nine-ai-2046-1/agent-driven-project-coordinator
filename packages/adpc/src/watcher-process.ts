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

async function psIdentity(pid: number): Promise<ProcessIdentity> {
  const result = await run('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'command=']);
  if (result.code !== 0 || !result.stdout.trim()) throw new Error(`process ${pid} is not running`);
  const raw = result.stdout.trim();
  const match = /^(.{24})\s+(.*)$/s.exec(raw);
  if (!match) throw new Error(`cannot parse process identity for ${pid}`);
  const command = match[2]!.trim();
  return { pid, command, startToken: createHash('sha256').update(`${pid}\n${match[1]!.trim()}`).digest('hex') };
}
export async function identityMatches(pid: number, expected: string): Promise<ProcessIdentity | null> {
  try { const actual = await processIdentity(pid); return actual.startToken === expected ? actual : null; }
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
export async function run(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = []; const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
}
