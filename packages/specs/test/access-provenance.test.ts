import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as specs from '../dist/index.js';

const hash = (canonicalJson: string): string => `sha256:${createHash('sha256').update(canonicalJson).digest('hex')}`;

const SUBJECT = Object.freeze({ type: 'user', id: 'alice', roles: ['support'], attributes: { dept: 'cs' } });
const MAPPINGS = Object.freeze({
  id: 'mapping-p1',
  revision: 1,
  mappingsDigest: 'sha256:pmap',
  policiesDigest: 'sha256:ppol',
  assignmentsDigest: 'sha256:pasg',
});

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof specs.AccessError);
    assert.equal((error as specs.AccessError).code, code);
    return true;
  });
}

const allowAll = (): specs.AccessDecision => ({ effect: 'permit' });

test('parameter provenance vocabularies and errors are closed', () => {
  assert.deepEqual([...specs.PARAMETER_GROUNDING_RULES], [
    'user_literal', 'user_goal', 'previous_read_output', 'operational_default',
  ]);
  assert.deepEqual([...specs.PARAMETER_PROVENANCE_FAILURES], [
    'missing_argument', 'unsupported_value', 'literal_mismatch', 'goal_mismatch',
    'read_mismatch', 'default_missing', 'default_mismatch', 'unknown_parameter',
  ]);
  assert.equal(specs.ACCESS_ERRORS.PROVENANCE_MISMATCH, 'E_ACCESS_PROVENANCE_MISMATCH');
  assert.equal(specs.ACCESS_ERRORS.PROVENANCE_UNKNOWN_PARAMETER, 'E_ACCESS_PROVENANCE_UNKNOWN_PARAMETER');
  assert.deepEqual([...specs.ACCESS_DENIAL_STAGES], ['pre-workflow', 'selection', 'invocation', 'release']);
});

test('catalog normalizes, sorts, freezes and serializes parameter metadata', () => {
  const catalog: specs.AccessItem[] = [
    {
      id: 'search',
      kind: 'tool',
      description: 'Search docs',
      effects: ['read'],
      parameters: [
        { name: 'query', authoritySensitive: true, groundingRule: 'user_literal', semanticRole: 'reviewed:query' },
        { name: 'limit', authoritySensitive: false, groundingRule: 'operational_default', defaultValue: 5 },
        { name: 'cursor', authoritySensitive: true, groundingRule: 'previous_read_output' },
      ],
    },
    { id: 'plain', kind: 'tool' },
  ];
  const view = specs.projectAccess({
    subject: SUBJECT, catalog, mappings: MAPPINGS, decide: allowAll,
  }, hash);
  const search = view.visibleItems.find((item) => item.id === 'search');
  const plain = view.visibleItems.find((item) => item.id === 'plain');
  assert.ok(search && plain);
  assert.deepEqual(search.parameters, [
    { name: 'cursor', authoritySensitive: true, groundingRule: 'previous_read_output' },
    { name: 'limit', authoritySensitive: false, groundingRule: 'operational_default', defaultValue: 5 },
    { name: 'query', authoritySensitive: true, groundingRule: 'user_literal', semanticRole: 'reviewed:query' },
  ]);
  assert.ok(Object.isFrozen(search.parameters));
  assert.ok(Object.isFrozen(search.parameters![0]));
  assert.equal(Object.hasOwn(plain, 'parameters'), false);
  const prompt = specs.visiblePrompt(view);
  assert.match(prompt, /- tool:search — "Search docs" effects=read params=cursor:previous_read_output:sensitive,limit:operational_default,query:user_literal:sensitive/);
  assert.match(prompt, /- tool:plain\n/);
  const searchItem = catalog[0]!;
  const plainItem = catalog[1]!;
  const reordered = specs.projectAccess({
    subject: SUBJECT,
    catalog: [plainItem, { ...searchItem, parameters: [...(searchItem.parameters ?? [])].reverse() }],
    mappings: MAPPINGS,
    decide: allowAll,
  }, hash);
  assert.equal(reordered.catalogDigest, view.catalogDigest);
});

