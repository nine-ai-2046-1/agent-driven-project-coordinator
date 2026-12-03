import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { PROGRESS_EVIDENCE_EXIT, runProgress } from './progress.js';

const goldenPath = resolve(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'progress-golden.md');

test('progress rejects missing fields or evidence without exit= with code 8', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-prog-fail-'));
  try {
    const noExitFile = join(dir, 'no-exit.log');
    await writeFile(noExitFile, '$ npm test\nall good\nstill running\n');
    await assert.rejects(
      runProgress({
        issue: 'NIN-365',
        phase: 'verify',
        summary: 'test',
        reason: 'check',
        files: 'a.ts',
        evidenceFile: noExitFile,
        risk: 'none',
        next: 'done',
        dryRun: true,
      }),
      (err: unknown) => (err as { code?: number }).code === PROGRESS_EVIDENCE_EXIT && /exit=<code>/.test((err as Error).message)
    );
    await assert.rejects(
      runProgress({ issue: 'NIN-365', phase: 'verify', dryRun: true }),
      (err: unknown) => (err as { code?: number }).code === PROGRESS_EVIDENCE_EXIT && /Required 5-part progress format/.test((err as Error).message)
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('progress generates 5-part markdown and matches golden fixture byte-for-byte', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-prog-ok-'));
  try {
    const evFile = join(dir, 'ev.log');
    await writeFile(evFile, '$ npm --prefix packages/adpc run check\nexit=0\n48/48 tests passed\n');
    const result = await runProgress({
      issue: 'NIN-365',
      phase: 'verify',
      summary: 'add adpc progress CLI with 5-part evidence gate',
      reason: 'Enforce NIN-365 five-part auditable progress comment and reject missing exit codes.',
      files: 'packages/adpc/src/progress.ts, packages/adpc/src/cli.ts',
      evidenceFile: evFile,
      risk: 'none',
      next: 'Open PR for independent review.',
      dryRun: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.posted, false);
    const golden = await readFile(goldenPath, 'utf8');
    assert.equal(result.body, golden);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
