import { readJsonFile } from './process.js';
import { parseDuration } from './validate.js';

/**
 * How long one dispatch may take — the single knob an operator actually wants to touch.
 *
 * Three layers, highest wins:
 *
 *  1. **per card** — a Linear label `timeout:90m` on the issue. The card that needs three hours says so
 *     itself, and the cards behind it keep the normal budget.
 *  2. **runtime file** — `<workspaceDir>/.project-coordinator/watcher-runtime.json`, re-read **every tick**.
 *     The default used to be an argv value fixed at start, which meant "raise the timeout" required stopping
 *     the watcher; with a file it is an edit that applies to the next dispatch.
 *  3. **the option / default** — `--dispatch-timeout`, `ADPC_DISPATCH_TIMEOUT`, then 60 minutes.
 *
 * Bounds are enforced here rather than at the call site so a bad label or a hand-edited file cannot produce a
 * zero (dispatch killed instantly) or an absurd value (a wedged run holds the only workspace lock all day).
 */
export const MIN_DISPATCH_TIMEOUT_MS = 30_000;
export const MAX_DISPATCH_TIMEOUT_MS = 8 * 60 * 60_000;

/** `timeout:90m` — the label an operator puts on a card that legitimately runs long. */
const CARD_TIMEOUT_LABEL = /^timeout:\s*(.+)$/i;

export interface TimeoutResolution {
  ms: number;
  /** Which layer decided: `label`, `runtime`, `option` or `default`. Logged once per override. */
  source: 'label' | 'runtime' | 'option' | 'default';
  /** Set when a layer was present but rejected, so a typo is not silent. */
  ignored?: string;
}

function clamp(value: number, source: string): { ms: number } | { ignored: string } {
  if (!Number.isFinite(value) || value < MIN_DISPATCH_TIMEOUT_MS || value > MAX_DISPATCH_TIMEOUT_MS) {
    return { ignored: `${source} is outside ${String(MIN_DISPATCH_TIMEOUT_MS)}..${String(MAX_DISPATCH_TIMEOUT_MS)}ms` };
  }
  return { ms: value };
}

/**
 * Read `timeout:<duration>` from the card's labels.
 *
 * Every `timeout:` label is looked at, not just the first one. First-match-wins was wrong twice over: a
 * broken label (`timeout:90 minutes`, `timeout:` with the value in the description) silently shadowed a
 * perfectly good one behind it, and two labels on the same card made the budget depend on label order.
 *
 * So: parse them all, drop the ones that do not parse (each one is reported in `ignored`), and when more than
 * one survives take the **largest**. A card that says two different things is ambiguous, and the safe
 * direction for an ambiguity about "how long may this run" is the one that does not kill a legitimate long
 * run halfway — the lower bound (`MIN_DISPATCH_TIMEOUT_MS`) already stops a typo from making a dispatch
 * instant.
 */
export function timeoutFromLabels(labels: readonly string[] | undefined): { ms: number; ignored?: string } | { ignored: string } | null {
  const candidates: { ms: number; label: string }[] = [];
  const problems: string[] = [];
  for (const label of labels ?? []) {
    const match = CARD_TIMEOUT_LABEL.exec(label.trim());
    if (!match) continue;
    const raw = (match[1] ?? '').trim();
    let parsed: number;
    try { parsed = parseDuration(raw); } catch (error) { problems.push(`label "${label}" — ${(error as Error).message}`); continue; }
    const bounded = clamp(parsed, `label "${label}"`);
    if ('ignored' in bounded) { problems.push(bounded.ignored); continue; }
    candidates.push({ ms: bounded.ms, label });
  }
  if (candidates.length === 0) return problems.length > 0 ? { ignored: problems.join('; ') } : null;
  const chosen = candidates.reduce((best, candidate) => (candidate.ms > best.ms ? candidate : best));
  if (candidates.length > 1) {
    problems.push(`conflicting timeout labels (${candidates.map((candidate) => candidate.label).join(', ')}); using ${chosen.label}, the largest budget, so a stray shorter label cannot cut a long run short`);
  }
  return { ms: chosen.ms, ...(problems.length > 0 ? { ignored: problems.join('; ') } : {}) };
}

export const RUNTIME_FILE = 'watcher-runtime.json';

/**
 * Per-tick runtime overrides. Deliberately tiny and forgiving: a missing file, invalid JSON or an unknown key
 * must never stop the poll (a watcher that dies because its config was being edited is worse than one that
 * uses yesterday's timeout), but anything it *did* understand is honoured.
 */
