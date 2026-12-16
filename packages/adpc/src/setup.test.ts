import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setup } from './setup.js';
import { assetsForHarness } from './setup-assets.js';
import { testPaths } from './test-helpers.js';
import type { HarnessName, HarnessProbe } from './setup-types.js';

const detected = (name: HarnessName): HarnessProbe => ({ name, executable: `/fake/${name}`, version: 'test-1', detected: true, staticIntegration: true, sessionLifecycle: name === 'opencode', reason: 'fixture' });
const missing = (name: HarnessName): HarnessProbe => ({ name, executable: null, version: null, detected: false, staticIntegration: false, sessionLifecycle: false, reason: 'missing fixture' });

async function fixture(root: string): Promise<{ paths: ReturnType<typeof testPaths>; payload: string }> {
  const paths = testPaths(root);
  const payload = join(root, 'payload');
  await mkdir(join(payload, 'shared', 'agents'), { recursive: true });
  await writeFile(join(payload, 'COORDINATOR.md'), '# protocol\n');
  await writeFile(join(payload, 'package.json'), '{"version":"0.1.0"}');
  await writeFile(join(payload, 'shared', 'agents', 'project-coordinator.md'), '---\ndescription: worker\nmode: subagent\n---\n\nbody\n');
  for (const skill of ['pc-start-coordinator', 'pc-stop-coordinator']) {
    await mkdir(join(payload, 'shared', 'skills', skill), { recursive: true });
    await writeFile(join(payload, 'shared', 'skills', skill, 'SKILL.md'), `# ${skill}\n`);
  }
  await mkdir(join(payload, 'shared', 'commands'), { recursive: true });
  await writeFile(join(payload, 'shared', 'commands', 'pc-start-coordinator.md'), 'start\n');
  return { paths, payload };
}

