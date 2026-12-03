import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initProject } from './init.js';

test('initProject binds existing OpenCode session and initializes adpc-session.json + agent-registry.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-init-test-'));
  const bin = join(dir, 'bin');
  const project = join(dir, 'project');
  const oldPath = process.env.PATH;
  try {
    await mkdir(bin, { recursive: true });
    await mkdir(join(project, '.linear'), { recursive: true });
    await writeFile(join(project, '.linear', 'auth.json'), '{}');
    await writeFile(join(bin, 'linear'), '#!/usr/bin/env node\nconsole.log(JSON.stringify({ok:true,data:{authenticated:true}}));\n', { mode: 0o700 });
    await chmod(join(bin, 'linear'), 0o700);
    await writeFile(
      join(bin, 'opencode'),
      `#!/usr/bin/env node\nconst a = process.argv.slice(2);\nif (a[0] === 'session' && a[1] === 'list') console.log(JSON.stringify([{ id: 'ses_init_1', directory: process.cwd() }]));\n`,
      { mode: 0o700 }
    );
    await chmod(join(bin, 'opencode'), 0o700);
    process.env.PATH = `${bin}:${oldPath}`;
    const report = await initProject({ cwd: project });
    assert.equal(report.ok, true);
    assert.equal(report.sessionId, 'ses_init_1');
    assert.equal(report.sessionCreated, false);
    assert.equal(report.registryCreated, true);
    const sessionDoc = JSON.parse(await readFile(report.sessionPath, 'utf8')) as { sessionId: string; status: string };
    assert.equal(sessionDoc.sessionId, 'ses_init_1');
    assert.equal(sessionDoc.status, 'inactive');
    const regDoc = JSON.parse(await readFile(report.registryPath, 'utf8')) as { version: number; agents: unknown[] };
    assert.equal(regDoc.version, 1);
    assert.deepEqual(regDoc.agents, []);
  } finally {
    process.env.PATH = oldPath;
    await rm(dir, { recursive: true, force: true });
  }
});

test('initProject fails closed with exit 5 when Linear auth is missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-init-noauth-'));
  try {
    await assert.rejects(
      initProject({ cwd: dir }),
      (err: unknown) => (err as { code?: number }).code === 5
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
