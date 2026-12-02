import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs } from './options.js';

test('upgrade requires payload and only supports known options', () => {
  assert.throws(() => parseArgs(['upgrade']), /requires --payload/);
  assert.deepEqual(parseArgs(['upgrade', '--payload', '/with spaces', '--source', 'source', '--force']), { command: 'upgrade', json: false, force: true, sourceType: 'source', payload: '/with spaces' });
  assert.throws(() => parseArgs(['doctor', '--force']), /upgrade-only/);
  assert.throws(() => parseArgs(['version', '--json']), /doctor/);
});