export interface RuntimeConfig {
  dispatchTimeoutMs?: number;
  /**
   * Linear user ids allowed to *start work* with a comment. Absent or empty means the old behaviour — any
   * non-viewer comment is an instruction — which is what every project without a worker identity needs.
   *
   * The reason it belongs in this file: the worker posts as its own Linear user, so without a list a worker
   * reply on a `feedback` card reads as a new instruction and wakes another worker. It lives here rather than
   * in argv so the list can be corrected while the watcher runs, exactly like the timeout.
   */
  dispatcherAuthors?: string[];
  problem?: string;
}

export async function readRuntimeConfig(workspaceDir: string): Promise<RuntimeConfig> {
  const path = `${workspaceDir}/.project-coordinator/${RUNTIME_FILE}`;
  let raw: unknown;
  try {
    raw = await readJsonFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    return { problem: `runtime file unreadable: ${(error as Error).message}` };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { problem: `runtime file is not a JSON object (${path})` };
  const record = raw as Record<string, unknown>;
  // Both keys are read in one pass: returning early on a missing `dispatchTimeoutMs` used to hide every other
  // key in the file, which is how a working `dispatcherAuthors` would have been silently ignored.
  const config: RuntimeConfig = {};
  const problems: string[] = [];
  const dispatchers = record['dispatcherAuthors'];
  if (dispatchers !== undefined) {
    if (Array.isArray(dispatchers) && dispatchers.every((entry) => typeof entry === 'string' && entry.trim().length > 0)) {
      config.dispatcherAuthors = dispatchers.map((entry) => (entry as string).trim());
    } else {
      problems.push('runtime dispatcherAuthors must be an array of Linear user ids');
    }
  }
  const value = record['dispatchTimeoutMs'];
  if (value !== undefined) {
    // Accept the number of milliseconds, or the same duration strings the flags take (`90m`), so an operator
    // can write the file the same way they would write argv.
    if (typeof value === 'number') {
      const bounded = clamp(value, 'runtime dispatchTimeoutMs');
      if ('ignored' in bounded) problems.push(bounded.ignored);
      else config.dispatchTimeoutMs = bounded.ms;
    } else if (typeof value === 'string') {
      try {
        const bounded = clamp(parseDuration(value), `runtime dispatchTimeoutMs "${value}"`);
        if ('ignored' in bounded) problems.push(bounded.ignored);
        else config.dispatchTimeoutMs = bounded.ms;
      } catch (error) {
        problems.push(`runtime dispatchTimeoutMs "${value}" — ${(error as Error).message}`);
      }
    } else {
      problems.push('runtime dispatchTimeoutMs must be a number of ms or a duration string');
    }
  }
  return problems.length > 0 ? { ...config, problem: problems.join('; ') } : config;
}

export interface TimeoutInputs {
  labels?: readonly string[];
  runtime?: RuntimeConfig;
  optionMs?: number;
  defaultMs: number;
}

export function resolveDispatchTimeoutMs(inputs: TimeoutInputs): TimeoutResolution {
  // `inputs.runtime.problem` is deliberately *not* folded in here. A broken runtime file is one global fact, and
  // the poll already announces it once per change (`state.runtimeConfigProblem`); copying it into every card's
  // `ignored` list turned one broken file into one log line per dispatched card, per tick — the same flood the
  // once-per-change rule exists to stop (PR #36 review, should-fix 2).
  const problems: string[] = [];
  const fromLabel = timeoutFromLabels(inputs.labels);
  if (fromLabel !== null) {
    if ('ms' in fromLabel) {
      const conflicts = fromLabel.ignored === undefined ? problems : [...problems, fromLabel.ignored];
      return { ms: fromLabel.ms, source: 'label', ...(conflicts.length > 0 ? { ignored: conflicts.join('; ') } : {}) };
    }
    problems.push(fromLabel.ignored);
  }
  if (inputs.runtime?.dispatchTimeoutMs !== undefined) {
    return { ms: inputs.runtime.dispatchTimeoutMs, source: 'runtime', ...(problems.length > 0 ? { ignored: problems.join('; ') } : {}) };
  }
  if (inputs.optionMs !== undefined) {
    const bounded = clamp(inputs.optionMs, `--dispatch-timeout ${String(inputs.optionMs)}`);
    if ('ms' in bounded) return { ms: bounded.ms, source: 'option', ...(problems.length > 0 ? { ignored: problems.join('; ') } : {}) };
    problems.push(bounded.ignored);
  }
  return { ms: inputs.defaultMs, source: 'default', ...(problems.length > 0 ? { ignored: problems.join('; ') } : {}) };
}
