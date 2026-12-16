import { runWithTimeout } from './process.js';
import type { Options, WatcherState } from './types.js';

/**
 * 2.14: the tested floor is a *measured* fact (probes 1–26 all ran on `doubao 2.39.1`), so it is a constant
 * with a comment, not a config knob. Below it nothing is dispatched; above it the version is announced once
 * per new version — per tick would be a log flood, and silence would hide the only warning an operator gets
 * that the CLI moved under a design that depends on its error codes.
 */
export const DOUBAO_VERSION_FLOOR = '2.39.1';

export interface VersionCheck {
  version: string | null;
  /** `true` when the CLI is older than the floor (or unreadable, which is treated the same way). */
  below: boolean;
}

/** Numeric compare with the semver rule that matters here: a prerelease sorts *below* its release. */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string): { numbers: number[]; prerelease: string | null } => {
    const [core, ...rest] = value.trim().replace(/^v/, '').split('-');
    const numbers = (core ?? '').split('.').map((part) => Number.parseInt(part.replace(/[^0-9].*$/, ''), 10));
    return { numbers: numbers.map((part) => (Number.isFinite(part) ? part : 0)), prerelease: rest.length > 0 ? rest.join('-') : null };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.numbers.length, b.numbers.length); index++) {
    const diff = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease === b.prerelease ? 0 : a.prerelease > b.prerelease ? 1 : -1;
}

/**
 * A version line, not "any digits in the output": an unanchored match lets a warning that quotes a URL with
 * `9.9.9` in it satisfy the floor. The whole line has to be a version (optionally after one program name).
 */
const VERSION_LINE = /^\s*(?:[A-Za-z][\w.-]*\s+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/m;

export function parseCliVersion(output: string): string | null {
  return VERSION_LINE.exec(output)?.[1] ?? null;
}

/** `<binary> --version` → `doubao 2.39.1` → `2.39.1`. Unreadable output is `null`, never a guess. */
export async function readCliVersion(binary: string, cwd: string, timeoutMs = 8_000): Promise<string | null> {
  try {
    const result = await runWithTimeout(binary, ['--version'], cwd, timeoutMs);
    if (result.timedOut || result.code !== 0) return null;
    return parseCliVersion(result.stdout) ?? parseCliVersion(result.stderr);
  } catch {
    return null;
  }
}

/**
 * Reads the version at most once per new value, and records that the notice was given. The state file is the
 * only durable place this can live: a per-process marker would repeat the notice on every restart.
 */
export async function checkVersionOnce(state: WatcherState, options: Options): Promise<VersionCheck> {
  const version = await readCliVersion(options.binary ?? 'doubao', options.projectDir);
  if (version === null) {
    // No readable version is not "fine": the floor comparison is what keeps an untested CLI out of a card.
    console.error('linear-watcher: DOUBAO_VERSION_UNKNOWN — `doubao --version` gave no parseable version; treating it as below the tested floor');
    state.cliVersion = null;
    return { version: null, below: true };
  }
  const below = compareVersions(version, DOUBAO_VERSION_FLOOR) < 0;
  const alreadyWarned = state.versionWarnings?.[version] === true;
  if (!alreadyWarned && version !== state.cliVersion) {
    if (below) console.error(`linear-watcher: DOUBAO_VERSION_BELOW_FLOOR ${version} < ${DOUBAO_VERSION_FLOOR} — no dispatch until the CLI is upgraded; this notice is printed once per version`);
    else console.error(`linear-watcher: DOUBAO_VERSION_ABOVE_TESTED ${version} > ${DOUBAO_VERSION_FLOOR} — the design's error-code table was measured on ${DOUBAO_VERSION_FLOOR}; this notice is printed once per version`);
    state.versionWarnings = { ...(state.versionWarnings ?? {}), [version]: true };
  }
  state.cliVersion = version;
  return { version, below };
}
