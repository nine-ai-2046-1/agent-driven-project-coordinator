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

test('progress posts using --issue and --body-file and delivers 5-part HTTP body shape', async () => {
  const { createServer } = await import('node:http');
  const dir = await mkdtemp(join(tmpdir(), 'adpc-prog-post-'));
  const bin = join(dir, 'bin');
  const oldPath = process.env.PATH;
  let capturedRequest: { method: string | undefined; url: string | undefined; body: string } | null = null;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      capturedRequest = { method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { commentCreate: { success: true, comment: { id: 'c_http_1' } } } }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as { port: number };
  try {
    const evFile = join(dir, 'ev.log');
    await writeFile(evFile, '$ npm --prefix packages/adpc run check\nexit=0\n48/48 tests passed\n');
    await chmod(dir, 0o700);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(bin);
    const linearStub = join(bin, 'linear');
    await writeFile(
      linearStub,
      `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
if (args[0] !== 'comment' || args[1] !== 'add') { console.error('unexpected subcommand'); process.exit(2); }
let issue = null, bodyFile = null;
for (let i = 2; i < args.length; i++) {
  if (args[i] === '--issue') issue = args[++i];
  else if (args[i] === '--body-file') bodyFile = args[++i];
  else { console.error("Error [VALIDATION_ERROR]: too many arguments for 'add'. Expected 0 arguments but got 1."); process.exit(2); }
}
if (!issue || !bodyFile || !fs.existsSync(bodyFile)) { console.error('missing --issue or --body-file'); process.exit(2); }
const markdown = fs.readFileSync(bodyFile, 'utf8');
const payload = JSON.stringify({ query: 'mutation CommentCreate($issueId:String!,$body:String!){commentCreate(input:{issueId:$issueId,body:$body}){success}}', variables: { issueId: issue, body: markdown } });
const req = http.request({ hostname: '127.0.0.1', port: ${address.port}, path: '/graphql', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => {
  res.resume();
  res.on('end', () => process.exit(res.statusCode === 200 ? 0 : 1));
});
req.on('error', () => process.exit(1));
req.end(payload);
`,
      { mode: 0o700 }
    );
    await chmod(linearStub, 0o700);
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await runProgress({
      issue: 'NIN-365',
      phase: 'verify',
      summary: 'add adpc progress CLI with 5-part evidence gate',
      reason: 'Verify --issue flag and HTTP GraphQL body shape.',
      files: 'packages/adpc/src/progress.ts',
      evidenceFile: evFile,
      risk: 'none',
      next: 'Review PR #10.',
      dryRun: false,
      cwd: dir,
    });
    assert.equal(result.ok, true);
    assert.equal(result.posted, true);
    assert.ok(capturedRequest);
    const reqCaptured = capturedRequest as { method?: string; url?: string; body: string };
    assert.equal(reqCaptured.method, 'POST');
    assert.equal(reqCaptured.url, '/graphql');
    const parsed = JSON.parse(reqCaptured.body) as { variables: { issueId: string; body: string } };
    assert.equal(parsed.variables.issueId, 'NIN-365');
    assert.match(parsed.variables.body, /### 1\. 做咗咩 \(Changed\)/);
    assert.match(parsed.variables.body, /### 3\. 證據 \(Evidence\)/);
    assert.match(parsed.variables.body, /exit=0/);

    // Also verify post failure returns contracted exit code 7
    await writeFile(linearStub, '#!/usr/bin/env node\nconsole.error("upstream 500");\nprocess.exit(1);\n', { mode: 0o700 });
    await assert.rejects(
      runProgress({
        issue: 'NIN-365',
        phase: 'verify',
        summary: 'test post failure',
        reason: 'verify exit 7 on linear failure',
        files: 'packages/adpc/src/progress.ts',
        evidenceFile: evFile,
        risk: 'none',
        next: 'done',
        dryRun: false,
        cwd: dir,
      }),
      (err: unknown) => (err as { code?: number }).code === 7
    );
  } finally {
    process.env.PATH = oldPath;
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
