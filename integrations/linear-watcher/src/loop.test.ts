import assert from 'node:assert/strict';
import test from 'node:test';
import { runIntervalLoop } from './loop.js';

test('a throwing tick does not end the loop (NIN-389 regression: watcher died on one transient error)', async () => {
  const logs: string[] = [];
  let calls = 0;
  await runIntervalLoop({
    everyMs: 1, maxTicks: 3, wait: async () => {}, log: (m) => { logs.push(m); },
    worker: async () => { calls++; if (calls === 1) throw new Error('Fetch failed'); }
  });
  assert.equal(calls, 3, 'the loop kept ticking after the failure');
  assert.match(logs.join('\n'), /POLL_ERROR count=1 Fetch failed/);
});

test('recovery is logged once and failure counters reset', async () => {
  const logs: string[] = [];
  let calls = 0;
  await runIntervalLoop({
    everyMs: 1, maxTicks: 4, wait: async () => {}, log: (m) => { logs.push(m); },
    worker: async () => { calls++; if (calls <= 2) throw new Error('connect ETIMEDOUT'); }
  });
  assert.equal(calls, 4);
  assert.match(logs.join('\n'), /POLL_ERROR count=2/);
  assert.match(logs.join('\n'), /POLL_RECOVERED after 2 consecutive failure/);
});

test('one-shot mode with no interval is unaffected and waits the configured delay', async () => {
  const waits: number[] = [];
  await runIntervalLoop({ everyMs: 5000, maxTicks: 2, wait: async (ms) => { waits.push(ms); }, log: () => {}, worker: async () => {} });
  assert.deepEqual(waits, [5000]);
});