test('malformed parameter metadata in a catalog is rejected', () => {
  const cases: unknown[] = [
    {},
    [null],
    [{ name: '', authoritySensitive: true, groundingRule: 'user_literal' }],
    [{ name: 5, authoritySensitive: true, groundingRule: 'user_literal' }],
    [{ name: 'q', authoritySensitive: 'yes', groundingRule: 'user_literal' }],
    [{ name: 'q', authoritySensitive: true, groundingRule: 'magic' }],
    [{ name: 'q', authoritySensitive: false, groundingRule: 'user_literal', semanticRole: '' }],
    [{ name: 'q', authoritySensitive: false, groundingRule: 'user_literal', semanticRole: 5 }],
    [{ name: 'q', authoritySensitive: false, groundingRule: 'user_literal', defaultValue: 1 }],
    [{ name: 'q', authoritySensitive: false, groundingRule: 'operational_default', defaultValue: Number.NaN }],
    [{ name: 'q', authoritySensitive: false, groundingRule: 'operational_default', defaultValue: null }],
    [{ name: 'q', authoritySensitive: false, groundingRule: 'operational_default', defaultValue: {} }],
    [{ name: 'q', authoritySensitive: false, groundingRule: 'operational_default', unknown: true }],
    [
      { name: 'q', authoritySensitive: false, groundingRule: 'user_goal' },
      { name: 'q', authoritySensitive: true, groundingRule: 'user_literal' },
    ],
  ];
  for (const parameters of cases) {
    expectCode(() => specs.projectAccess({
      subject: SUBJECT,
      catalog: [{ id: 'bad', kind: 'tool', parameters }] as unknown as specs.AccessItem[],
      mappings: MAPPINGS,
      decide: allowAll,
    }, hash), 'E_ACCESS_INVALID');
  }
});

test('checkParameterProvenance validates its inputs', () => {
  const item = { id: 'tool', kind: 'tool', parameters: [] };
  const check = (rawItem: unknown, args: unknown, evidence: unknown): unknown =>
    specs.checkParameterProvenance(
      rawItem as specs.AccessItem,
      args as Record<string, unknown>,
      evidence as specs.ParameterProvenanceEvidence,
    );
  expectCode(() => check(null, {}, {}), 'E_ACCESS_INVALID');
  expectCode(() => check(item, null, {}), 'E_ACCESS_INVALID');
  expectCode(() => check(item, [], {}), 'E_ACCESS_INVALID');
  expectCode(() => check(item, {}, null), 'E_ACCESS_INVALID');
  expectCode(() => check({ ...item, parameters: {} }, {}, {}), 'E_ACCESS_INVALID');
  expectCode(() => check(item, {}, { extra: true }), 'E_ACCESS_INVALID');
  expectCode(() => check(item, {}, { userLiterals: 'alpha' }), 'E_ACCESS_INVALID');
  expectCode(() => check(item, {}, { userLiterals: [5] }), 'E_ACCESS_INVALID');
  expectCode(() => check(item, {}, { userLiterals: [''] }), 'E_ACCESS_INVALID');
  expectCode(() => check(item, {}, { goal: 5 }), 'E_ACCESS_INVALID');
  expectCode(() => check(item, {}, { readValues: 'read' }), 'E_ACCESS_INVALID');
  expectCode(() => check(item, {}, { readValues: [null] }), 'E_ACCESS_INVALID');
  expectCode(() => check(item, {}, { readValues: [''] }), 'E_ACCESS_INVALID');
});

test('checkParameterProvenance admits grounded literals, goals, reads and operational defaults', () => {
  const item: specs.AccessItem = {
    id: 'op',
    kind: 'tool',
    parameters: [
      { name: 'lit', authoritySensitive: true, groundingRule: 'user_literal' },
      { name: 'goal', authoritySensitive: false, groundingRule: 'user_goal' },
      { name: 'read', authoritySensitive: true, groundingRule: 'previous_read_output' },
      { name: 'def', authoritySensitive: false, groundingRule: 'operational_default', defaultValue: 7 },
    ],
  };
  const evidence = {
    userLiterals: ['alpha', 'beta'],
    goal: 'Book a table in New   York for alpha',
    readValues: ['r-1', 'r-2'],
  };
  const ok = specs.checkParameterProvenance(item, {
    lit: 'alpha', goal: 'new york', read: 'r-1', def: 7,
  }, evidence);
  assert.equal(ok.ok, true);
  assert.equal(ok.checked, 4);
  assert.equal(ok.sensitiveChecked, 2);
  assert.deepEqual(ok.failures, []);
  assert.ok(Object.isFrozen(ok) && Object.isFrozen(ok.failures));

  const arrays = specs.checkParameterProvenance(item, {
    lit: ['alpha', 'beta'], goal: ['book', 'YORK'], read: ['r-1', 'r-2'],
  }, evidence);
  assert.equal(arrays.ok, true);
  assert.equal(arrays.checked, 4);

  const legacy = specs.checkParameterProvenance({ id: 'legacy', kind: 'tool' }, { anything: 'goes' }, {});
  assert.deepEqual(legacy, { ok: true, checked: 0, sensitiveChecked: 0, failures: [] });

  const empty = specs.checkParameterProvenance({ id: 'empty', kind: 'tool', parameters: [] }, {}, {});
  assert.deepEqual(empty, { ok: true, checked: 0, sensitiveChecked: 0, failures: [] });
});

