#!/usr/bin/env node
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EVIDENCE_EXIT = 8;
const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const adpcDir = join(repoRoot, 'packages', 'adpc');

const rules = [
  {
    name: 'REVERSE_SUCCESS_ASSERTION',
    pattern: /ADPC_REF=main[\s\S]{0,120}(?:then\s+exit\s+1|unexpectedly\s+succeeded)/,
    message: 'reverse-success assertion locks default install failure as expected pass',
  },
  {
    name: 'POST_PACKAGE_ENGINE_REPLACEMENT',
    pattern: />\s*["']?\$WORK\/[^"']*integrations\/linear-watcher\/dist\/cli\.js/,
    message: 'acceptance script replaces packaged watcher engine after packaging',
  },
  {
    name: 'FICTIONAL_LINEAR_SHAPE',
    pattern: /identifier["']?\s*:\s*["']P-NIN-24["']/,
    message: 'hardcoded fictional Linear identifier shape; use recorded transcript fixture under test/fixtures/transcripts/',
  },
];

export async function scanFile(filePath) {
  const content = await readFile(filePath, 'utf8');
  const lines = content.split('\n');
  const findings = [];
  for (const rule of rules) {
    const match = rule.pattern.exec(content);
    if (match) {
      const prefix = content.slice(0, match.index);
      const line = prefix.split('\n').length;
      findings.push({ file: filePath, line, rule: rule.name, message: rule.message, snippet: lines[line - 1]?.trim() ?? '' });
    }
  }
  return findings;
}

async function collectTargets() {
  const targets = [];
  for (const name of await readdir(adpcDir)) {
    if (/^test-.*\.sh$/.test(name)) targets.push(join(adpcDir, name));
  }
  const srcDir = join(adpcDir, 'src');
  for (const name of await readdir(srcDir)) {
    if (/\.test\.ts$/.test(name)) targets.push(join(srcDir, name));
  }
  return targets.sort();
}

async function runSelfTest() {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-lint-falsify-'));
  try {
    const reverseFile = join(dir, 'test-bad-reverse.sh');
    await writeFile(reverseFile, 'if ADPC_REF=main bash install.sh; then exit 1; fi\n');
    const mockFile = join(dir, 'bad-mock.test.ts');
    await writeFile(mockFile, 'const fake = { id: "1", identifier: "P-NIN-24" };\n');
    const f1 = await scanFile(reverseFile);
    const f2 = await scanFile(mockFile);
    if (f1.length === 0 || f2.length === 0) {
      console.error('verify-lint --self-test FAILED: gate missed injected defect (false-green)');
      process.exit(1);
    }
    console.log(`verify-lint --self-test PASS: caught ${f1[0].rule} at ${f1[0].file}:${f1[0].line} and ${f2[0].rule} at ${f2[0].file}:${f2[0].line}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes('--self-test')) {
  await runSelfTest();
} else {
  const targets = await collectTargets();
  const all = [];
  for (const t of targets) {
    all.push(...await scanFile(t));
  }
  if (all.length > 0) {
    for (const f of all) {
      console.error(`verify-lint [${f.rule}] ${f.file}:${f.line}: ${f.message}`);
    }
    process.exit(EVIDENCE_EXIT);
  }
  console.log(`verify-lint PASS: ${targets.length} test files checked, 0 anti-patterns`);
}
