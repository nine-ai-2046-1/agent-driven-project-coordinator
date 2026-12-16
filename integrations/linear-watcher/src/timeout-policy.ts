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

/** Read `timeout:<duration>` from the card's labels. The first match wins; a malformed one is reported. */
export function timeoutFromLabels(labels: readonly string[] | undefined): { ms: number } | { ignored: string } | null {
  for (const label of labels ?? []) {
    const match = CARD_TIMEOUT_LABEL.exec(label.trim());
    if (!match) continue;
    const raw = (match[1] ?? '').trim();
    let parsed: number;
    try { parsed = parseDuration(raw); } catch (error) { return { ignored: `label "${label}" — ${(error as Error).message}` }; }
    return clamp(parsed, `label "${label}"`);
  }
  return null;
}

export const RUNTIME_FILE = 'watcher-runtime.json';

/**
 * Per-tick runtime overrides. Deliberately tiny and forgiving: a missing file, invalid JSON or an unknown key
 * must never stop the poll (a watcher that dies because its config was being edited is worse than one that
 * uses yesterday's timeout), but anything it *did* understand is honoured.
 */
export interface RuntimeConfig {
  dispatchTimeoutMs?: number;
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
  const value = (raw as Record<string, unknown>)['dispatchTimeoutMs'];
  if (value === undefined) return {};
  // Accept the number of milliseconds, or the same duration strings the flags take (`90m`), so an operator
  // can write the file the same way they would write argv.
  if (typeof value === 'number') {
    const bounded = clamp(value, 'runtime dispatchTimeoutMs');
    if ('ignored' in bounded) return { problem: bounded.ignored };
    return { dispatchTimeoutMs: bounded.ms };
  }
  if (typeof value === 'string') {
    try {
      const bounded = clamp(parseDuration(value), `runtime dispatchTimeoutMs "${value}"`);
      if ('ignored' in bounded) return { problem: bounded.ignored };
      return { dispatchTimeoutMs: bounded.ms };
    } catch (error) {
      return { problem: `runtime dispatchTimeoutMs "${value}" — ${(error as Error).message}` };
    }
  }
  return { problem: 'runtime dispatchTimeoutMs must be a number of ms or a duration string' };
}

export interface TimeoutInputs {
  labels?: readonly string[];
  runtime?: RuntimeConfig;
  optionMs?: number;
  defaultMs: number;
}

export function resolveDispatchTimeoutMs(inputs: TimeoutInputs): TimeoutResolution {
  const problems: string[] = [];
  if (inputs.runtime?.problem) problems.push(inputs.runtime.problem);
  const fromLabel = timeoutFromLabels(inputs.labels);
  if (fromLabel !== null) {
    if ('ms' in fromLabel) return { ms: fromLabel.ms, source: 'label', ...(problems.length > 0 ? { ignored: problems.join('; ') } : {}) };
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
