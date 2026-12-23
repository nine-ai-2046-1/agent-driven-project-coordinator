import assert from 'node:assert/strict';
import test from 'node:test';
import { PENDING_JOB_LIMIT, pendingJobs } from './pending-jobs.js';
import type { LinearComment } from './types.js';

function comment(id: string, body: string, createdAt: string, parentId: string | null = null): LinearComment {
  return { id, body, createdAt, ...(parentId === null ? {} : { parentId }), author: { id: 'u1', name: '飛比同學' } };
}

test('an empty thread has no pending jobs', () => {
  assert.deepEqual(pendingJobs([]), { jobs: [], hidden: 0 });
});

test('a job without a closing reply stays pending, and carries its "what to do" line', () => {
  const report = pendingJobs([
    comment('c1', '[JOB fb-0001]\n要做乜：讀呢篇文\n交乜：mp3 + 下載連結\n點算收貨：聽到聲', '2026-12-23T02:00:00Z')
  ]);
  assert.equal(report.jobs.length, 1);
  assert.equal(report.jobs[0]?.noteId, 'fb-0001');
  assert.equal(report.jobs[0]?.summary, '要做乜：讀呢篇文');
  assert.equal(report.hidden, 0);
});

test('[DELIVERY] under the job closes it', () => {
  const report = pendingJobs([
    comment('c1', '[JOB fb-0001]\n要做乜：A', '2026-12-23T02:00:00Z'),
    comment('c2', '[DELIVERY fb-0001]\n下載：https://example.test/a.mp3', '2026-12-23T02:05:00Z', 'c1')
  ]);
  assert.deepEqual(report.jobs, []);
});

test('[FAILED] under the job closes it too — a failed job is not retried by accident', () => {
  const report = pendingJobs([
    comment('c1', '[JOB fb-0002]\n要做乜：B', '2026-12-23T02:00:00Z'),
    comment('c2', '[FAILED fb-0002]\n原因：來源 404', '2026-12-23T02:05:00Z', 'c1')
  ]);
  assert.deepEqual(report.jobs, []);
});

test('a reply that closes a different note-id does not close this job', () => {
  const report = pendingJobs([
    comment('c1', '[JOB fb-0003]\n要做乜：C', '2026-12-23T02:00:00Z'),
    comment('c2', '[DELIVERY fb-9999]', '2026-12-23T02:05:00Z', 'c1')
  ]);
  assert.equal(report.jobs.length, 1);
  assert.equal(report.jobs[0]?.noteId, 'fb-0003');
});

test('queued jobs come back oldest first even when the listing is unsorted', () => {
  const report = pendingJobs([
    comment('c3', '[JOB fb-0013]\n要做乜：第三', '2026-12-23T02:30:00Z'),
    comment('c1', '[JOB fb-0011]\n要做乜：第一', '2026-12-23T02:10:00Z'),
    comment('c2', '[JOB fb-0012]\n要做乜：第二', '2026-12-23T02:20:00Z')
  ]);
  assert.deepEqual(report.jobs.map((job) => job.noteId), ['fb-0011', 'fb-0012', 'fb-0013']);
});

test('more than the limit: the rows are capped and the remainder is counted', () => {
  const many: LinearComment[] = [];
  for (let index = 1; index <= PENDING_JOB_LIMIT + 2; index++) {
    const created = new Date(Date.parse('2026-12-23T02:00:00Z') + index * 60_000).toISOString();
    many.push(comment(`c${String(index)}`, `[JOB fb-${String(1000 + index)}]\n要做乜：第 ${String(index)} 篇`, created));
  }
  const report = pendingJobs(many);
  assert.equal(report.jobs.length, PENDING_JOB_LIMIT);
  assert.equal(report.hidden, 2);
  assert.equal(report.jobs[0]?.noteId, 'fb-1001');
});

test('a marker that is not alone on the first line is not a job', () => {
  const report = pendingJobs([
    comment('c1', '[JOB fb-0004] 順手做埋', '2026-12-23T02:00:00Z'),
    comment('c2', '見 [JOB fb-0005]', '2026-12-23T02:01:00Z')
  ]);
  assert.deepEqual(report.jobs, []);
});

test('a resend of the same note-id is one job, and the newest comment is the thread to answer under', () => {
  const report = pendingJobs([
    comment('c1', '[JOB fb-0005]\n要做乜：原本', '2026-12-23T02:00:00Z'),
    comment('c2', '[JOB fb-0005]\n要做乜：重貼', '2026-12-23T02:40:00Z')
  ]);
  assert.equal(report.jobs.length, 1);
  assert.equal(report.jobs[0]?.commentId, 'c2');
  assert.equal(report.jobs[0]?.summary, '要做乜：重貼');
});
