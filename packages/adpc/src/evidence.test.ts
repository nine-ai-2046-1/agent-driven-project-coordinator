import assert from 'node:assert/strict';
import test from 'node:test';
import { AdpcError, EXIT_CODES, isContractedExitCode } from './errors.js';
import { formatEvidenceBlock, validateEvidenceRecord } from './evidence.js';

test('exit code contract defines expected numeric codes', () => {
  assert.equal(EXIT_CODES.SUCCESS, 0);
  assert.equal(EXIT_CODES.GENERAL, 1);
  assert.equal(EXIT_CODES.USAGE, 2);
  assert.equal(EXIT_CODES.UNSUPPORTED, 3);
  assert.equal(EXIT_CODES.AUTH, 4);
  assert.equal(EXIT_CODES.PREFLIGHT, 5);
  assert.equal(EXIT_CODES.INTEGRITY, 6);
  assert.equal(EXIT_CODES.LIFECYCLE, 7);
  assert.equal(EXIT_CODES.EVIDENCE, 8);
  assert.equal(isContractedExitCode(8), true);
  assert.equal(isContractedExitCode(99), false);
});

test('evidence validation rejects incomplete records with exit code 8', () => {
  assert.throws(
    () => validateEvidenceRecord({ files: ['a.ts'], reason: 'fix', command: 'npm test', proof: 'ok', risk: 'none', cleanup: 'done', next: 'review' }),
    (err: unknown) => err instanceof AdpcError && err.code === EXIT_CODES.EVIDENCE
  );
  assert.throws(
    () => validateEvidenceRecord({ files: [], reason: 'fix', command: 'npm test', exitCode: 0, proof: 'ok', risk: 'none', cleanup: 'done', next: 'review' }),
    (err: unknown) => err instanceof AdpcError && err.code === EXIT_CODES.EVIDENCE
  );
});

test('evidence formatter renders deterministic markdown block', () => {
  const block = formatEvidenceBlock({
    files: ['install.sh', 'package.mjs'],
    reason: 'NIN-335 repair',
    command: 'bash install.sh',
    exitCode: 0,
    proof: 'adpc 0.1.0 installed',
    risk: 'none',
    cleanup: 'removed temp HOME',
    next: 'open PR',
  });
  assert.match(block, /- Changed: install\.sh, package\.mjs/);
  assert.match(block, /- Exit: 0/);
  assert.match(block, /- Next: open PR/);
});
