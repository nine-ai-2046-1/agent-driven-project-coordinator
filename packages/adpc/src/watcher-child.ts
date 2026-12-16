#!/usr/bin/env node
import { spawn, type ChildProcess } from 'node:child_process';
import { atomicJson, readJson } from './fs.js';
import type { WatcherManifest, WatcherOwner } from './watcher-types.js';
import { parseManifest, parseOwner } from './watcher-validate.js';

interface ChildOptions { ownerPath: string; manifestPath: string; enginePath: string; cwd: string; statePath: string; lockPath: string; monitorConfig: string; interval: string; projectId: string; harness?: 'opencode' | 'doubao' }

async function main(): Promise<void> {
  const options = parse(process.argv.slice(2));
  const [owner, initial] = await waitForMetadata(options);
  let stopping = false;
  let child: ChildProcess | null = null;
  const stop = () => { stopping = true; child?.kill('SIGTERM'); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  await writeState(owner, { ...initial, status: 'running', heartbeatAt: now(), lastError: null }, options);
  const timer = setInterval(() => { void writeState(owner, { ...initial, status: stopping ? 'stopping' : 'running', heartbeatAt: now(), lastError: null }, options).catch((error) => console.error(`adpc watcher heartbeat: ${redact(error)}`)); }, Math.min(owner.intervalMs, 60_000));
  try {
    const code = await runEngine(options, (processChild) => { child = processChild; });
    if (stopping && (code === 0 || code === 143 || code === 130)) await writeState(owner, { ...initial, status: 'stopped', heartbeatAt: now(), endedAt: now(), lastError: null }, options);
    else {
      await writeState(owner, { ...initial, status: 'failed', heartbeatAt: now(), endedAt: now(), lastError: `watcher engine exited (${code})` }, options);
      process.exitCode = code || 1;
    }
  } catch (error) {
    await writeState(owner, { ...initial, status: 'failed', heartbeatAt: now(), endedAt: now(), lastError: redact(error) }, options);
    throw error;
  } finally { clearInterval(timer); }
}

function runEngine(options: ChildOptions, onSpawn: (child: ChildProcess) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [options.enginePath, '--every', options.interval, '--project-dir', options.cwd, '--workspace-dir', options.cwd, '--state-path', options.statePath, '--lock-path', options.lockPath, '--monitor-config', options.monitorConfig, '--project-id', options.projectId, ...(options.harness ? ['--harness', options.harness] : [])], { cwd: options.cwd, shell: false, stdio: 'inherit' });
    onSpawn(child);
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGTERM' ? 143 : signal === 'SIGINT' ? 130 : 1)));
  });
}
async function writeState(owner: WatcherOwner, value: WatcherManifest, options: ChildOptions): Promise<void> { await atomicJson(options.ownerPath, owner); await atomicJson(options.manifestPath, value); }
async function waitForMetadata(options: ChildOptions): Promise<[WatcherOwner, WatcherManifest]> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try { return [parseOwner(await readJson(options.ownerPath)), parseManifest(await readJson(options.manifestPath))]; }
    catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
  }
  throw new Error('watcher child metadata was not published before timeout');
}
/** The engine only has two dispatchers; a third name would be a typo, not a harness. */
function harness(value: string | undefined): { harness?: 'opencode' | 'doubao' } {
  if (value === undefined) return {};
  if (value !== 'opencode' && value !== 'doubao') throw new Error(`unknown --harness ${value}`);
  return { harness: value };
}
function now(): string { return new Date().toISOString(); }
function redact(error: unknown): string { const text = error instanceof Error ? error.message : 'unknown watcher error'; return text.replace(/(token|secret|password|authorization)=[^\s]+/gi, '$1=<redacted>'); }
function parse(args: string[]): ChildOptions {
  const map = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) { const key = args[index]; const value = args[index + 1]; if (!key?.startsWith('--') || !value) throw new Error('invalid watcher child arguments'); map.set(key.slice(2), value); }
  const required = (key: string) => { const value = map.get(key); if (!value) throw new Error(`missing --${key}`); return value; };
  return { ownerPath: required('owner'), manifestPath: required('manifest'), enginePath: required('engine'), cwd: required('cwd'), statePath: required('state'), lockPath: required('lock'), monitorConfig: required('monitor-config'), interval: required('interval'), projectId: required('project-id'), ...(harness(map.get('harness'))) };
}
main().catch((error) => { console.error(`adpc watcher child: ${redact(error)}`); process.exitCode = 1; });
