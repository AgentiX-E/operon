import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as specs from '../dist/index.js';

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
  assert.equal(specs.ASK_ERRORS.length, 9);
  assert.equal(specs.ASK_ERRORS[7], 'E_ASK_FREE_TEXT_INVALID');
  assert.equal(specs.ASK_ERRORS[8], 'E_ASK_METADATA_INVALID');
  assert.deepEqual(specs.ASK_ERROR_CODES, {
    UNKNOWN_FIELD: 'E_ASK_UNKNOWN_FIELD',
    MISSING_REQUIRED: 'E_ASK_MISSING_REQUIRED',
    GENERATION_MISMATCH: 'E_ASK_GENERATION_MISMATCH',
    DUPLICATE_ANSWER: 'E_ASK_DUPLICATE_ANSWER',
    EXPIRED: 'E_ASK_EXPIRED',
    CLOSED: 'E_ASK_CLOSED',
    UNAUTHORIZED_ACTOR: 'E_ASK_UNAUTHORIZED_ACTOR',
    FREE_TEXT_INVALID: 'E_ASK_FREE_TEXT_INVALID',
    METADATA_INVALID: 'E_ASK_METADATA_INVALID',
  });
  assert.deepEqual([...specs.ASK_ERRORS], Object.values(specs.ASK_ERROR_CODES));
  assert.deepEqual([...specs.ASK_OPTIONAL_FIELDS], ['metadata']);
  assert.deepEqual({ ...specs.ASK_METADATA }, { maxBytes: 2048, maxDepth: 4, maxKeys: 32 });
  assert.equal(specs.ASK_ANSWER_FIELDS.length, 8);
  assert.equal(specs.ASK_ANSWER_FIELDS[7], 'freeText');
  assert.deepEqual({ ...specs.ASK_FREE_TEXT }, { maxChars: 1000 });
  assert.equal(specs.OTHER_VALUE, '__other__');
  assert.deepEqual({ ...specs.OTHER_ROW }, {
    kind: 'other', label: 'Other', displayLabel: 'Other', value: '__other__', freeText: true, recommended: false,
  });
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
    'agent.ask',
  ]);
  assert.deepEqual([...specs.AGUI_CLIENT_EVENTS], [
    'STATE_SNAPSHOT', 'STATE_DELTA', 'MESSAGES_SNAPSHOT', 'MESSAGES_DELTA', 'CUSTOM',
  ]);
  assert.deepEqual([...specs.AGUI_CUSTOM_NAMES], ['on_interrupt', 'on_answer']);
  assert.equal(specs.STORAGE_ERRORS.EPOCH_FENCED, 'E_STORAGE_EPOCH_FENCED');
  assert.equal(specs.SKILL_ERRORS.E_SKILL_NO_LIFT, 'E_SKILL_NO_LIFT');
  assert.equal(specs.REVIEW_ERRORS.SELF_REVIEW, 'E_REVIEW_SELF_REVIEW');
  for (const key of ['CAPABILITIES', 'TASK_KINDS', 'STORAGE_METHODS', 'STORAGE_ERRORS', 'ASK_FIELDS',
    'ASK_ERRORS', 'ASK_ERROR_CODES', 'ASK_FREE_TEXT', 'ASK_OPTIONAL_FIELDS', 'ASK_METADATA', 'OTHER_ROW', 'BEHAVIOR_FORBIDDEN_FIELDS', 'SKILL_GATE_ORDER',
    'SKILL_RELEASE_GATE_ORDER', 'JUDGE_ERRORS', 'VERDICT_STATUSES', 'DECISIONS']) {
    assert.equal(Object.isFrozen((specs as Record<string, unknown>)[key]), true, `${key} must be frozen`);
  }
});

test('specs type declarations cover StoragePort and pure validators without I/O', () => {
  const dts = readFileSync(fileURLToPath(new URL('../dist/index.d.ts', import.meta.url)), 'utf8');
  for (const method of specs.STORAGE_METHODS) {
    assert.match(dts, new RegExp(`\\b${method}\\b`));
  }
  for (const fn of ['freeTextProblem', 'askMetadataProblem', 'presentationRows', 'presentationDigest', 'canonicalAskJson']) {
    assert.match(dts, new RegExp(`\\bfunction ${fn}\\b`));
  }
  const source = readFileSync(fileURLToPath(new URL('../dist/index.js', import.meta.url)), 'utf8');
  assert.equal(/(?:^|\n)\s*import\s/.test(source), false, 'specs must stay import-free');
  assert.equal(/process\.env/.test(source), false, 'specs must not read the environment');
});

