// The product retry defaults and the pinned benchmark retry policy must be the
// same contract: benchmarks/runner-config.json is the single source for what
// the GitHub Runner measures, so every API-skill HTTP client default is
// checked against it here and by scripts/check-runner-config.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BFCL_MEMORY_VECTOR_MANAGED_PROMPT, BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT, BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT, BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT, BFCL_MEMORY_KV_MANAGED_PROMPT, BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT, BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT, BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT, BFCL_TOOL_DISCIPLINE_PROMPT, CHAT_DEFAULTS, EMBEDDING_DEFAULTS,
  HTTP_PLANNER_DEFAULTS, TOOL_CALL_DEFAULTS,
} from '../dist/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(
  path.resolve(HERE, '..', '..', '..', 'benchmarks', 'runner-config.json'), 'utf8',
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

test('measured tool-discipline prompt preset is pinned by its content hash', () => {
  const pinned = config.presets?.tool_discipline?.promptSha256;
  assert.equal(typeof pinned, 'string');
  assert.equal(
    createHash('sha256').update(BFCL_TOOL_DISCIPLINE_PROMPT, 'utf8').digest('hex'), pinned,
  );
});

test('measured vector memory protocol preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_vector_protocol;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^operon-lab\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed vector archival preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_vector_managed;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^operon-lab\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_VECTOR_MANAGED_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed exact vector preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_vector_managed_exact;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^operon-lab\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed exact-format vector preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_vector_managed_exact_format;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^operon-lab\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed scoped-format vector preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_vector_managed_scoped_format;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^operon-lab\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed kv archival preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_kv_managed;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^operon-lab\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_KV_MANAGED_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed kv inline-search preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_kv_managed_search;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^operon-lab\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed kv exact inline-search preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_kv_managed_search_exact;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^operon-lab\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});
