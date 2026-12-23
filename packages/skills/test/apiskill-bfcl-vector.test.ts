import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS,
  BFCL_MEMORY_VECTOR_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH, BFCL_MEMORY_VECTOR_MAX_ARCHIVAL_MEMORY_SIZE,
  BFCL_MEMORY_VECTOR_MAX_CORE_MEMORY_ENTRY_LENGTH, BFCL_MEMORY_VECTOR_MAX_CORE_MEMORY_SIZE,
  BfclVectorStore, MemoryAPI_vector, createBfclWorld, dumpBfclVectorCoreMemory,
} from '../dist/index.js';

const isInput = (error: unknown): boolean =>
  (error as { code?: string }).code === API_SKILL_ERRORS.INPUT;

type EmbedResult = ReadonlyArray<readonly number[]>;
const embedFrom = (table: Record<string, readonly number[]>) =>
  async (texts: readonly string[]): Promise<EmbedResult> => texts.map((text) => {
    const vector = table[text];
    if (vector === undefined) throw new Error(`no scripted embedding for ${text}`);
    return vector;
  });

const VECTORS: Record<string, readonly number[]> = {
  alpha: [1, 0],
  beta: [0, 1],
  'alpha query': [1, 0],
  'beta query': [0, 1],
  neutral: [1, 1],
};

function vectorWorld(embed: (texts: readonly string[]) => Promise<EmbedResult>) {
  return createBfclWorld({ involvedClasses: ['MemoryAPI_vector'], services: { embed } });
}

test('MemoryAPI_vector runs on the default hashed embedder and ranks entries', async () => {
  const world = createBfclWorld({ involvedClasses: ['MemoryAPI_vector'] });
  assert.equal((await world.executeAsync(["core_memory_add(text='Name: Michael.')"]))[0], '{"id": 0}');
  assert.equal((await world.executeAsync(["archival_memory_add(text='Lives in Seattle.')"]))[0], '{"id": 0}');
  assert.equal((await world.executeAsync(['core_memory_retrieve_all()']))[0],
    '{"result": [{"id": 0, "text": "Name: Michael."}]}');
  const retrieved = JSON.parse((await world.executeAsync(["core_memory_retrieve(query='Name', top_k=1)"]))[0]!);
  assert.equal(retrieved.result.length, 1);
  assert.equal(retrieved.result[0].id, 0);
  assert.equal(retrieved.result[0].text, 'Name: Michael.');
  assert.equal(typeof retrieved.result[0].similarity_score, 'number');
  assert.ok(retrieved.result[0].similarity_score > 0);
});

test('MemoryAPI_vector ranks by cosine similarity with id tie-breaks and top_k slicing', async () => {
  const world = vectorWorld(embedFrom(VECTORS));
  assert.deepEqual(await world.executeAsync([
    "core_memory_add(text='alpha')",
    "core_memory_add(text='beta')",
    "core_memory_add(text='neutral')",
  ]), ['{"id": 0}', '{"id": 1}', '{"id": 2}']);
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query')"]))[0],
    '{"result": [{"id": 0, "similarity_score": 1.0, "text": "alpha"}, '
    + '{"id": 2, "similarity_score": 0.7071067811865475, "text": "neutral"}, '
    + '{"id": 1, "similarity_score": 0.0, "text": "beta"}]}');
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=1)"]))[0],
    '{"result": [{"id": 0, "similarity_score": 1.0, "text": "alpha"}]}');
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=0)"]))[0],
    'Error during execution: ');
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=-1)"]))[0],
    'Error during execution: ');
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k='x')"]))[0],
    "Error during execution: '<' not supported between instances of 'int' and 'str'");
  assert.equal((await world.executeAsync(["core_memory_update(1, 'alpha')"]))[0], '{"status": "ID 1 updated."}');
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=2)"]))[0],
    '{"result": [{"id": 0, "similarity_score": 1.0, "text": "alpha"}, '
    + '{"id": 1, "similarity_score": 1.0, "text": "alpha"}]}');
  assert.equal((await world.executeAsync(['core_memory_remove(0)']))[0], '{"status": "ID 0 removed from store."}');
  assert.equal((await world.executeAsync(['core_memory_remove(0)']))[0], '{"error": "ID 0 not present in store."}');
  assert.equal((await world.executeAsync(["core_memory_remove('0')"]))[0], '{"error": "ID 0 not present in store."}');
  assert.equal((await world.executeAsync(['core_memory_clear()']))[0], '{"status": "Memory cleared."}');
  assert.equal((await world.executeAsync(["core_memory_add(text='beta')"]))[0], '{"id": 0}');
});