test('freeTextProblem enforces the closed free-text reasons and bounds', () => {
  assert.equal(specs.freeTextProblem(42), 'not-a-string');
  assert.equal(specs.freeTextProblem('   \n\t'), 'empty');
  assert.equal(specs.freeTextProblem('a'.repeat(1000)), null);
  assert.equal(specs.freeTextProblem('😀'.repeat(1000)), null, 'length counts code points');
  assert.equal(specs.freeTextProblem('a'.repeat(1001)), 'too-long');
  assert.equal(specs.freeTextProblem('a\u0000b'), 'control-char');
  assert.equal(specs.freeTextProblem('\u007f'), 'control-char');
  assert.equal(specs.freeTextProblem('a\tb\nc'), null, 'tab and newline are allowed');
  assert.equal(specs.freeTextProblem(`${'a'.repeat(1001)}\u0001`), 'too-long', 'length precedes characters');
  assert.equal(specs.freeTextProblem('abcd', 3), 'too-long');
  assert.equal(specs.freeTextProblem('abc', 3), null);
  assert.throws(() => specs.freeTextProblem('x', 0), TypeError);
  assert.throws(() => specs.freeTextProblem('x', 1.5), TypeError);
  assert.throws(() => specs.freeTextProblem('x', '5' as never), TypeError);
});

test('presentationRows appends one derived Other row and presentationDigest uses a caller hash', () => {
  assert.throws(() => specs.presentationRows(null as never), TypeError);
  assert.throws(() => specs.presentationRows('envelope' as never), TypeError);
  assert.throws(() => specs.presentationRows({ options: 'none' } as never), TypeError);
  const options = [
    { label: 'US', value: 'us', description: 'United States' },
    { label: 'CN', value: 'cn', recommended: true, header: 'CN' },
  ];
  const envelope = { options };
  const rows = specs.presentationRows(envelope);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    kind: 'option', label: 'US', displayLabel: 'US', value: 'us', recommended: false,
    description: 'United States',
  });
  assert.deepEqual(rows[1], {
    kind: 'option', label: 'CN', displayLabel: 'CN (Recommended)', value: 'cn', recommended: true, header: 'CN',
  });
  assert.equal(rows[2], specs.OTHER_ROW);
  assert.equal(Object.isFrozen(rows), true);
  assert.equal(Object.isFrozen(rows[0]), true);
  assert.equal(options.length, 2, 'stored options are never mutated or extended');
  assert.equal(specs.presentationRows({ options: [] }).length, 1, 'Other is derived even for an empty list');
  assert.equal(specs.presentationDigest(envelope, (value) => specs.canonicalAskJson(value)),
    specs.canonicalAskJson(rows));
  assert.throws(() => specs.presentationDigest(envelope, null as never), TypeError);
  assert.equal(specs.canonicalAskJson(null), 'null');
  assert.equal(specs.canonicalAskJson('x'), '"x"');
  assert.equal(specs.canonicalAskJson({ b: 1, a: [2, null] }), '{"a":[2,null],"b":1}');
});

test('askMetadataProblem keeps the carrier a bounded JSON object', () => {
  assert.equal(specs.askMetadataProblem(null), 'not-an-object');
  assert.equal(specs.askMetadataProblem([]), 'not-an-object');
  assert.equal(specs.askMetadataProblem('text'), 'not-an-object');
  assert.equal(specs.askMetadataProblem(7), 'not-an-object');
  assert.equal(specs.askMetadataProblem({}), null);
  assert.equal(specs.askMetadataProblem({ traceId: 't-1', attempt: 2, ok: true, nested: { a: [1, 'b', null] } }), null);
  assert.equal(specs.askMetadataProblem({ '': 1 }), 'empty-key');
  assert.equal(specs.askMetadataProblem({ outer: { inner: { '': 1 } } }), 'empty-key');
  const wide: Record<string, number> = {};
  for (let i = 0; i < 32; i += 1) wide[`k${i}`] = i;
  assert.equal(specs.askMetadataProblem(wide), null);
  wide.k32 = 32;
  assert.equal(specs.askMetadataProblem(wide), 'too-many-keys');
  assert.equal(specs.askMetadataProblem({ fn: () => 1 }), 'not-json');
  assert.equal(specs.askMetadataProblem({ missing: undefined }), 'not-json');
  assert.equal(specs.askMetadataProblem({ big: 1n }), 'not-json');
  assert.equal(specs.askMetadataProblem({ nan: Number.NaN }), 'not-json');
  assert.equal(specs.askMetadataProblem({ list: [1, () => 2] }), 'not-json');
  assert.equal(specs.askMetadataProblem({ a: { b: { c: { d: { e: { f: 1 } } } } } }), 'too-deep');
  assert.equal(specs.askMetadataProblem({ a: { b: { c: { d: { e: 1 } } } } }), null);
  assert.equal(specs.askMetadataProblem({ text: 'x'.repeat(2048) }), 'too-large');
  assert.equal(specs.askMetadataProblem({ text: 'é'.repeat(1020) }), 'too-large', 'the bound counts UTF-8 bytes');
  assert.equal(specs.askMetadataProblem({ text: 'x'.repeat(2000) }), null);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.equal(specs.askMetadataProblem(cyclic), 'too-deep');
});
