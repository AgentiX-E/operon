import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as specs from '../src/index.mjs';

test('specs exports frozen closed vocabularies with exact sizes', () => {
  assert.deepEqual([...specs.CAPABILITIES], ['agent', 'sandbox', 'skills', 'gateway']);
  assert.equal(specs.TASK_KINDS.length, 12);
  assert.equal(specs.STORAGE_METHODS.length, 9);
  assert.deepEqual([...specs.STORAGE_METHODS], [
    'append', 'read', 'position', 'fold', 'checkpoint', 'fence', 'mirror', 'view', 'promote',
  ]);
  assert.deepEqual([...specs.STORAGE_IDEMPOTENCY_SCOPES], ['content', 'intent']);
  assert.deepEqual([...specs.STORAGE_WRITE_ORDER], ['idempotent-fold', 'epoch-fence', 'cas']);
  assert.equal(specs.ASK_FIELDS.length, 12);
  assert.equal(specs.ASK_ERRORS.length, 7);
  assert.equal(specs.BEHAVIOR_FORBIDDEN_FIELDS.length, 7);
  assert.deepEqual([...specs.SKILL_GATE_ORDER], ['safety', 'executability', 'completeness', 'lift']);
  assert.equal(specs.JUDGE_AUDIT_GATE, 'judge-audited');
  assert.deepEqual([...specs.SKILL_RELEASE_GATE_ORDER], ['safety', 'executability', 'completeness', 'lift', 'judge-audited']);
  assert.deepEqual(specs.JUDGE_ERRORS, {
    E_JUDGE_PORT_INVALID: 'E_JUDGE_PORT_INVALID',
    E_JUDGE_BUDGET_EXHAUSTED: 'E_JUDGE_BUDGET_EXHAUSTED',
    E_JUDGE_AUDIT_FAILED: 'E_JUDGE_AUDIT_FAILED',
  });
  assert.equal(specs.NO_POSITION, -1);
  assert.equal(specs.SKILL_REVIEW_FILE, 'skill.steps');
  assert.equal(specs.AGUI_EVENT_TYPES.length, 7);
  assert.deepEqual([...specs.PLAYGROUND_ENTRIES], ['build', 'learn', 'import', 'improve']);
  assert.deepEqual([...specs.PLAYGROUND_VIEW_KINDS], [
    'agent.run', 'agent.plan', 'agent.lineage', 'agent.diagnostics', 'skill.wiki', 'skill.candidate',
  ]);
  assert.deepEqual([...specs.AGUI_CLIENT_EVENTS], [
    'STATE_SNAPSHOT', 'STATE_DELTA', 'MESSAGES_SNAPSHOT', 'MESSAGES_DELTA', 'CUSTOM',
  ]);
  assert.deepEqual([...specs.AGUI_CUSTOM_NAMES], ['on_interrupt', 'on_answer']);
  assert.equal(specs.STORAGE_ERRORS.EPOCH_FENCED, 'E_STORAGE_EPOCH_FENCED');
  assert.equal(specs.SKILL_ERRORS.E_SKILL_NO_LIFT, 'E_SKILL_NO_LIFT');
  assert.equal(specs.REVIEW_ERRORS.SELF_REVIEW, 'E_REVIEW_SELF_REVIEW');
  for (const key of ['CAPABILITIES', 'TASK_KINDS', 'STORAGE_METHODS', 'STORAGE_ERRORS', 'ASK_FIELDS',
    'ASK_ERRORS', 'BEHAVIOR_FORBIDDEN_FIELDS', 'SKILL_GATE_ORDER', 'SKILL_RELEASE_GATE_ORDER', 'JUDGE_ERRORS',
    'VERDICT_STATUSES', 'DECISIONS']) {
    assert.equal(Object.isFrozen(specs[key]), true, `${key} must be frozen`);
  }
});

test('specs type declarations declare the nine-method StoragePort and no implementation', () => {
  const dts = readFileSync(fileURLToPath(new URL('../src/index.d.ts', import.meta.url)), 'utf8');
  for (const method of specs.STORAGE_METHODS) {
    assert.match(dts, new RegExp(`\\b${method}\\b`));
  }
  const source = readFileSync(fileURLToPath(new URL('../src/index.mjs', import.meta.url)), 'utf8');
  assert.equal(/\bfunction\s+\w+\s*\(/.test(source), false, 'specs must not export functions');
  assert.equal(/process\.env/.test(source), false, 'specs must not read the environment');
});
