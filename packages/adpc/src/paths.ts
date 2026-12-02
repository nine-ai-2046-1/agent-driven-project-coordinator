import { lstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

export interface AdpcPaths {
  home: string;
  bin: string;
  data: string;
  state: string;
  versions: string;
  current: string;
  install: string;
  lock: string;
  staging: string;
}

function absoluteEnv(value: string | undefined, fallback: string, name: string): string {
  if (value === undefined || value === '') return resolve(fallback);
  if (!isAbsolute(value)) throw new Error(`${name} must be an absolute path`);
  return resolve(value);
}

export function getPaths(env: NodeJS.ProcessEnv = process.env, home = homedir()): AdpcPaths {
  const homePath = resolve(home);
  const data = join(absoluteEnv(env.XDG_DATA_HOME, join(homePath, '.local', 'share'), 'XDG_DATA_HOME'), 'adpc');
  const state = join(absoluteEnv(env.XDG_STATE_HOME, join(homePath, '.local', 'state'), 'XDG_STATE_HOME'), 'adpc');
  return {
    home: homePath,
    bin: join(homePath, '.local', 'bin', 'adpc'),
    data,
    state,
    versions: join(data, 'versions'),
    current: join(data, 'current.json'),
    install: join(state, 'install.json'),
    lock: join(state, 'install.lock'),
    staging: join(state, 'staging')
  };
}

export function isWithin(parent: string, child: string): boolean {
  const p = resolve(parent);
  const c = resolve(child);
  return c === p || c.startsWith(`${p}${sep}`);
}

export function assertSafeParent(path: string, allowedRoots: string[], allowFinalSymlink = false): void {
  const absolute = resolve(path);
  const boundary = allowedRoots.filter((root) => isWithin(root, absolute)).sort((a, b) => resolve(b).length - resolve(a).length)[0];
  if (!boundary) throw new Error(`refusing path outside allowed roots: ${absolute}`);
  const stop = resolve(boundary);
  let current = absolute;
  while (true) {
    try {
      if (lstatSync(current).isSymbolicLink() && (!allowFinalSymlink || current !== absolute)) throw new Error(`refusing symlinked installation path: ${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (current === stop) break;
    const parent = resolve(current, '..');
    if (parent === current) throw new Error(`unable to verify installation path boundary: ${absolute}`);
    current = parent;
  }
}

export function assertOwned(path: string, uid = process.getuid?.()): void {
  try {
    const owner = statSync(path).uid;
    if (uid !== undefined && owner !== uid) throw new Error(`refusing path not owned by current user: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
