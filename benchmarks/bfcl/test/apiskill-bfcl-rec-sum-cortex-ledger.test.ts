import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM, BFCL_CORTEX_LEDGER_LIMIT,
  BFCL_CORTEX_LEDGER_STATUS, createBfclCortexRecSumLedger, cortexLedgerAlgorithmFrom,
} from '../dist/index.js';

function emptyStore(): { memory: string } {
  return { memory: '' };
}

test('cortex rec-sum ledger validates its options and rejects unknown algorithm fields', () => {
  const store = emptyStore();
  assert.throws(() => createBfclCortexRecSumLedger(null as never), /store object/);
  assert.throws(() => createBfclCortexRecSumLedger({ store: {} } as never), /memory string/);
  assert.throws(() => createBfclCortexRecSumLedger({ store, limit: 10 }), /limit/);
  assert.throws(() => createBfclCortexRecSumLedger({ store, limit: 1.5 }), /limit/);
  assert.throws(() => createBfclCortexRecSumLedger({ store, writeThreshold: Number.NaN }), /writeThreshold/);
  assert.throws(() => createBfclCortexRecSumLedger({ store, retrievalThreshold: 'x' as never }), /retrievalThreshold/);
  assert.throws(() => createBfclCortexRecSumLedger({ store, now: 4 as never }), /now/);
  assert.throws(
    () => createBfclCortexRecSumLedger({ store, algorithm: { nope: () => 1 } as never }),
    /unknown field/,
  );
  assert.throws(
    () => createBfclCortexRecSumLedger({ store, algorithm: { projectAtoms: 1 } as never }),
    /projectAtoms must be a function/,
  );
  assert.throws(() => cortexLedgerAlgorithmFrom(null as never), /cortex module/);
  assert.throws(() => cortexLedgerAlgorithmFrom({ decideWrite: 3 } as never), /decideWrite must be a function/);
});

test('cortex rec-sum ledger records verbatim messages once and keeps a fact table', () => {
  let clock = 1000;
  const store = emptyStore();
  const ledger = createBfclCortexRecSumLedger({ store, now: () => (clock += 1) });
  ledger.absorb('   ');
  ledger.absorb(42 as never);
  ledger.absorb('Hello');
  ledger.absorb('My name is Alice.');
  ledger.absorb('My name is Alice.', 'assistant');
  assert.equal(ledger.stats().entries, 2);
  assert.equal(ledger.stats().duplicates, 1);
  assert.equal(ledger.stats().refused, 1);
  assert.equal(ledger.stats().droppedWrites, 0);
  assert.equal(ledger.stats().facts, 1);
  assert.match(store.memory, /CURRENT FACTS:/);
  assert.match(store.memory, /- name: Alice/);
  assert.match(store.memory, /QUOTES:/);
  assert.match(store.memory, /- My name is Alice\./);
  assert.ok(store.memory.length <= BFCL_CORTEX_LEDGER_LIMIT);
});

test('cortex rec-sum ledger resolves contradictory facts to the newest value', () => {
  let clock = 1000;
  const store = emptyStore();
  const ledger = createBfclCortexRecSumLedger({ store, now: () => (clock += 10) });
  ledger.absorb('My name is Alice and I live in Paris.');
  ledger.absorb('My name is Bob.');
  assert.equal(ledger.stats().contradictions, 1);
  assert.match(store.memory, /- name: Bob/);
  assert.doesNotMatch(store.memory, /- name: Alice/);
  assert.match(store.memory, /- location: Paris/);
  assert.ok(ledger.stats().facts >= 2);
});

test('cortex rec-sum ledger answers memory_retrieve with a query-conditioned view within budget', () => {
  let clock = 1000;
  const store = emptyStore();
  const ledger = createBfclCortexRecSumLedger({ store, now: () => (clock += 1), limit: 400 });
  ledger.absorb('I have a meeting with the dentist on Tuesday morning at nine.');
  ledger.absorb('My favourite colour is turquoise and my cat is called Mochi.');
  ledger.absorb('I will travel to Kyoto in October for the conference.');
  ledger.absorb('Which city will the user visit for the conference?');
  const retrieved = ledger.handle('memory_retrieve()');
  assert.equal(typeof retrieved, 'string');
  assert.ok((retrieved as string).length <= 400);
  assert.match(retrieved as string, /Kyoto/);
  assert.equal(ledger.stats().retrieves, 1);
  const append = ledger.handle('memory_append("x")');
  assert.ok(append !== null && (append as string).includes(BFCL_CORTEX_LEDGER_STATUS));
  assert.equal(ledger.handle('core_memory_add(key="k")'), null);
  assert.equal(ledger.handle('not a call string'), null);
  ledger.query('dentist appointment');
  assert.match(ledger.memory(), /dentist/);
  ledger.query('Kyoto');
  assert.match(ledger.memory(), /Kyoto/);
  assert.ok(ledger.memory().length <= 400);
});

