import test from 'node:test';
import assert from 'node:assert/strict';
import createHostAssembly from '../dist/assembly.js';
import { HOST_ERRORS } from '../dist/index.js';

test('the external assembly module refuses an unconfigured host without a state directory', () => {
  assert.throws(
    () => createHostAssembly(),
    (error: unknown) => (error as { code?: unknown }).code === HOST_ERRORS.INPUT,
  );
});
