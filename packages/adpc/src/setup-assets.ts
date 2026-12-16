import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { HarnessName, SetupAsset } from './setup-types.js';

export interface SetupRoots { home: string; payload: string }

export async function assetsForHarness(name: HarnessName, roots: SetupRoots): Promise<SetupAsset[]> {
  const shared = join(roots.payload, 'shared');
  const output: SetupAsset[] = [];
  output.push(await asset('protocol', join(roots.payload, 'COORDINATOR.md'), join(roots.home, '.project-coordinator', 'COORDINATOR.md')));
  const agentSource = join(shared, 'agents', 'project-coordinator.md');
  if (name === 'opencode') output.push(await asset('agent', agentSource, join(roots.home, '.config', 'opencode', 'agents', 'project-coordinator.md')));
  else if (name === 'copilot') output.push(await generatedAsset('agent', agentSource, join(roots.home, '.copilot', 'agents', 'project-coordinator.agent.md'), copilotAgent));
  else if (name === 'doubao') {
    const skills = (await sortedFiles(join(shared, 'skills'))).map((file) => basename(dirname(file)));
    output.push(await generatedAsset('agent', agentSource, join(roots.home, '.project-coordinator', 'WORKER.md'), (value) => doubaoWorker(value, skills)));
  }
  for (const skill of await sortedFiles(join(shared, 'skills'))) {
    output.push(await asset('skill', skill, skillDestination(name, roots.home, basename(dirname(skill)))));
  }
  if (name === 'opencode') {
    for (const command of await sortedFiles(join(shared, 'commands'))) {
      output.push(await asset('command', command, join(roots.home, '.config', 'opencode', 'commands', basename(command))));
    }
  }
  if (name === 'cursor') output.push(await generatedAsset('rule', join(roots.payload, 'COORDINATOR.md'), join(roots.home, '.cursor', 'rules', 'project-coordinator.mdc'), cursorRule));
  return output;
}

async function asset(kind: SetupAsset['kind'], source: string, destination: string): Promise<SetupAsset> {
  const bytes = await readFile(source);
  return { kind, source, destination, bytes, sourceDigest: digest(bytes) };
}
async function generatedAsset(kind: SetupAsset['kind'], source: string, destination: string, transform: (value: string) => string): Promise<SetupAsset> {
  const bytes = Buffer.from(transform(await readFile(source, 'utf8')), 'utf8');
  return { kind, source, destination, bytes, sourceDigest: digest(bytes) };
}
function digest(value: Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function copilotAgent(value: string): string {
  const body = value.replace(/^---\n[\s\S]*?\n---\n/, '');
  return `---\nname: project-coordinator\ndescription: Long-lived project worker spawned by the coordinator dispatcher.\ntarget: github-copilot\ntools: ['*']\n---\n${body}`;
}
function cursorRule(): string {
  return `---\ndescription: Project Coordinator dispatcher protocol\nalwaysApply: false\n---\n\nWhen a message is shaped like \`{TYPE} [ID]\`, load the \`pc-start-coordinator\` skill if the dispatcher role is not active, then follow the protocol in \`~/.project-coordinator/COORDINATOR.md\`.\n`;
}
/**
 * The Doubao worker role file. A Doubao run has no custom agent and no front matter it would honour,
 * and it discloses nothing from `~/.agents/skills` (probes 21, 24/24b), so the role file has to carry
 * both the standing orders and the skill index. The index is generated from the payload, not typed.
 */
function doubaoWorker(value: string, skills: string[]): string {
  const body = value.replace(/^---\n[\s\S]*?\n---\n/, '').trimStart();
  const list = skills.map((name) => `- \`${name}\` → \`~/.agents/skills/${name}/SKILL.md\``).join('\n');
  return `# Project worker role — Doubao CLI

This file is read because the brief names it. Nothing here is auto-discovered: a headless Doubao session
gets no custom agent, no commands, and no skill list.

## Skills are named, never auto-disclosed

Read a skill's file before the step that needs it:

${list}

If a name above does not resolve to a file, say so in a Linear comment on the issue — never invent the
behaviour, and never assume a missing skill still applies.

---

${body}
`;
}

function skillDestination(name: HarnessName, home: string, skill: string): string {
  // Doubao reads `~/.agents/skills` (probe 24/24b). It is a user-level directory, not a per-tool one,
  // which is also why a skill has to be *named* in the brief: headless runs do not disclose it.
  const root = name === 'opencode' ? join(home, '.config', 'opencode', 'skills') : name === 'doubao' ? join(home, '.agents', 'skills') : join(home, `.${name}`, 'skills');
  return join(root, skill, 'SKILL.md');
}
async function sortedFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) results.push(...await sortedFiles(path));
    else if (entry.isFile()) results.push(path);
  }
  return results;
}