test('cortex rec-sum ledger uses an injected algorithm for every decision point', () => {
  const calls: string[] = [];
  const algorithm = {
    projectAtoms: (source: string, texts: readonly string[]) => {
      calls.push('projectAtoms');
      return BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.projectAtoms(source, texts);
    },
    decideWrite: (memory: Parameters<typeof BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.decideWrite>[0]) => {
      calls.push(`decideWrite:${memory.content}`);
      return { write: true, value: 1, reason: 'high-value' };
    },
    resolveContradiction: (facts: Parameters<typeof BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.resolveContradiction>[0]) => {
      calls.push('resolveContradiction');
      return BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.resolveContradiction(facts);
    },
    currentFacts: (facts: Parameters<typeof BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.currentFacts>[0], at?: number) => {
      calls.push('currentFacts');
      return BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.currentFacts(facts, at);
    },
    decideRetrieval: (
      candidates: Parameters<typeof BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.decideRetrieval>[0],
      valueFn: Parameters<typeof BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.decideRetrieval>[1],
    ) => {
      calls.push('decideRetrieval');
      if (candidates[0]) {
        valueFn(candidates[0]);
        valueFn(candidates[0], 'context');
      }
      return BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.decideRetrieval(candidates, () => 1, 0, 'q');
    },
  };
  const store = emptyStore();
  const ledger = createBfclCortexRecSumLedger({ store, now: () => 1, algorithm });
  ledger.absorb('My name is Alice.');
  ledger.absorb('My name is Bob.');
  ledger.handle('memory_retrieve()');
  assert.ok(calls.filter((name) => name === 'projectAtoms').length === 2);
  assert.ok(calls.some((name) => name.startsWith('decideWrite:My name is Alice.')));
  assert.ok(calls.includes('resolveContradiction'));
  assert.ok(calls.includes('currentFacts'));
  assert.ok(calls.includes('decideRetrieval'));
  assert.match(store.memory, /- name: Bob/);
});

test('cortexLedgerAlgorithmFrom maps a linked cortex-core module', () => {
  assert.deepEqual(cortexLedgerAlgorithmFrom({}), {});
  const mapped = cortexLedgerAlgorithmFrom({
    projectAtoms: (source: string, texts: readonly string[]) => BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.projectAtoms(source, texts),
    decideWrite: (memory: never, valueFn: never, threshold: number) =>
      BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.decideWrite(memory, valueFn, threshold),
    resolveContradiction: (facts: never) => BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.resolveContradiction(facts),
    currentFacts: (facts: never, at?: number) => BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.currentFacts(facts, at),
    decideRetrieval: (candidates: never, valueFn: never, threshold: number, query?: string) =>
      BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.decideRetrieval(candidates, valueFn, threshold, query),
  });
  assert.deepEqual(Object.keys(mapped).sort(), [
    'currentFacts', 'decideRetrieval', 'decideWrite', 'projectAtoms', 'resolveContradiction',
  ]);
  const store = emptyStore();
  const ledger = createBfclCortexRecSumLedger({ store, now: () => 1, algorithm: mapped });
  ledger.absorb('I live in Lisbon.');
  assert.match(store.memory, /- location: Lisbon/);
  const retrieved = ledger.handle('memory_retrieve()');
  assert.match(retrieved as string, /Lisbon/);
});

test('builtin cortex algorithm enforces its refusals, temporal window and thresholds', () => {
  const builtin = BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM;
  const projection = builtin.projectAtoms('Hello world', ['missing phrase', 42 as never, 'Hello world']);
  assert.equal(projection.atoms.length, 1);
  assert.deepEqual(projection.refused, ['unattested', 'empty']);
  assert.throws(() => builtin.resolveContradiction([]), /at least one fact/);
  const base = {
    id: 'f1', subject: 'user', predicate: 'name', object: 'Alice',
    validFrom: 10, validUntil: 50, systemFrom: 10, systemUntil: 50,
    source: 'user', sourceTrust: 0.9, confidence: 0.9,
  };
  assert.equal(builtin.currentFacts([base], 100, Infinity).length, 0);
  assert.equal(builtin.currentFacts([base], 20, Infinity).length, 0);
  assert.equal(builtin.currentFacts([base], 20, 100).length, 0);
  const open = { ...base, validUntil: Infinity, systemUntil: Infinity };
  assert.equal(builtin.currentFacts([open], 20, Infinity).length, 1);
  assert.equal(builtin.currentFacts([open], 5, Infinity).length, 0);
  const memory = {
    id: 'm1', content: 'c', value: 0.5, confidence: 0.9, source: 'user',
    sourceTrust: 0.9, type: 'semantic' as const, tags: [], createdAt: 1,
    lastAccessedAt: 1, stability: 1, difficulty: 5, reads: 0,
  };
  assert.equal(builtin.decideWrite(memory, () => 0.9, 0.5).write, true);
  assert.equal(builtin.decideWrite(memory, () => 0.1, 0.5).write, false);
  assert.equal(builtin.decideRetrieval([memory], () => 0.9, 0.5).retrieve, true);
  assert.equal(builtin.decideRetrieval([memory], () => 0.1, 0.5).retrieve, false);
  assert.throws(() => createBfclCortexRecSumLedger({
    store: emptyStore(), algorithm: 5 as never,
  }), /algorithm must be an object/);
});

