// BFCL prompt preset hashes pinned against benchmarks/runner-config.json.
// The prompts live on the benchmark side (benchmarks/bfcl), so the check
// lives next to them instead of in a product package.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BFCL_MEMORY_VECTOR_MANAGED_PROMPT, BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT, BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT, BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT, BFCL_MEMORY_KV_MANAGED_PROMPT, BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT, BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT, BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT, BFCL_TOOL_DISCIPLINE_PROMPT, BFCL_MULTI_TURN_DISCIPLINE_PROMPT, BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT, BFCL_MULTI_TURN_DISCIPLINE_STATE_PROMPT,
} from '../dist/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(
  path.resolve(HERE, '..', '..', 'runner-config.json'), 'utf8',
));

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
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed vector archival preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_vector_managed;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_VECTOR_MANAGED_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed exact vector preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_vector_managed_exact;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed exact-format vector preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_vector_managed_exact_format;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed scoped-format vector preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_vector_managed_scoped_format;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed kv archival preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_kv_managed;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_KV_MANAGED_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed kv inline-search preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_kv_managed_search;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured managed kv exact inline-search preset is pinned by its content hash', () => {
  const preset = config.presets?.memory_kv_managed_search_exact;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
});

test('measured multi-turn discipline state preset is pinned by its content hash', () => {
  const preset = config.presets?.multi_turn_discipline_state;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MULTI_TURN_DISCIPLINE_STATE_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
  assert.equal(
    fs.existsSync(path.resolve(HERE, '..', '..', 'evidence', path.basename(String(preset.evidence)))),
    true,
  );
});

test('measured multi-turn discipline fields preset is pinned by its content hash', () => {
  const preset = config.presets?.multi_turn_discipline_fields;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
  assert.equal(
    fs.existsSync(path.resolve(HERE, '..', '..', 'evidence', path.basename(String(preset.evidence)))),
    true,
  );
});

test('measured multi-turn discipline preset is pinned by its content hash', () => {
  const preset = config.presets?.multi_turn_discipline;
  assert.equal(typeof preset?.promptSha256, 'string');
  assert.match(String(preset?.evidence), /^benchmarks\/evidence\/[A-Za-z0-9._-]+\.json$/);
  assert.equal(
    createHash('sha256').update(BFCL_MULTI_TURN_DISCIPLINE_PROMPT, 'utf8').digest('hex'),
    preset.promptSha256,
  );
  assert.equal(
    fs.existsSync(path.resolve(HERE, '..', '..', 'evidence', path.basename(String(preset.evidence)))),
    true,
  );
});