test('setup installs only detected harnesses and records capability matrix', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-setup-'));
  try {
    const f = await fixture(root);
    const report = await setup({ ...f, probes: { opencode: detected('opencode'), copilot: missing('copilot'), cursor: detected('cursor'), doubao: missing('doubao') } });
    assert.equal(report.ok, true);
    assert.deepEqual(report.results.map((item) => [item.harness, item.status]), [['opencode', 'changed'], ['copilot', 'missing'], ['cursor', 'changed'], ['doubao', 'missing']]);
    await readFile(join(root, '.config', 'opencode', 'agents', 'project-coordinator.md'));
    await readFile(join(root, '.cursor', 'rules', 'project-coordinator.mdc'));
    await assert.rejects(readFile(join(root, '.copilot', 'agents', 'project-coordinator.agent.md')));
    const cursorManifest = JSON.parse(await readFile(join(f.paths.state, 'setup', 'cursor.json'), 'utf8'));
    assert.equal(cursorManifest.probe.sessionLifecycle, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('identical rerun is byte and mtime stable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-setup-repeat-'));
  try {
    const f = await fixture(root);
    const probes = { opencode: detected('opencode') };
    await setup({ ...f, target: 'opencode', probes });
    const destination = join(root, '.project-coordinator', 'COORDINATOR.md');
    const manifest = join(f.paths.state, 'setup', 'opencode.json');
    const beforeFile = await stat(destination);
    const beforeManifest = await stat(manifest);
    const report = await setup({ ...f, target: 'opencode', probes });
    assert.equal(report.results[0]?.status, 'unchanged');
    assert.equal((await stat(destination)).mtimeMs, beforeFile.mtimeMs);
    assert.equal((await stat(manifest)).mtimeMs, beforeManifest.mtimeMs);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('check mode diagnoses changes without writing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-setup-check-'));
  try {
    const f = await fixture(root);
    const report = await setup({ ...f, target: 'opencode', check: true, probes: { opencode: detected('opencode') } });
    assert.equal(report.results[0]?.status, 'changed');
    assert.equal(report.results[0]?.changed ?? 0, (await assetsForHarness('opencode', { home: root, payload: f.payload })).length);
    await assert.rejects(readFile(join(f.paths.state, 'setup', 'opencode.json')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('unknown and user-drifted destinations fail closed until force backs them up', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-setup-drift-'));
  try {
    const f = await fixture(root);
    const destination = join(root, '.project-coordinator', 'COORDINATOR.md');
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, 'user content\n');
    const probes = { copilot: detected('copilot') };
    const refused = await setup({ ...f, target: 'copilot', probes });
    assert.equal(refused.ok, false);
    assert.equal(await readFile(destination, 'utf8'), 'user content\n');
    const forced = await setup({ ...f, target: 'copilot', force: true, probes });
    assert.equal(forced.ok, true);
    assert.equal(await readFile(destination, 'utf8'), '# protocol\n');
    const manifest = JSON.parse(await readFile(join(f.paths.state, 'setup', 'copilot.json'), 'utf8'));
    const entry = manifest.entries.find((item: { path: string }) => item.path === destination);
    assert.ok(entry.backupPath);
    assert.equal(await readFile(entry.backupPath, 'utf8'), 'user content\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('late harness addition changes only the new harness', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-setup-late-'));
  try {
    const f = await fixture(root);
    await setup({ ...f, probes: { opencode: detected('opencode'), copilot: missing('copilot'), cursor: missing('cursor'), doubao: missing('doubao') } });
    const openManifest = await readFile(join(f.paths.state, 'setup', 'opencode.json'));
    const report = await setup({ ...f, probes: { opencode: detected('opencode'), copilot: detected('copilot'), cursor: missing('cursor'), doubao: missing('doubao') } });
    assert.deepEqual(report.results.map((item) => item.status), ['unchanged', 'changed', 'missing', 'missing']);
    assert.deepEqual(await readFile(join(f.paths.state, 'setup', 'opencode.json')), openManifest);
    const agent = await readFile(join(root, '.copilot', 'agents', 'project-coordinator.agent.md'), 'utf8');
    assert.match(agent, /target: github-copilot/);
    assert.doesNotMatch(agent, /mode: subagent/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project runtime and symlinked destinations are never mutated', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-setup-safe-'));
  try {
    const f = await fixture(root);
    await mkdir(join(root, '.config', 'opencode'), { recursive: true });
    const external = join(root, 'external');
    await mkdir(external);
    await symlink(external, join(root, '.config', 'opencode', 'skills'));
    const project = join(root, 'project');
    await mkdir(join(project, '.linear'), { recursive: true });
    await writeFile(join(project, 'agent-registry.json'), '{"safe":true}');
    await writeFile(join(project, '.linear', 'auth.json'), '{"secret":true}');
    const report = await setup({ ...f, target: 'opencode', probes: { opencode: detected('opencode') } });
    assert.equal(report.ok, false);
    assert.equal(await readFile(join(project, 'agent-registry.json'), 'utf8'), '{"safe":true}');
    assert.equal(await readFile(join(project, '.linear', 'auth.json'), 'utf8'), '{"secret":true}');
  } finally { await rm(root, { recursive: true, force: true }); }
});

function dirname(path: string): string { const index = path.lastIndexOf('/'); return index <= 0 ? '/' : path.slice(0, index); }

test('doubao installs skills under the user skill root and never commands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-setup-doubao-'));
  try {
    const f = await fixture(root);
    const report = await setup({ ...f, target: 'doubao', probes: { doubao: detected('doubao') } });
    assert.equal(report.ok, true);
    assert.equal(report.results[0]?.status, 'changed');
    await readFile(join(root, '.agents', 'skills', 'pc-start-coordinator', 'SKILL.md'));
    await assert.rejects(readFile(join(root, '.doubao', 'skills', 'pc-start-coordinator', 'SKILL.md')));
    await assert.rejects(readFile(join(root, '.config', 'doubao', 'skills', 'pc-start-coordinator', 'SKILL.md')));
    const worker = await readFile(join(root, '.project-coordinator', 'WORKER.md'), 'utf8');
    assert.match(worker, /~\/\.agents\/skills\/pc-start-coordinator\/SKILL\.md/, 'the role file names each skill and its path');
    assert.doesNotMatch(worker, /^---\n/, 'no front matter: a Doubao run would not honour it');
    assert.match(worker, /Skills are named, never auto-disclosed/);
    const manifest = JSON.parse(await readFile(join(f.paths.state, 'setup', 'doubao.json'), 'utf8'));
    assert.equal(manifest.harness, 'doubao');
    assert.ok(manifest.entries.some((entry: { path: string }) => entry.path.endsWith('.project-coordinator/WORKER.md')), 'the role file is recorded');
    assert.ok(manifest.entries.every((entry: { path: string }) => !entry.path.includes('.config/doubao') && !entry.path.includes('.doubao/skills')), 'nothing under ~/.config/doubao');
  } finally { await rm(root, { recursive: true, force: true }); }
});
