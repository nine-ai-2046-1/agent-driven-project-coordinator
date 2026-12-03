import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const PROGRESS_EVIDENCE_EXIT = 8;

export interface ProgressInput {
  issue?: string;
  phase?: string;
  summary?: string;
  reason?: string;
  evidenceFile?: string;
  files?: string;
  risk?: string;
  next?: string;
  dryRun?: boolean;
  cwd?: string;
}

export const PROGRESS_TEMPLATE = [
  'Required 5-part progress format:',
  '  --issue NIN-xxx --phase <phase> --summary <what> --reason <why> \\',
  '  --files <a,b> --evidence-file <path-with-exit=> --risk <risk> --next <one-step>',
].join('\n');

function evidenceError(message: string): Error & { code: number } {
  const err = new Error(`${message}\n${PROGRESS_TEMPLATE}`) as Error & { code: number };
  err.code = PROGRESS_EVIDENCE_EXIT;
  return err;
}

function requireField(value: string | undefined, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw evidenceError(`missing required field --${name}`);
  }
  return value.trim();
}

function redactSecrets(text: string): string {
  return text.replace(/(token|secret|password|authorization|api_key)\s*[:=]\s*[^\s"']+/gi, '$1=<redacted>');
}

const TRIVIAL_LINES = new Set(['ok', 'all good', 'good', 'done', 'done.', 'pass', 'passed', 'working', 'still working', 'ping', 'lgtm', 'tested and working']);

export async function readAndValidateEvidence(evidenceFile: string, summary?: string): Promise<string> {
  const info = await lstat(evidenceFile).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink()) {
    throw evidenceError(`evidence file is missing or not a regular file: ${evidenceFile}`);
  }
  const raw = await readFile(evidenceFile, 'utf8');
  const lines = raw.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    throw evidenceError('evidence file is empty');
  }
  if (!lines.some((l) => /\bexit=\d+\b/.test(l))) {
    throw evidenceError('evidence file must contain an explicit exit=<code> line (e.g. exit=0)');
  }
  if (lines.length < 3) {
    throw evidenceError('evidence file must contain at least 3 non-empty lines (command, exit=<code>, output)');
  }
  const substantive = lines.filter((l) => {
    const t = l.trim();
    if (/^exit=\d+$/.test(t) || t.startsWith('#')) return false;
    return !TRIVIAL_LINES.has(t.toLowerCase());
  });
  if (substantive.length === 0) {
    throw evidenceError('evidence file contains only trivial/placeholder lines; include real command and output');
  }
  if (summary) {
    const keywords = summary.toLowerCase().split(/[^a-z0-9_-]+/).filter((w) => w.length >= 4);
    const joined = substantive.join('\n').toLowerCase();
    if (keywords.length > 0 && !keywords.some((k) => joined.includes(k))) {
      // Allow command/test output lines that match standard CLI/test output even if summary uses different words,
      // as long as there is a real command/output indicator ($, npm, node, adpc, pass, fail, tests, ok)
      if (!/(\$|npm|node|adpc|linear|tests|pass|fail|exit|error|ok\s+\d+)/i.test(joined)) {
        throw evidenceError('evidence output lacks concrete command/test proof related to summary');
      }
    }
  }
  const bounded = lines.slice(0, 20).join('\n').slice(0, 2000);
  return redactSecrets(bounded);
}

export function formatProgressComment(fields: {
  issue: string;
  phase: string;
  summary: string;
  files: string[];
  reason: string;
  evidence: string;
  risk: string;
  next: string;
}): string {
  return [
    `## Progress — ${fields.phase} (${fields.issue})`,
    '',
    '### 1. 做咗咩 (Changed)',
    `- **Summary:** ${fields.summary}`,
    `- **Files:** ${fields.files.join(', ')}`,
    '',
    '### 2. 點解 (Why / Acceptance)',
    fields.reason,
    '',
    '### 3. 證據 (Evidence)',
    '```text',
    fields.evidence,
    '```',
    '',
    '### 4. 未解 / 風險 (Risk)',
    fields.risk,
    '',
    '### 5. 下一步 (Next)',
    fields.next,
    '',
  ].join('\n');
}

export async function runProgress(input: ProgressInput): Promise<{ ok: true; issue: string; posted: boolean; body: string }> {
  const issue = requireField(input.issue, 'issue');
  if (!/^[A-Z]+-\d+$/.test(issue)) {
    throw evidenceError(`invalid Linear issue identifier: ${issue}`);
  }
  const phase = requireField(input.phase, 'phase');
  const summary = requireField(input.summary, 'summary');
  const reason = requireField(input.reason, 'reason');
  const filesRaw = requireField(input.files, 'files');
  const files = filesRaw.split(',').map((s) => s.trim()).filter(Boolean);
  if (files.length === 0) throw evidenceError('--files must list at least one file');
  const evidenceFile = requireField(input.evidenceFile, 'evidence-file');
  const risk = requireField(input.risk, 'risk');
  const next = requireField(input.next, 'next');

  const evidence = await readAndValidateEvidence(evidenceFile, summary);
  const body = formatProgressComment({ issue, phase, summary, files, reason, evidence, risk, next });

  if (input.dryRun) {
    return { ok: true, issue, posted: false, body };
  }

  const cwd = input.cwd ?? process.cwd();
  const tempDir = await mkdtemp(join(tmpdir(), 'adpc-progress-'));
  const bodyPath = join(tempDir, 'comment.md');
  try {
    await writeFile(bodyPath, body, { mode: 0o600 });
    const res = await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
      const child = spawn('linear', ['comment', 'add', '--issue', issue, '--body-file', bodyPath], {
        cwd,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const err: Buffer[] = [];
      child.stderr.on('data', (c: Buffer) => err.push(c));
      child.once('error', reject);
      child.once('close', (code) => resolve({ code: code ?? 1, stderr: Buffer.concat(err).toString('utf8') }));
    });
    if (res.code !== 0) {
      const err = new Error(`linear comment add failed (${res.code}): ${redactSecrets(res.stderr.trim())}`) as Error & { code: number };
      err.code = 7;
      throw err;
    }
    return { ok: true, issue, posted: true, body };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