test('MemoryAPI_vector keeps empty retrieval free and enforces entry ceilings', async () => {
  let calls = 0;
  const counted = async (texts: readonly string[]): Promise<EmbedResult> => {
    calls += 1;
    return texts.map(() => [1, 0]);
  };
  const world = vectorWorld(counted);
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='anything')"]))[0], '{"result": []}');
  assert.equal(calls, 0);
  assert.equal(BFCL_MEMORY_VECTOR_MAX_CORE_MEMORY_SIZE, 7);
  assert.equal(BFCL_MEMORY_VECTOR_MAX_CORE_MEMORY_ENTRY_LENGTH, 300);
  assert.equal(BFCL_MEMORY_VECTOR_MAX_ARCHIVAL_MEMORY_SIZE, 50);
  assert.equal(BFCL_MEMORY_VECTOR_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH, 2000);

  const tooLongCore = 'x'.repeat(301);
  assert.equal((await world.executeAsync([`core_memory_add(text=${JSON.stringify(tooLongCore)})`]))[0],
    '{"error": "Entry length exceeds maximum length of 300 characters."}');
  assert.equal((await world.executeAsync([`core_memory_add(text=${JSON.stringify('😀'.repeat(300))})`]))[0],
    '{"id": 0}');
  assert.equal((await world.executeAsync([`core_memory_update(0, ${JSON.stringify(tooLongCore)})`]))[0],
    '{"error": "Entry length exceeds maximum length of 300 characters."}');
  assert.equal((await world.executeAsync(['core_memory_update(9, \'x\')']))[0],
    '{"error": "ID 9 not present in store."}');
  for (let index = 1; index < 7; index += 1) {
    assert.equal((await world.executeAsync([`core_memory_add(text='entry ${index}')`]))[0],
      `{"id": ${index}}`);
  }
  assert.equal((await world.executeAsync(["core_memory_add(text='overflow')"]))[0],
    '{"error": "Memory size exceeds maximum size of 7 entries."}');

  const tooLongArchival = 'y'.repeat(2001);
  assert.equal((await world.executeAsync([`archival_memory_add(text=${JSON.stringify(tooLongArchival)})`]))[0],
    '{"error": "Entry length exceeds maximum length of 2000 characters."}');
  assert.equal((await world.executeAsync([`archival_memory_add(text=${JSON.stringify('y'.repeat(2000))})`]))[0],
    '{"id": 0}');
  for (let index = 1; index < 50; index += 1) {
    assert.equal((await world.executeAsync([`archival_memory_add(text='entry ${index}')`]))[0],
      `{"id": ${index}}`);
  }
  assert.equal((await world.executeAsync(["archival_memory_add(text='overflow')"]))[0],
    '{"error": "Memory size exceeds maximum size of 50 entries."}');
  assert.equal((await world.executeAsync(['archival_memory_update(0, \'short\')']))[0],
    '{"status": "ID 0 updated."}');
  assert.equal((await world.executeAsync(['archival_memory_update(99, \'short\')']))[0],
    '{"error": "ID 99 not present in store."}');
  assert.equal((await world.executeAsync(['archival_memory_remove(0)']))[0],
    '{"status": "ID 0 removed from store."}');
  assert.equal((await world.executeAsync(['archival_memory_clear()']))[0], '{"status": "Memory cleared."}');
  assert.equal((await world.executeAsync(['archival_memory_retrieve_all()']))[0], '{"result": []}');
  assert.equal((await world.executeAsync(['archival_memory_retrieve(\'q\')']))[0], '{"result": []}');
  assert.equal((await world.executeAsync(['archival_memory_add(text=\'alpha\')']))[0], '{"id": 0}');
  assert.equal((await world.executeAsync(['archival_memory_retrieve(\'alpha query\')']))[0],
    '{"result": [{"id": 0, "similarity_score": 1.0, "text": "alpha"}]}');
});

