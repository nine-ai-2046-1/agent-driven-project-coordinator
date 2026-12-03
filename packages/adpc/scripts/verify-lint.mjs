#!/usr/bin/env node
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const EVIDENCE_EXIT = 8;
const CONTRACTED_EXIT_CODES = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8]);
const STRICT_SMOKE_SCRIPTS = new Set(['test-bootstrap.sh']);
const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const adpcDir = join(repoRoot, 'packages', 'adpc');

const rules = [
  {
    name: 'REVERSE_SUCCESS_ASSERTION',
    pattern: /ADPC_REF=main[\s\S]{0,120}(?:then\s+exit\s+1|unexpectedly\s+succeeded)/g,
    message: 'reverse-success assertion locks default install failure as expected pass',
    allowWhitelist: false,
  },
  {
    name: 'POST_PACKAGE_ENGINE_REPLACEMENT',
    pattern: />\s*["']?\$WORK\/[^"']*integrations\/linear-watcher\/dist\/cli\.js/g,
    message: 'acceptance script replaces packaged watcher engine after packaging',
    allowWhitelist: false,
  },
  {
    name: 'FICTIONAL_LINEAR_SHAPE',
    pattern: /identifier["']?\s*:\s*["']P-NIN-24["']/g,
    message: 'hardcoded fictional Linear identifier shape; use recorded transcript fixture under test/fixtures/transcripts/',
    allowWhitelist: true,
  },
  {
    name: 'MOCK_ONLY_ACCEPTANCE',
    pattern: /(?:cat\s*>\s*["']?[^"'\n]*\/(?:linear|opencode)["']?|PATH=["']?[^"'\n]*\/bin:\$PATH)/g,
    message: 'acceptance script injects fake linear/opencode stub via PATH or cat; use real binary or unit-level fixture with explicit allowlist',
    allowWhitelist: true,
    shellOnly: true,
  },
];

function stripOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') depth--;
      if (depth === 0 && i < s.length - 1) {
        wrapsAll = false;
        break;
      }
    }
    if (!wrapsAll || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function evalSimpleExitExpr(expr, consts) {
  const trimmed = stripOuterParens(expr);
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  if (consts.has(trimmed)) return consts.get(trimmed);
  // Safe arithmetic evaluation of integer literals and known constants (e.g. "90 + 9", "(90) + 9", "EXIT_A + 1")
  const tokens = trimmed.split(/(\s*[+\-*]\s*)/).map((t) => stripOuterParens(t)).filter(Boolean);
  if (tokens.length >= 3 && tokens.length % 2 === 1) {
    const resolveTok = (tok) => (/^\d+$/.test(tok) ? Number(tok) : consts.has(tok) ? consts.get(tok) : null);
    let acc = resolveTok(tokens[0]);
    if (acc === null) return null;
    for (let i = 1; i < tokens.length; i += 2) {
      const op = tokens[i];
      const rhs = resolveTok(tokens[i + 1]);
      if (rhs === null) return null;
      if (op === '+') acc += rhs;
      else if (op === '-') acc -= rhs;
      else if (op === '*') acc *= rhs;
      else return null;
    }
    return acc;
  }
  return null;
}

function collectConstants(content) {
  const consts = new Map();
  // Object literal numeric properties: const CODES = { BAD: 99, OK: 0 }
  const objRegex = /(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\{([^}]*)\}/g;
  let om;
  while ((om = objRegex.exec(content)) !== null) {
    const objName = om[1];
    const body = om[2];
    const propRegex = /([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(\d+)\b/g;
    let pm;
    while ((pm = propRegex.exec(body)) !== null) {
      consts.set(`${objName}.${pm[1]}`, Number(pm[2]));
    }
  }
  // Scalar numeric or arithmetic constants: const/let A = 90 + 9
  const scalarRegex = /(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;\n{]+)/g;
  let m;
  while ((m = scalarRegex.exec(content)) !== null) {
    const val = evalSimpleExitExpr(m[2], consts);
    if (val !== null) consts.set(m[1], val);
  }
  return consts;
}

function extractBalancedCallArg(content, openParenIdx) {
  let depth = 0;
  for (let i = openParenIdx; i < content.length; i++) {
    if (content[i] === '(') depth++;
    else if (content[i] === ')') {
      depth--;
      if (depth === 0) return content.slice(openParenIdx + 1, i);
    }
  }
  return null;
}

export async function scanFile(filePath) {
  const content = await readFile(filePath, 'utf8');
  const lines = content.split('\n');
  const isShell = filePath.endsWith('.sh');
  const base = basename(filePath);
  const findings = [];

  for (const rule of rules) {
    if (rule.shellOnly && !isShell) continue;
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match;
    while ((match = regex.exec(content)) !== null) {
      const prefix = content.slice(0, match.index);
      const line = prefix.split('\n').length;
      const lineText = lines[line - 1] ?? '';
      const prevLine = lines[line - 2] ?? '';
      const allowTag = `# verify-lint:allow ${rule.name}`;
      const canWhitelist = rule.allowWhitelist && !(isShell && STRICT_SMOKE_SCRIPTS.has(base));
      const whitelisted = canWhitelist && (lineText.includes(allowTag) || prevLine.includes(allowTag));
      if (!whitelisted) {
        findings.push({ file: filePath, line, rule: rule.name, message: rule.message, snippet: lineText.trim() });
      }
    }
  }

  if (filePath.endsWith('.ts') && !filePath.endsWith('.test.ts')) {
    const consts = collectConstants(content);
    const candidates = [];

    const exitCallRegex = /process\.exit\s*\(/g;
    let m;
    while ((m = exitCallRegex.exec(content)) !== null) {
      const arg = extractBalancedCallArg(content, m.index + m[0].length - 1);
      if (arg !== null) candidates.push({ index: m.index, expr: arg.trim() });
    }

    const assignRegex = /(?:process\.exitCode|err\.code)\s*=\s*([^;\n]+)/g;
    while ((m = assignRegex.exec(content)) !== null) {
      candidates.push({ index: m.index, expr: m[1].trim() });
    }

    const adpcErrRegex = /new\s+AdpcError\s*\(\s*([^,\n)]+)/g;
    while ((m = adpcErrRegex.exec(content)) !== null) {
      candidates.push({ index: m.index, expr: m[1].trim() });
    }

    for (const c of candidates) {
      const resolved = evalSimpleExitExpr(c.expr, consts);
      if (resolved !== null && !CONTRACTED_EXIT_CODES.has(resolved)) {
        const line = content.slice(0, c.index).split('\n').length;
        findings.push({
          file: filePath,
          line,
          rule: 'UNDOCUMENTED_EXIT_CODE',
          message: `exit code ${c.expr} (=${resolved}) is not in normative 0-8 spec table`,
          snippet: (lines[line - 1] ?? '').trim(),
        });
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
    await writeFile(badCodeFile, 'const CODES = { BAD: 99 };\nconst A = 90 + 9;\nprocess.exit(CODES.BAD);\nprocess.exit(90 + 9);\nprocess.exit(A);\nprocess.exit((99));\n');

    const f1 = await scanFile(reverseFile);
    const f2 = await scanFile(mockShapeFile);
    const f3 = await scanFile(mockOnlyAccept);
    const f4 = await scanFile(badCodeFile);
    if (f1.length === 0 || f2.length === 0 || f3.length < 2 || f4.length < 4) {
      console.error('verify-lint --self-test FAILED: gate missed injected defect (false-green)');
      process.exit(1);
    }
    console.log(
      `verify-lint --self-test PASS: caught ${f1[0].rule} (${f1[0].file}:${f1[0].line}), ${f2[0].rule} (${f2[0].file}:${f2[0].line}), ${f3.length}x ${f3[0].rule} (${f3[0].file}:${f3[0].line},${f3[1].line}), ${f4.length}x ${f4[0].rule} (${f4[0].file}:${f4.map((x) => x.line).join(',')})`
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