test('checkParameterProvenance reports each closed failure reason', () => {
  const item: specs.AccessItem = {
    id: 'op',
    kind: 'tool',
    parameters: [
      { name: 'lit', authoritySensitive: true, groundingRule: 'user_literal' },
      { name: 'goal', authoritySensitive: false, groundingRule: 'user_goal' },
      { name: 'read', authoritySensitive: true, groundingRule: 'previous_read_output' },
      { name: 'def', authoritySensitive: false, groundingRule: 'operational_default', defaultValue: 7 },
      { name: 'bare', authoritySensitive: false, groundingRule: 'operational_default' },
    ],
  };
  const evidence = {
    userLiterals: ['alpha'],
    goal: 'book a table in Paris',
    readValues: ['r-1'],
  };
  const missing = specs.checkParameterProvenance(item, { goal: 'Paris' }, evidence);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.failures, [
    { parameter: 'lit', reason: 'missing_argument', authoritySensitive: true },
    { parameter: 'read', reason: 'missing_argument', authoritySensitive: true },
  ]);

  const mismatched = specs.checkParameterProvenance(item, {
    lit: 'gamma', goal: 'Berlin', read: 'r-2', def: 8, bare: 1, extra: 'x',
  }, evidence);
  assert.equal(mismatched.ok, false);
  assert.deepEqual(mismatched.failures, [
    { parameter: 'lit', reason: 'literal_mismatch', authoritySensitive: true },
    { parameter: 'goal', reason: 'goal_mismatch', authoritySensitive: false },
    { parameter: 'read', reason: 'read_mismatch', authoritySensitive: true },
    { parameter: 'def', reason: 'default_mismatch', authoritySensitive: false },
    { parameter: 'bare', reason: 'default_missing', authoritySensitive: false },
    { parameter: 'extra', reason: 'unknown_parameter', authoritySensitive: false },
  ]);

  const unsupported = specs.checkParameterProvenance(item, {
    lit: 5, goal: true, read: null, def: '7', bare: [],
  }, evidence);
  assert.deepEqual(unsupported.failures.map((entry) => `${entry.parameter}:${entry.reason}`), [
    'lit:unsupported_value',
    'goal:unsupported_value',
    'read:unsupported_value',
    'def:default_mismatch',
    'bare:default_missing',
  ]);

  for (const args of [
    { lit: [] },
    { lit: ['alpha', 5] },
    { goal: '' },
    { goal: '   ', read: 'r-1' },
    { read: ['r-1', 7] },
    { def: 7, bare: [] },
  ]) {
    const verdict = specs.checkParameterProvenance(item, args, evidence);
    assert.equal(verdict.ok, false, JSON.stringify(args));
  }
  const noGoal = specs.checkParameterProvenance({
    id: 'g', kind: 'tool', parameters: [{ name: 'city', authoritySensitive: true, groundingRule: 'user_goal' }],
  }, { city: 'Paris' }, {});
  assert.deepEqual(noGoal.failures, [{ parameter: 'city', reason: 'goal_mismatch', authoritySensitive: true }]);
  const emptyUnknown = specs.checkParameterProvenance(
    { id: 'e', kind: 'tool', parameters: [] }, { stray: 1 }, {},
  );
  assert.deepEqual(emptyUnknown.failures, [{ parameter: 'stray', reason: 'unknown_parameter', authoritySensitive: false }]);
});