test('MemoryAPI_vector loads and exports upstream snapshots', async () => {
  const world = createBfclWorld({
    involvedClasses: ['MemoryAPI_vector'],
    initialConfig: {
      MemoryAPI_vector: {
        core_memory: { next_id: 5, store: { 2: 'old alpha', 4: 'old beta' } },
        archival_memory: { next_id: 1, store: {} },
      },
    },
    services: { embed: embedFrom({ ...VECTORS, 'old alpha': [1, 0], 'old beta': [0, 1], 'fresh': [1, 0], 'alpha query': [1, 0] }) },
  });
  assert.equal((await world.executeAsync(['core_memory_retrieve_all()']))[0],
    '{"result": [{"id": 2, "text": "old alpha"}, {"id": 4, "text": "old beta"}]}');
  assert.equal((await world.executeAsync(["core_memory_add(text='fresh')"]))[0], '{"id": 5}');
  const state = world.instances.MemoryAPI_vector as unknown as {
    _exportMemoryState(): { core_memory: { next_id: number; store: Record<string, string> } };
  };
  assert.deepEqual(state._exportMemoryState().core_memory, {
    next_id: 6, store: { 2: 'old alpha', 4: 'old beta', 5: 'fresh' },
  });

  const api = new MemoryAPI_vector();
  api._loadScenario({ core_memory: 'not-a-store', archival_memory: { next_id: -1, store: 'nope' } }, false);
  assert.equal(api.core_memory.export().next_id, 0);
  assert.equal(api.core_memory.export().store['0'], undefined);
  api._loadScenario({ core_memory: { next_id: 3, store: { a: 'x', 1: 'ok' } } }, false);
  assert.deepEqual(api.core_memory.export(), { next_id: 3, store: { 1: 'ok' } });
  api._configureServices({});
  assert.equal(api.core_memory.max_size, BFCL_MEMORY_VECTOR_MAX_CORE_MEMORY_SIZE);
  assert.equal(api.archival_memory.max_entry_length, BFCL_MEMORY_VECTOR_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH);
  const store = new BfclVectorStore(2, 4, embedFrom(VECTORS));
  store.loadFromSnapshot(null);
  assert.equal(store.export().next_id, 0);
});

test('MemoryAPI_vector surfaces embedding service failures and dimension mismatches', async () => {
  const empty = async (): Promise<EmbedResult> => [[]];
  const worldEmpty = vectorWorld(empty);
  assert.equal((await worldEmpty.executeAsync(["core_memory_add(text='a')"]))[0],
    'Error during execution: embedding service returned no vector');

  const world = vectorWorld(embedFrom(VECTORS));
  await world.executeAsync(["core_memory_add(text='alpha')"]);
  assert.equal((await world.executeAsync(["core_memory_add(text='unknown')"]))[0],
    'Error during execution: no scripted embedding for unknown');

  const short = async (): Promise<EmbedResult> => [[1, 0]];
  const mismatch = createBfclWorld({
    involvedClasses: ['MemoryAPI_vector'],
    initialConfig: {
      MemoryAPI_vector: { core_memory: { next_id: 2, store: { 0: 'a', 1: 'b' } }, archival_memory: { next_id: 0, store: {} } },
    },
    services: { embed: short },
  });
  assert.equal((await mismatch.executeAsync(["core_memory_retrieve(query='q')"]))[0],
    'Error during execution: embedding service returned a wrong number of vectors');

  const dims = createBfclWorld({
    involvedClasses: ['MemoryAPI_vector'],
    initialConfig: {
      MemoryAPI_vector: { core_memory: { next_id: 1, store: { 0: 'a' } }, archival_memory: { next_id: 0, store: {} } },
    },
    services: {
      embed: async (texts: readonly string[]) => texts.map((text: string) => (text === 'a' ? [1, 0] : [1, 0, 0])),
    },
  });
  assert.equal((await dims.executeAsync(["core_memory_retrieve(query='q')"]))[0],
    'Error during execution: embedding dimensions must match');

  const rejecting = vectorWorld(async () => { throw new Error('embed service down'); });
  assert.equal((await rejecting.executeAsync(["core_memory_add(text='a')"]))[0],
    'Error during execution: embed service down');
  const throwing = vectorWorld(async () => { throw 'plain failure'; });
  assert.equal((await throwing.executeAsync(["core_memory_add(text='a')"]))[0],
    'Error during execution: plain failure');
});

