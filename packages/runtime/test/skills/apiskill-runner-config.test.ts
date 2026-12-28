// The product retry defaults and the pinned benchmark retry policy must be the
// same contract: benchmarks/runner-config.json is the single source for what
// the GitHub Runner measures, so every API-skill HTTP client default is
// checked against it here and by scripts/check-runner-config.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHAT_DEFAULTS, EMBEDDING_DEFAULTS, HTTP_PLANNER_DEFAULTS, TOOL_CALL_DEFAULTS,
} from '../../dist/skills/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(
  path.resolve(HERE, '..', '..', '..', '..', 'benchmarks', 'runner-config.json'), 'utf8',
));

function retryFields(defaults: Record<string, unknown>) {
  return {
    maxRetries: defaults.maxRetries,
    baseDelayMs: defaults.baseDelayMs,
    maxDelayMs: defaults.maxDelayMs,
  };
}

test('product API-skill retry defaults equal the pinned runner policy', () => {
  assert.deepEqual(retryFields(CHAT_DEFAULTS as unknown as Record<string, unknown>), config.retry.llm);
  assert.deepEqual(
    retryFields(TOOL_CALL_DEFAULTS as unknown as Record<string, unknown>), config.retry.llm,
  );
  assert.deepEqual(
    retryFields(HTTP_PLANNER_DEFAULTS as unknown as Record<string, unknown>), config.retry.llm,
  );
  assert.deepEqual(
    retryFields(EMBEDDING_DEFAULTS as unknown as Record<string, unknown>), config.retry.embed,
  );
});
