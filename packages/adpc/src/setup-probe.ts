import { spawn } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { access, constants, readFile } from 'node:fs/promises';
import type { HarnessName, HarnessProbe } from './setup-types.js';

const harnesses: HarnessName[] = ['opencode', 'copilot', 'cursor'];
const binaries: Record<HarnessName, string[]> = { opencode: ['opencode'], copilot: ['copilot', 'github-copilot-cli'], cursor: ['cursor'] };

export async function probeHarness(name: HarnessName, env: NodeJS.ProcessEnv = process.env): Promise<HarnessProbe> {
  let executable: string | null = null;
  for (const binary of binaries[name]) {
    executable = await findExecutable(binary, env);
    if (executable) break;
  }
  if (!executable) return { name, executable: null, version: null, detected: false, staticIntegration: false, sessionLifecycle: false, reason: `${name} CLI not found on PATH` };
  let version: string | null = null;
  try { version = (await runVersion(executable)).trim().split(/\r?\n/)[0] ?? null; } catch { /* static integration may remain supportable */ }
  return {
    name,
    executable,
    version,
    detected: true,
    staticIntegration: true,
    sessionLifecycle: name === 'opencode',
    reason: name === 'opencode' ? 'OpenCode explicit session lifecycle is supported; setup installs agent, skills, and commands' : `${name} static assets are supported; coordinator session lifecycle remains unsupported until a versioned API is evidenced`
  };
}

export async function probeHarnesses(env: NodeJS.ProcessEnv = process.env): Promise<HarnessProbe[]> {
  return await Promise.all(harnesses.map((name) => probeHarness(name, env)));
}

async function findExecutable(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  for (const directory of (env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* continue */ }
  }
  return null;
}

async function runVersion(executable: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, ['--version'], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new Error(`version probe failed (${code})`)));
  });
}