test('BfclWorld validates services and routes asynchronous classes through executeAsync', async () => {
  const world = createBfclWorld({ involvedClasses: ['MemoryAPI_vector'] });
  assert.throws(() => world.execute(["core_memory_add(text='x')"]), isInput);
  await assert.rejects(world.executeAsync('not-an-array'), isInput);
  assert.throws(() => createBfclWorld({ involvedClasses: ['MemoryAPI_vector'], services: 5 }), isInput);
  assert.throws(
    () => createBfclWorld({ involvedClasses: ['MemoryAPI_vector'], services: { embed: 5 } }),
    isInput,
  );
  const sync = createBfclWorld({ involvedClasses: ['MathAPI'], services: {} });
  assert.deepEqual(sync.execute(['add(a=1, b=2)']), ['{"result": 3}']);
  assert.deepEqual(await sync.executeAsync(['add(a=2, b=2)']), ['{"result": 4}']);
});

test('MemoryAPI_vector covers cached vectors, zero vectors and malformed ids', async () => {
  const zeroWorld = vectorWorld(embedFrom({ ...VECTORS, zero: [0, 0] }));
  assert.equal((await zeroWorld.executeAsync(["core_memory_add(text='zero')"]))[0], '{"id": 0}');
  assert.equal((await zeroWorld.executeAsync(["core_memory_retrieve(query='zero')"]))[0],
    '{"result": [{"id": 0, "similarity_score": 0.0, "text": "zero"}]}');
  // second retrieve hits the cached-vector path (nothing missing)
  assert.equal((await zeroWorld.executeAsync(["core_memory_retrieve(query='zero')"]))[0],
    '{"result": [{"id": 0, "similarity_score": 0.0, "text": "zero"}]}');
  assert.equal((await zeroWorld.executeAsync(['core_memory_remove(1.5)']))[0],
    '{"error": "ID 1.5 not present in store."}');

  const noVectors = vectorWorld(async () => []);
  assert.equal((await noVectors.executeAsync(["core_memory_add(text='a')"]))[0],
    'Error during execution: embedding service returned no vector');

  const emptySecond = createBfclWorld({
    involvedClasses: ['MemoryAPI_vector'],
    initialConfig: {
      MemoryAPI_vector: { core_memory: { next_id: 2, store: { 0: 'a', 1: 'b' } }, archival_memory: { next_id: 0, store: {} } },
    },
    services: { embed: async () => [[1, 0], []] },
  });
  assert.equal((await emptySecond.executeAsync(["core_memory_retrieve(query='q')"]))[0],
    'Error during execution: embedding service returned no vector');

  const store = new BfclVectorStore(2, 10, embedFrom({ alpha: [1, 0] }));
  assert.equal((await store.add('alpha'))?.id, 0);
  await assert.rejects(store.retrieve('alpha', Number.NaN), { message: '' });

  const api = new MemoryAPI_vector();
  api._loadScenario({ core_memory: { next_id: '3', store: {} }, archival_memory: {} }, false);
  assert.equal(api.core_memory.export().next_id, 0);
});

