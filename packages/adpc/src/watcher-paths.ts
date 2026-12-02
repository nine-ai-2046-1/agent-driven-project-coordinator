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
  const projectKey = projectHash(canonicalCwd);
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
