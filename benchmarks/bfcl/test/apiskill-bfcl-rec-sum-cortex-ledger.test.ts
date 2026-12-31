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
    decideRetrieval: (candidates: Parameters<typeof BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.decideRetrieval>[0]) => {
      calls.push('decideRetrieval');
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
});
