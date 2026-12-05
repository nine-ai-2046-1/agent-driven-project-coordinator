/**
 * Recurrent execution wrapper.
 *
 * A single throwing poll used to end the whole watcher process (`cli.ts` had no guard and
 * `watcher-child` only records `failed`, it never restarts). One transient Linear `Fetch failed`
 * was therefore enough to stop every future dispatch while the heartbeat still looked healthy.
 * The loop now contains per-tick failures and keeps scheduling.
 */

export interface LoopTick { (): Promise<void> }

export interface LoopOptions {
  everyMs: number
  worker: LoopTick
  /** Injectable for tests: never sleeps in production longer than the interval. */
  wait?: (ms: number) => Promise<void>
  /** Test hook: stop after this many ticks. Production leaves it undefined and runs forever. */
  maxTicks?: number
  log?: (message: string) => void
}

const defaultWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function runIntervalLoop(options: LoopOptions): Promise<void> {
  const wait = options.wait ?? defaultWait;
  const log = options.log ?? ((message: string): void => { console.error(message); });
  let consecutiveFailures = 0;
  let ticks = 0;
  for (;;) {
    if (options.maxTicks !== undefined && ticks >= options.maxTicks) return;
    ticks++;
    try {
      await options.worker();
      if (consecutiveFailures > 0) log(`linear-watcher: POLL_RECOVERED after ${consecutiveFailures} consecutive failure(s)`);
      consecutiveFailures = 0;
    } catch (error) {
      consecutiveFailures++;
      const message = error instanceof Error ? error.message : 'unknown poll error';
      log(`linear-watcher: POLL_ERROR count=${consecutiveFailures} ${message.replace(/\s+/g, ' ').slice(0, 300)} — continuing`);
    }
    if (options.maxTicks !== undefined && ticks >= options.maxTicks) return;
    await wait(options.everyMs);
  }
}
