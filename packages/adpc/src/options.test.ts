import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs } from './options.js';

test('upgrade requires payload and only supports known options', () => {
  assert.throws(() => parseArgs(['upgrade']), /requires --payload/);
  assert.deepEqual(parseArgs(['upgrade', '--payload', '/with spaces', '--source', 'source', '--force']), { command: 'upgrade', json: false, check: false, force: true, sourceType: 'source', payload: '/with spaces' });
  assert.throws(() => parseArgs(['doctor', '--force']), /setup or upgrade/);
  assert.throws(() => parseArgs(['version', '--json']), /doctor or setup/);
  assert.deepEqual(parseArgs(['setup', '--check', '--json', '--target', 'cursor']), { command: 'setup', json: true, check: true, force: false, sourceType: 'release', target: 'cursor' });
  assert.throws(() => parseArgs(['setup', '--target', 'unknown']), /opencode, copilot, or cursor/);
});