test('cortex rec-sum ledger covers blank lines, duplicate facts and a rewinding clock', () => {
  const store = emptyStore();
  const ledger = createBfclCortexRecSumLedger({ store });
  ledger.absorb('First line.\n\nSecond line.\n');
  assert.match(store.memory, /First line\./);
  ledger.absorb('My name is Alice and I am called Alice.');
  assert.equal(ledger.stats().facts, 1);
  ledger.absorb('My name is  .');
  ledger.absorb('Please note my name is  .');
  assert.equal(ledger.stats().facts, 1);
  ledger.absorb('my car is red');
  assert.match(store.memory, /- car: red/);

  const rewinding: number[] = [100, 100, 100, 50, 50, 100, 100];
  let index = 0;
  const rewoundStore = emptyStore();
  const rewound = createBfclCortexRecSumLedger({
    store: rewoundStore, now: () => rewinding[Math.min(index++, rewinding.length - 1)]!,
  });
  rewound.absorb('My name is Alice.');
  rewound.absorb('My name is Bob.');
  assert.ok(rewound.stats().contradictions >= 1);
  assert.match(rewoundStore.memory, /CURRENT FACTS:/);
  assert.match(rewoundStore.memory, /- name: Alice/);
});

test('cortex rec-sum ledger clips oversized facts, handles empty queries and ties', () => {
  const store = emptyStore();
  const ledger = createBfclCortexRecSumLedger({ store, limit: 64 });
  ledger.absorb(`My name is ${'Z'.repeat(80)}.`);
  assert.ok(store.memory.length <= 64);
  assert.match(store.memory, /CURRENT FACTS:/);
  ledger.query('');
  ledger.query('   ');
  ledger.query(null);
  ledger.query('the and of');
  assert.ok(store.memory.length <= 64);

  let clock = 5;
  const tieStore = emptyStore();
  const tied = createBfclCortexRecSumLedger({ store: tieStore, now: () => (clock += 1) });
  tied.absorb('I like tea');
  tied.absorb('I prefer tea');
  tied.absorb('I enjoy tea');
  tied.query('tea');
  assert.match(tieStore.memory, /- I like tea/);

  const sameClockStore = emptyStore();
  const sameClock = createBfclCortexRecSumLedger({ store: sameClockStore, now: () => 5 });
  sameClock.absorb('I like tea');
  sameClock.absorb('I prefer tea');
  sameClock.absorb('I enjoy tea');
  sameClock.query('tea');
  assert.ok(sameClock.memory().includes('QUOTES:'));
});

test('cortex rec-sum ledger tolerates empty algorithms and malformed injected atoms', () => {
  const store = emptyStore();
  const defaults = createBfclCortexRecSumLedger({ store, algorithm: {}, retrievalThreshold: 2 });
  defaults.absorb('My name is Alice.');
  defaults.query('Alice');
  assert.match(store.memory, /- name: Alice/);

  const malformedStore = emptyStore();
  const malformed = createBfclCortexRecSumLedger({
    store: malformedStore,
    now: () => 1,
    algorithm: {
      projectAtoms: () => ({
        atoms: [{ text: 5 as never }, { text: '   ' }, { text: 'My name is Dana.' }],
        refused: [],
      }),
      decideWrite: () => ({ write: true, value: 1, reason: 'forced' }),
    },
  });
  malformed.absorb('My name is Dana.');
  assert.match(malformedStore.memory, /- name: Dana/);
});

test('cortex rec-sum ledger hydrates facts and quotes from a scenario snapshot', () => {
  const store = emptyStore();
  const first = createBfclCortexRecSumLedger({ store, now: () => 1000 });
  first.absorb('My name is Alice.');
  first.absorb('I will travel to Kyoto in October.');
  const snapshot = first.memory();
  const seeded = { memory: snapshot };
  const second = createBfclCortexRecSumLedger({ store: seeded, now: () => 5000 });
  assert.equal(second.stats().entries, 2);
  assert.equal(second.stats().facts, 2);
  const view = second.handle('memory_retrieve()') as string;
  assert.match(view, /- name: Alice/);
  assert.match(view, /Kyoto/);
  second.absorb('My name is Alice.');
  assert.equal(second.stats().duplicates, 1);
  second.absorb('I live in Lisbon.');
  assert.match(seeded.memory, /Lisbon/);
  assert.match(seeded.memory, /Alice/);
});

test('cortex rec-sum ledger ignores malformed snapshot lines while hydrating', () => {
  const seeded = {
    memory: [
      'preamble',
      'CURRENT FACTS:',
      '- name: Alice',
      '- name: Alice',
      '- bad line',
      '- : nope',
      '- age:',
      'QUOTES:',
      '- My name is Alice.',
      '- ',
      '- My name is Alice.',
      '- ',
      'trailing',
    ].join('\n'),
  };
  const ledger = createBfclCortexRecSumLedger({ store: seeded, now: () => 10 });
  assert.equal(ledger.stats().entries, 1);
  assert.equal(ledger.stats().facts, 1);
  assert.match(ledger.memory(), /- name: Alice/);
});