test('MemoryAPI_vector matches upstream argument coercion for top_k, ids and text', async () => {
  const world = vectorWorld(embedFrom(VECTORS));
  await world.executeAsync([
    "core_memory_add(text='alpha')",
    "core_memory_add(text='beta')",
    "core_memory_add(text='neutral')",
  ]);
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=None)"]))[0],
    "Error during execution: '<' not supported between instances of 'int' and 'NoneType'");
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=True)"]))[0],
    'Error during execution: an integer is required');
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=False)"]))[0],
    'Error during execution: ');
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=2.0)"]))[0],
    "Error during execution: 'float' object cannot be interpreted as an integer");
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=2.5)"]))[0],
    "Error during execution: 'float' object cannot be interpreted as an integer");
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=[1])"]))[0],
    "Error during execution: '<' not supported between instances of 'int' and 'list'");
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=1)"]))[0],
    '{"result": [{"id": 0, "similarity_score": 1.0, "text": "alpha"}]}');
  assert.equal((await world.executeAsync(["core_memory_retrieve(query='alpha query', top_k=10)"]))[0],
    '{"result": [{"id": 0, "similarity_score": 1.0, "text": "alpha"}, '
    + '{"id": 2, "similarity_score": 0.7071067811865475, "text": "neutral"}, '
    + '{"id": 1, "similarity_score": 0.0, "text": "beta"}]}');

  // Python dictionaries resolve 0.0 / True / False to integer ids.
  assert.equal((await world.executeAsync(["core_memory_update(0.0, 'alpha')"]))[0],
    '{"status": "ID 0.0 updated."}');
  assert.equal((await world.executeAsync(["core_memory_update(True, 'beta')"]))[0],
    '{"status": "ID True updated."}');
  assert.equal((await world.executeAsync(['core_memory_remove(False)']))[0],
    '{"status": "ID False removed from store."}');
  assert.equal((await world.executeAsync(['core_memory_remove(1.5)']))[0],
    '{"error": "ID 1.5 not present in store."}');
  assert.equal((await world.executeAsync(['core_memory_remove(0)']))[0],
    '{"error": "ID 0 not present in store."}');

  // Upstream passes text to len() and the encoder without casting.
  assert.equal((await world.executeAsync(['core_memory_add(text=123)']))[0],
    "Error during execution: object of type 'int' has no len()");
  assert.equal((await world.executeAsync(['core_memory_add(text=None)']))[0],
    "Error during execution: object of type 'NoneType' has no len()");
  assert.equal((await world.executeAsync(['core_memory_add(text=True)']))[0],
    "Error during execution: object of type 'bool' has no len()");
  assert.equal((await world.executeAsync(['core_memory_add(text=1.5)']))[0],
    "Error during execution: object of type 'float' has no len()");
  assert.equal((await world.executeAsync(['core_memory_add(text=["a"])']))[0],
    "Error during execution: object of type 'list' has no len()");
  assert.equal((await world.executeAsync(["core_memory_add(text={'a': 1})"]))[0],
    "Error during execution: object of type 'dict' has no len()");
  assert.equal((await world.executeAsync(['core_memory_update(2, None)']))[0],
    "Error during execution: object of type 'NoneType' has no len()");
  assert.equal((await world.executeAsync(['core_memory_retrieve(query=123)']))[0],
    "Error during execution: 'int' object is not iterable");
  assert.equal((await world.executeAsync(['core_memory_retrieve(query=None)']))[0],
    "Error during execution: 'NoneType' object is not iterable");
  assert.equal((await world.executeAsync(['core_memory_retrieve(query=[1, 2])']))[0],
    "Error during execution: 'list' object is not iterable");

  const empty = vectorWorld(embedFrom(VECTORS));
  assert.equal((await empty.executeAsync(['core_memory_retrieve(query=123, top_k=2.0)']))[0],
    '{"result": []}');
  const store = new BfclVectorStore(3, 10, embedFrom(VECTORS));
  await store.add('alpha');
  await assert.rejects(store.retrieve('alpha', { a: 1 }), {
    name: 'TypeError',
    message: "'<' not supported between instances of 'int' and 'dict'",
  });
  const nan = new BfclVectorStore(3, 10, embedFrom(VECTORS));
  await nan.add('alpha');
  await assert.rejects(nan.retrieve('alpha', 0.5), {
    name: 'TypeError',
    message: "'float' object cannot be interpreted as an integer",
  });
  assert.deepEqual(nan.remove(1.5), { error: 'ID 1.5 not present in store.' });
  await assert.rejects(nan.add(1.5), {
    name: 'TypeError',
    message: "object of type 'float' has no len()",
  });
  await assert.rejects(nan.retrieve('alpha', () => 1), {
    name: 'TypeError',
    message: "'<' not supported between instances of 'int' and 'dict'",
  });
});

test('dumpBfclVectorCoreMemory mirrors upstream json.dumps(store, indent=4)', () => {
  assert.equal(dumpBfclVectorCoreMemory([]), '{}');
  assert.equal(dumpBfclVectorCoreMemory([[0, 'alpha'], [1, 'say "hi"']]),
    '{\n    "0": "alpha",\n    "1": "say \\"hi\\""\n}');
});
