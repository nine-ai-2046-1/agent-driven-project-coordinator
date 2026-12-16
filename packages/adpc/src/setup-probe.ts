import { spawn } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { access, constants } from 'node:fs/promises';
import type { HarnessName, HarnessProbe } from './setup-types.js';

const harnesses: HarnessName[] = ['opencode', 'copilot', 'cursor', 'doubao'];
const binaries: Record<HarnessName, string[]> = { opencode: ['opencode'], copilot: ['copilot', 'github-copilot-cli'], cursor: ['cursor'], doubao: ['doubao'] };

// The oldest Doubao CLI the probes in design.md Appendix A were run against (probe 1 reported
// `doubao 2.39.1`). The floor buys three specific facts and nothing more: `--resume` echoes the same
// `session_id`, `--list --all` returns `.result.sessions`, and a dead id fails with `712017001`
// (not found) or `712017004` (deleted) instead of silently opening a new conversation. Below it,
// session lifecycle is not claimed.
export const doubaoVersionFloor = '2.39.1';

export async function probeHarness(name: HarnessName, env: NodeJS.ProcessEnv = process.env): Promise<HarnessProbe> {
  let executable: string | null = null;
  for (const binary of binaries[name]) {
    executable = await findExecutable(binary, env);
    if (executable) break;
  }
  if (!executable) return { name, executable: null, version: null, detected: false, staticIntegration: false, sessionLifecycle: false, reason: `${name} CLI not found on PATH` };
  let version: string | null = null;
  try { version = (await runVersion(executable)).trim().split(/\r?\n/)[0] ?? null; } catch { /* static integration may remain supportable */ }
  const sessionLifecycle = name === 'doubao' ? meetsFloor(version, doubaoVersionFloor) : name === 'opencode';
  return {
    name,
    executable,
    version,
    detected: true,
    staticIntegration: true,
    sessionLifecycle,
    reason: reasonFor(name, version, sessionLifecycle)
  };
}

function reasonFor(name: HarnessName, version: string | null, sessionLifecycle: boolean): string {
  if (name === 'opencode') return 'OpenCode explicit session lifecycle is supported; setup installs agent, skills, and commands';
  if (name === 'doubao') {
    // `--version` prints "doubao 2.39.1"; the message already says Doubao, so only quote the number.
    const shown = version?.replace(/^\s*doubao\s+/i, '') ?? '';
    // The floor buys the session lifecycle, not coordinator support: the adapter still refuses Doubao in
    // this release, so the message says what was proven and what is installed, and nothing more.
    if (sessionLifecycle) return `Doubao ${shown} meets the ${doubaoVersionFloor} floor: --resume echoes the session id, --list --all exposes sessions, and a dead id returns 712017001/712017004, so the session lifecycle facts this release relies on hold; setup installs skills and the worker role, never commands, and the coordinator adapter still declines Doubao until P2`;
    if (version === null) return `Doubao CLI found but its version could not be read; session lifecycle stays unsupported until ${doubaoVersionFloor} or newer is proven`;
    return `Doubao ${shown} is below the tested floor ${doubaoVersionFloor}; session lifecycle is not claimed, static assets only`;
  }
  return `${name} static assets are supported; coordinator session lifecycle remains unsupported until a versioned API is evidenced`;
}

export async function probeHarnesses(env: NodeJS.ProcessEnv = process.env): Promise<HarnessProbe[]> {
  return await Promise.all(harnesses.map((name) => probeHarness(name, env)));
}

function meetsFloor(version: string | null, floor: string): boolean {
  if (!version) return false;
  const actual = parseVersion(version);
  const required = parseVersion(floor);
  if (!actual || !required) return false;
  for (let index = 0; index < 3; index++) {
    const left = actual[index] ?? 0;
    const right = required[index] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
}

function parseVersion(value: string): number[] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

async function findExecutable(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  for (const directory of (env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* continue */ }
  }
  return null;
}

// A setup probe is a courtesy read, not a dispatch: it gets its own short cap instead of the dispatch
// timeout, so a CLI that hangs unauthenticated (probe A9) makes setup report "version unreadable"
// rather than blocking for 15 minutes. It never takes a lock and never opens a session.
export const versionProbeTimeoutMs = 8_000;

async function runVersion(executable: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, ['--version'], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`version probe timed out after ${versionProbeTimeoutMs}ms`)); }, versionProbeTimeoutMs);
    timer.unref();
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => { clearTimeout(timer); code === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new Error(`version probe failed (${code})`)); });
  });
}
