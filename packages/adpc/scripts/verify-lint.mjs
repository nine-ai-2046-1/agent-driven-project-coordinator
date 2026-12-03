#!/usr/bin/env node
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const EVIDENCE_EXIT = 8;
const CONTRACTED_EXIT_CODES = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8]);
const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const adpcDir = join(repoRoot, 'packages', 'adpc');

const rules = [
  {
    name: 'REVERSE_SUCCESS_ASSERTION',
    pattern: /ADPC_REF=main[\s\S]{0,120}(?:then\s+exit\s+1|unexpectedly\s+succeeded)/,
    message: 'reverse-success assertion locks default install failure as expected pass',
    allowWhitelist: false,
  },
  {
    name: 'POST_PACKAGE_ENGINE_REPLACEMENT',
    pattern: />\s*["']?\$WORK\/[^"']*integrations\/linear-watcher\/dist\/cli\.js/,
    message: 'acceptance script replaces packaged watcher engine after packaging',
    allowWhitelist: false,
  },
  {
    name: 'FICTIONAL_LINEAR_SHAPE',
    pattern: /identifier["']?\s*:\s*["']P-NIN-24["']/,
    message: 'hardcoded fictional Linear identifier shape; use recorded transcript fixture under test/fixtures/transcripts/',
    allowWhitelist: true,
  },
  {
    name: 'MOCK_ONLY_ACCEPTANCE',
    pattern: /(?:cat\s*>\s*["']?[^"'\n]*\/(?:linear|opencode)["']?|PATH=["']?[^"'\n]*\/bin:\$PATH)/,
    message: 'acceptance script injects fake linear/opencode stub via PATH or cat; use real binary or unit-level fixture with explicit allowlist',
    allowWhitelist: true,
    shellOnly: true,
  },
];

export async function scanFile(filePath) {
  const content = await readFile(filePath, 'utf8');
  const lines = content.split('\n');
  const isShell = filePath.endsWith('.sh');
  const isTestOrFixture = filePath.endsWith('.test.ts') || filePath.includes('/fixtures/');
  const findings = [];

  for (const rule of rules) {
    if (rule.shellOnly && !isShell) continue;
    const match = rule.pattern.exec(content);
    if (match) {
      const prefix = content.slice(0, match.index);
      const line = prefix.split('\n').length;
      const lineText = lines[line - 1] ?? '';
      const prevLine = lines[line - 2] ?? '';
      const allowTag = `# verify-lint:allow ${rule.name}`;
      const whitelisted = rule.allowWhitelist && (isTestOrFixture || !isShell || basename(filePath).startsWith('test-monitor') || basename(filePath).startsWith('test-adapter')) && (lineText.includes(allowTag) || prevLine.includes(allowTag));
      if (!whitelisted) {
        findings.push({ file: filePath, line, rule: rule.name, message: rule.message, snippet: lineText.trim() });
      }
    }
  }

  if (filePath.endsWith('.ts') && !filePath.endsWith('.test.ts')) {
    const codeRegex = /(?:process\.exitCode|process\.exit|err\.code)\s*[=(]\s*(\d+)/g;
    let m;
    while ((m = codeRegex.exec(content)) !== null) {
      const code = Number(m[1]);
      if (!CONTRACTED_EXIT_CODES.has(code)) {
        const line = content.slice(0, m.index).split('\n').length;
        findings.push({ file: filePath, line, rule: 'UNDOCUMENTED_EXIT_CODE', message: `exit code ${code} is not in normative 0-8 spec table`, snippet: (lines[line - 1] ?? '').trim() });
      }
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
    if (/\.ts$/.test(name)) targets.push(join(srcDir, name));
  }
  return targets.sort();
}

async function runSelfTest() {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-lint-falsify-'));
  try {
    const reverseFile = join(dir, 'test-bad-reverse.sh');
    await writeFile(reverseFile, 'if ADPC_REF=main bash install.sh; then exit 1; fi\n');
    const mockShapeFile = join(dir, 'bad-mock.test.ts');
    await writeFile(mockShapeFile, 'const fake = { id: "1", identifier: "P-NIN-24" };\n');
    const mockOnlyAccept = join(dir, 'test-mockonly.sh');
    await writeFile(mockOnlyAccept, '#!/usr/bin/env bash\ncat > "$WORK/bin/linear" <<\'EOF\'\necho "{}"\nEOF\nPATH="$WORK/bin:$PATH" adpc setup --agent-monitor 24\n');
    const badCodeFile = join(dir, 'bad-exit.ts');
    await writeFile(badCodeFile, 'process.exitCode = 99;\n');

    const f1 = await scanFile(reverseFile);
    const f2 = await scanFile(mockShapeFile);
    const f3 = await scanFile(mockOnlyAccept);
    const f4 = await scanFile(badCodeFile);
    if (f1.length === 0 || f2.length === 0 || f3.length === 0 || f4.length === 0) {
      console.error('verify-lint --self-test FAILED: gate missed injected defect (false-green)');
      process.exit(1);
    }
    console.log(
      `verify-lint --self-test PASS: caught ${f1[0].rule} (${f1[0].file}:${f1[0].line}), ${f2[0].rule} (${f2[0].file}:${f2[0].line}), ${f3[0].rule} (${f3[0].file}:${f3[0].line}), ${f4[0].rule} (${f4[0].file}:${f4[0].line})`
    );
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
  console.log(`verify-lint PASS: ${targets.length} files checked, 0 anti-patterns`);
}
