import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { AdpcPaths } from './paths.js';
import { canonicalProject, projectHash } from './watcher-validate.js';

export interface WatcherPaths {
  canonicalCwd: string;
  projectKey: string;
  projectState: string;
  ownerPath: string;
  statePath: string;
  pollLockPath: string;
  lifecycleLockPath: string;
  manifestPath: string;
  logDir: string;
  logPath: string;
}

export function watcherPaths(paths: AdpcPaths, cwd = process.cwd()): WatcherPaths {
  const canonicalCwd = canonicalProject(cwd);
  return watcherPathsFor(paths, canonicalCwd, projectHash(canonicalCwd));
}

// A record can outlive its directory (a deleted or renamed project). Rebuilding
// paths from the manifest's own canonicalCwd + projectKey keeps stop/sweep
// working on that record instead of throwing ENOENT from realpath.
export function watcherPathsFor(paths: AdpcPaths, canonicalCwd: string, projectKey: string): WatcherPaths {
  const projectState = join(canonicalCwd, '.project-coordinator');
  const logDir = join(paths.state, 'logs', projectKey);
  return {
    canonicalCwd, projectKey, projectState,
    ownerPath: join(projectState, 'watcher-owner.json'),
    statePath: join(projectState, 'linear-watcher-state.json'),
    pollLockPath: join(projectState, 'linear-watcher.lock'),
    lifecycleLockPath: join(projectState, 'watcher-lifecycle.lock'),
    manifestPath: join(paths.state, 'watchers', `${projectKey}.json`),
    logDir, logPath: join(logDir, 'watcher.log')
  };
}
export function projectLabel(path: string): string { return createHash('sha256').update(path).digest('hex').slice(0, 12); }
