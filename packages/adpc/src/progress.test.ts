import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { PROGRESS_EVIDENCE_EXIT, runProgress } from './progress.js';

const goldenPath = resolve(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'progress-golden.md');

test('progress rejects missing fields, missing exit=, and short empty placeholder evidence with code 8', async () => {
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

    const trivialFile = join(dir, 'trivial.log');
    await writeFile(trivialFile, 'exit=0\nall good\nok\n');
    await assert.rejects(
      runProgress({
        issue: 'NIN-365',
        phase: 'verify',
        summary: 'test',
        reason: 'check',
        files: 'a.ts',
        evidenceFile: trivialFile,
        risk: 'none',
        next: 'done',
        dryRun: true,
      }),
      (err: unknown) => (err as { code?: number }).code === PROGRESS_EVIDENCE_EXIT && /trivial\/placeholder/.test((err as Error).message)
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

test('progress posts using --issue and --body-file per real linear comment add contract', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-prog-post-'));
  const bin = join(dir, 'bin');
  const oldPath = process.env.PATH;
  try {
    const evFile = join(dir, 'ev.log');
    await writeFile(evFile, '$ npm --prefix packages/adpc run check\nexit=0\n48/48 tests passed\n');
    await chmod(dir, 0o700);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(bin);
    const linearStub = join(bin, 'linear');
    // Strict schema-checking stub matching real `linear comment add`: rejects positional args with exit 2
    await writeFile(
      linearStub,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== 'comment' || args[1] !== 'add') { console.error('unexpected subcommand'); process.exit(2); }
let issue = null, bodyFile = null;
for (let i = 2; i < args.length; i++) {
  if (args[i] === '--issue') issue = args[++i];
  else if (args[i] === '--body-file') bodyFile = args[++i];
  else { console.error("Error [VALIDATION_ERROR]: too many arguments for 'add'. Expected 0 arguments but got 1."); process.exit(2); }
}
if (!issue || !bodyFile || !fs.existsSync(bodyFile)) { console.error('missing --issue or --body-file'); process.exit(2); }
console.log(JSON.stringify({ ok: true, data: { id: 'c_test', issue } }));
`,
      { mode: 0o700 }
    );
    await chmod(linearStub, 0o700);
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await runProgress({
      issue: 'NIN-365',
      phase: 'verify',
      summary: 'add adpc progress CLI with 5-part evidence gate',
      reason: 'Verify --issue flag against real linear comment add contract.',
      files: 'packages/adpc/src/progress.ts',
      evidenceFile: evFile,
      risk: 'none',
      next: 'Review PR #10.',
      dryRun: false,
      cwd: dir,
    });
    assert.equal(result.ok, true);
    assert.equal(result.posted, true);
  } finally {
    process.env.PATH = oldPath;
    await rm(dir, { recursive: true, force: true });
  }
});
