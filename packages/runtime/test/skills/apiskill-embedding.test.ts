import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS, createEmbeddingClient, createHashedEmbedding, cosineSimilarity,
} from '../../dist/skills/index.js';

type ErrorShape = { code?: string; message?: string };
const codeOf = (error: unknown): string | undefined => (error as ErrorShape).code;
const messageOf = (error: unknown): string => (error as { message: string }).message;
const isCode = (code: string) => (err: unknown): boolean => codeOf(err) === code;
const asEmbeddingOptions = (value: unknown): Parameters<typeof createEmbeddingClient>[0] =>
  value as Parameters<typeof createEmbeddingClient>[0];
const asHashedOptions = (value: unknown): Parameters<typeof createHashedEmbedding>[0] =>
  value as Parameters<typeof createHashedEmbedding>[0];
const asEmbedInput = (value: unknown): string[] => value as string[];

interface FetchInit {
  body: string;
  headers: Record<string, string>;
  signal: AbortSignal;
}

interface StubResponse {
  status: number;
  headers: Headers;
  text: () => Promise<string>;
}

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  body: { input: string[] };
}

function respond(status: number, body: unknown, headers: Record<string, string> = {}): StubResponse {
  const text: string = typeof body === 'string' ? body : (JSON.stringify(body) as string);
  return {
    status,
    headers: new Headers(headers),
    text: async () => text,
  };
}

function closer<T>(vectors: T[]) {
  return vectors.map((embedding, index) => ({ index, embedding }));
}

test('createEmbeddingClient validates every option', () => {
  assert.throws(() => createEmbeddingClient(asEmbeddingOptions(null)), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: ' ' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ model: 'm' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'ftp://api.example.com', model: 'm' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', path: 'embeddings' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', path: '/emb?x=1' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', apiKey: ' ' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', maxBatch: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', maxRetries: -1 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', baseDelayMs: -1 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', maxDelayMs: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', timeoutMs: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', maxResponseBytes: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', fetchImpl: 'fetch' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', sleep: 'sleep' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', random: 1 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', headers: [] }), isCode(API_SKILL_ERRORS.INPUT));
});

test('createEmbeddingClient batches inputs and restores vector order', async () => {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (url: string, init: FetchInit) => {
    const body = JSON.parse(init.body) as { input: string[] };
    calls.push({ url, headers: init.headers, body });
    return respond(200, {
      data: closer(body.input.map((text: string, index: number) => [text.length, index])).reverse(),
    });
  };
  const client = createEmbeddingClient({
    baseUrl: 'https://api.example.com/', model: 'embedding-3', apiKey: 'secret',
    path: '/v4/embeddings', maxBatch: 2, fetchImpl,
  });
  const vectors = await client.embed(['aaaa', 'bb', 'c', 'dddd', 'eeeee']);
  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.url, 'https://api.example.com/v4/embeddings');
  assert.equal(calls[0]!.headers.authorization, 'Bearer secret');
  assert.deepEqual(calls[0]!.body, { model: 'embedding-3', input: ['aaaa', 'bb'] });
  assert.deepEqual(calls[2]!.body.input, ['eeeee']);
  assert.deepEqual(vectors.map((vector) => [...vector]), [[4, 0], [2, 1], [1, 0], [4, 1], [5, 0]]);
  assert.ok(Object.isFrozen(vectors) && Object.isFrozen(vectors[0]!));
  assert.equal(client.schema, 'operon.apiskill.embedding/v1');
  assert.equal(client.model, 'embedding-3');
  assert.deepEqual(client.stats(), {
    schema: 'operon.apiskill.embedding/v1', model: 'embedding-3',
    requests: 3, retries: 0, rateLimited: 0, embeddedTexts: 5,
    totalTokens: 0, maxTotalTokens: null, remainingTokens: null,
  });
  assert.ok(Object.isFrozen(client.stats()));
});

test('createEmbeddingClient omits Authorization without an apiKey', async () => {
  let headers: Record<string, string> | undefined;
  const client = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm',
    fetchImpl: async (_url: string, init: FetchInit) => {
      headers = init.headers;
      return respond(200, { data: closer([[1]]) });
    },
  });
  await client.embed(['x']);
  assert.equal(headers!.authorization, undefined);
});

test('createEmbeddingClient validates embed input', async () => {
  const client = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', fetchImpl: async () => respond(200, { data: [] }),
  });
  for (const bad of [[], 'x', ['ok', ' '], ['ok', 1]]) {
    await assert.rejects(client.embed(asEmbedInput(bad)), isCode(API_SKILL_ERRORS.INPUT));
  }
});

test('createEmbeddingClient rejects unreadable, oversized, non-JSON and malformed responses', async () => {
  type MakeResponse = () => unknown;
  const cases: Array<[string[], MakeResponse]> = [
    [['a'], () => ({
      status: 200, headers: new Headers(),
      text: async () => { throw new Error('stream broke'); },
    })],
    [['a'], () => respond(200, 'not json')],
    [['a'], () => respond(200, { data: [] })],
    [['a'], () => respond(200, { data: 'nope' })],
    [['a'], () => respond(200, { data: [null] })],
    [['a'], () => respond(200, { data: [{ index: 0.5, embedding: [1] }] })],
    [['a'], () => respond(200, { data: [{ index: -1, embedding: [1] }] })],
    [['a'], () => respond(200, { data: [{ index: 1, embedding: [1] }] })],
    [['a'], () => respond(200, { data: [{ index: 0, embedding: [] }] })],
    [['a'], () => respond(200, { data: [{ index: 0, embedding: [1, 'x'] }] })],
    [['a', 'b'], () => respond(200, { data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [2] }] })],
    [['a'], () => respond(200, [1])],
  ];
  for (const [input, make] of cases) {
    const client = createEmbeddingClient({
      baseUrl: 'https://api.example.com', model: 'm', fetchImpl: async () => make(),
    });
    await assert.rejects(client.embed(input), isCode(API_SKILL_ERRORS.EMBEDDING_RESPONSE));
  }
  const oversized = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxResponseBytes: 4,
    fetchImpl: async () => respond(200, { data: [{ index: 0, embedding: [1] }] }),
  });
  await assert.rejects(oversized.embed(['a']), isCode(API_SKILL_ERRORS.EMBEDDING_RESPONSE));
});

test('HTTP 429 honours Retry-After and succeeds on a later attempt without hiding the rate limit', async () => {
  const sleeps: number[] = [];
  let attempt = 0;
  const client = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxRetries: 2, baseDelayMs: 100, maxDelayMs: 5000,
    sleep: async (ms: number) => { sleeps.push(ms); }, random: () => 0,
    fetchImpl: async () => {
      attempt += 1;
      if (attempt === 1) return respond(429, {}, { 'retry-after': '2' });
      if (attempt === 2) return respond(429, {});
      return respond(200, { data: closer([[1]]) });
    },
  });
  await client.embed(['a']);
  assert.deepEqual(sleeps, [2000, 100]);
  assert.deepEqual(client.stats(), {
    schema: 'operon.apiskill.embedding/v1', model: 'm',
    requests: 3, retries: 2, rateLimited: 2, embeddedTexts: 1,
    totalTokens: 0, maxTotalTokens: null, remainingTokens: null,
  });
});

test('Retry-After parsing tolerates missing, non-functional, blank, fractional, invalid and negative headers', async () => {
  const sleeps: number[] = [];
  const headers = [
    undefined,
    {},
    { get: () => '   ' },
    { get: () => '1.5' },
    { get: () => 'soon' },
    { get: () => '-1' },
    { get: () => null },
  ];
  for (const header of headers) {
    let calls = 0;
    const client = createEmbeddingClient({
      baseUrl: 'https://api.example.com', model: 'm', maxRetries: 1, baseDelayMs: 40, maxDelayMs: 1000,
      sleep: async (ms: number) => { sleeps.push(ms); }, random: () => 0.5,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return { status: 429, headers: header, text: async () => '' };
        return respond(200, { data: closer([[1]]) });
      },
    });
    await client.embed(['a']);
  }
  assert.deepEqual(sleeps, [40, 40, 40, 1000, 40, 40, 40]);
});

test('429 retries exhaust as a typed rate-limit error, never as a quota claim', async () => {
  let calls = 0;
  const client = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxRetries: 1, baseDelayMs: 10,
    sleep: async () => {}, random: () => 0,
    fetchImpl: async () => {
      calls += 1;
      return respond(429, { error: 'limit' });
    },
  });
  await assert.rejects(client.embed(['a']), (err) => {
    assert.equal(codeOf(err), API_SKILL_ERRORS.EMBEDDING_RATE_LIMIT);
    assert.match(messageOf(err), /HTTP 429.*2 attempts/);
    assert.equal(messageOf(err).includes('secret'), false);
    return true;
  });
  assert.equal(calls, 2);
  assert.equal(client.stats().rateLimited, 2);
});

test('5xx responses retry and exhaust with the HTTP status', async () => {
  let calls = 0;
  const client = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxRetries: 2, baseDelayMs: 0,
    sleep: async () => {}, random: () => -1,
    fetchImpl: async () => {
      calls += 1;
      return respond(503, {});
    },
  });
  await assert.rejects(client.embed(['a']), (err) => {
    assert.equal(codeOf(err), API_SKILL_ERRORS.EMBEDDING_HTTP);
    assert.match(messageOf(err), /HTTP 503 after 3 attempts/);
    return true;
  });
  assert.equal(calls, 3);
});

test('network failures and timeouts retry and then fail closed', async () => {
  let calls = 0;
  const recovered = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxRetries: 1, baseDelayMs: 0,
    sleep: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new Error('socket closed');
      return respond(200, { data: closer([[1]]) });
    },
  });
  await recovered.embed(['a']);
  assert.equal(recovered.stats().retries, 1);

  const failed = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxRetries: 0,
    fetchImpl: async () => { throw new Error('socket closed'); },
  });
  await assert.rejects(failed.embed(['a']), (err) => {
    assert.equal(codeOf(err), API_SKILL_ERRORS.EMBEDDING_HTTP);
    assert.match(messageOf(err), /failed: Error: socket closed/);
    return true;
  });

  const timedOut = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxRetries: 0, timeoutMs: 5,
    fetchImpl: async (_url: string, init: FetchInit) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  await assert.rejects(timedOut.embed(['a']), (err) => {
    assert.equal(codeOf(err), API_SKILL_ERRORS.EMBEDDING_HTTP);
    assert.match(messageOf(err), /timed out after 5ms/);
    return true;
  });
});

test('non-retryable HTTP statuses fail immediately', async () => {
  for (const status of [400, 199, 302]) {
    let calls = 0;
    const client = createEmbeddingClient({
      baseUrl: 'https://api.example.com', model: 'm', maxRetries: 3, sleep: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return respond(status, {});
      },
    });
    await assert.rejects(client.embed(['a']), isCode(API_SKILL_ERRORS.EMBEDDING_HTTP));
    assert.equal(calls, 1);
  }
});

test('backoff clamps jitter and the maximum delay', async () => {
  const sleeps: number[] = [];
  const run = async (randomValue: number, baseDelayMs: number, maxDelayMs: number) => {
    sleeps.length = 0;
    let calls = 0;
    const client = createEmbeddingClient({
      baseUrl: 'https://api.example.com', model: 'm', maxRetries: 1, baseDelayMs, maxDelayMs,
      sleep: async (ms: number) => { sleeps.push(ms); }, random: () => randomValue,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? respond(500, {}) : respond(200, { data: closer([[1]]) });
      },
    });
    await client.embed(['a']);
    return sleeps[0];
  };
  assert.equal(await run(0.5, 1000, 1500), 1000);
  assert.equal(await run(2, 1000, 1500), 1500);
  assert.equal(await run(-1, 100, 1000), 50);
  assert.equal(await run(0, 0, 1000), 0);
});

test('createHashedEmbedding is deterministic, normalized and frozen', async () => {
  assert.throws(() => createHashedEmbedding(asHashedOptions(null)), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createHashedEmbedding({ dimensions: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  const hashed = createHashedEmbedding();
  assert.equal(hashed.dimensions, 64);
  assert.equal(hashed.model, 'hashed-ngram');
  const vectors = await hashed.embed(['Create movie', 'create movie', 'List people', '!!!']);
  assert.ok(Object.isFrozen(vectors) && Object.isFrozen(vectors[0]!));
  assert.equal(vectors[0]!.length, 64);
  assert.ok(Math.abs(cosineSimilarity(vectors[0]!, vectors[1]!) - 1) < 1e-12);
  assert.ok(cosineSimilarity(vectors[0]!, vectors[2]!) < 1);
  assert.equal(cosineSimilarity(vectors[0]!, vectors[3]!), 0);
  assert.ok(Math.abs(vectors[0]!.reduce((sum, value) => sum + value * value, 0) - 1) < 1e-12);
  const single = await hashed.embed(['a']);
  const tiny = createHashedEmbedding({ dimensions: 1 });
  assert.equal((await tiny.embed(['alpha beta'])).length, 1);
  assert.equal(single[0]!.length, 64);
  await assert.rejects(hashed.embed([]), isCode(API_SKILL_ERRORS.INPUT));
});

test('cosineSimilarity validates vectors and handles the zero norm', () => {
  for (const [left, right] of [
    [null, [1]], [[1], null], [[], []], [[1], [1, 2]], [[1, NaN], [1, 1]], [[1, 'a'], [1, 1]],
  ]) {
    assert.throws(() => cosineSimilarity(left, right), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.equal(cosineSimilarity([0, 0], [1, 2]), 0);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 2], [2, 4]).toFixed(12), '1.000000000000');
});

test('default sleep timer backs off through a transient 429', async () => {
  let calls = 0;
  const client = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxRetries: 1, baseDelayMs: 1, maxDelayMs: 5,
    random: () => 0,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? respond(429, {}) : respond(200, { data: closer([[7]]) });
    },
  });
  const vectors = await client.embed(['a']);
  assert.deepEqual(vectors.map((vector) => [...vector]), [[7]]);
  assert.equal(client.stats().retries, 1);
});

test('createEmbeddingClient accounts reported token usage and enforces a hard token budget', async () => {
  assert.throws(
    () => createEmbeddingClient({ baseUrl: 'https://api.example.com', model: 'm', maxTotalTokens: 0 }),
    isCode(API_SKILL_ERRORS.INPUT),
  );
  let calls = 0;
  const client = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxBatch: 2, maxTotalTokens: 10,
    fetchImpl: async (_url: string, init: FetchInit) => {
      calls += 1;
      const batchLength = (JSON.parse(init.body) as { input: string[] }).input.length;
      if (calls === 1) {
        return respond(200, {
          data: closer(Array.from({ length: batchLength }, () => [1])),
          usage: { prompt_tokens: 4, total_tokens: 4 },
        });
      }
      return respond(200, {
        data: closer(Array.from({ length: batchLength }, () => [2])),
        usage: { prompt_tokens: 6 },
      });
    },
  });
  const vectors = await client.embed(['a', 'b', 'c']);
  assert.deepEqual(vectors.map((vector) => vector[0]), [1, 1, 2]);
  assert.deepEqual(client.stats(), {
    schema: 'operon.apiskill.embedding/v1', model: 'm',
    requests: 2, retries: 0, rateLimited: 0, embeddedTexts: 3,
    totalTokens: 10, maxTotalTokens: 10, remainingTokens: 0,
  });
  await assert.rejects(client.embed(['d']), (error) => {
    assert.equal(codeOf(error), API_SKILL_ERRORS.BUDGET);
    assert.match(messageOf(error), /embedding token budget of 10 is exhausted/);
    return true;
  });
  assert.equal(calls, 2);
  assert.equal(client.stats().requests, 2);
});

test('createEmbeddingClient tolerates missing and malformed usage without losing vectors', async () => {
  const bodies = [
    { data: closer([[1]]) },
    { data: closer([[2]]), usage: { prompt_tokens: 4, total_tokens: 4 } },
    { data: closer([[3]]), usage: { prompt_tokens: 'x', total_tokens: 2 } },
    { data: closer([[4]]), usage: [] },
  ];
  let at = 0;
  const client = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm',
    fetchImpl: async () => respond(200, bodies[at++]),
  });
  for (const expected of [1, 2, 3, 4]) {
    const vectors = await client.embed(['a']);
    assert.equal(vectors[0]![0], expected);
  }
  assert.deepEqual(client.stats(), {
    schema: 'operon.apiskill.embedding/v1', model: 'm',
    requests: 4, retries: 0, rateLimited: 0, embeddedTexts: 4,
    totalTokens: 6, maxTotalTokens: null, remainingTokens: null,
  });
});

test('bounded response reading cancels an oversized stream and accepts a fitting stream', async () => {
  let cancelled = false;
  let pulls = 0;
  const oversized = new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (pulls <= 32) controller.enqueue(new TextEncoder().encode('x'.repeat(64)));
      else controller.close();
    },
    cancel() { cancelled = true; },
  });
  const rejected = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxResponseBytes: 16,
    fetchImpl: async () => new Response(oversized, { status: 200 }),
  });
  await assert.rejects(rejected.embed(['a']), (err) => {
    return codeOf(err) === API_SKILL_ERRORS.EMBEDDING_RESPONSE && /exceeds 16 bytes/.test(messageOf(err));
  });
  assert.equal(cancelled, true);
  assert.ok(pulls < 5, `expected early cancel, pulled ${pulls} chunks`);

  const fitting = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] })));
      controller.close();
    },
  });
  const accepted = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxResponseBytes: 256,
    fetchImpl: async () => new Response(fitting, { status: 200 }),
  });
  const vectors = await accepted.embed(['a']);
  assert.deepEqual([...vectors[0]!], [1, 2]);
});


test('embedding cancels unread non-2xx bodies before retry and final failure', async () => {
  const attempts: Array<{ cancelled: boolean; pulls: number }> = [];
  const make = (status: number, headers: Record<string, string> = {}) => {
    const state = { cancelled: false, pulls: 0 };
    const body = new ReadableStream({
      pull(controller) { state.pulls += 1; controller.enqueue(new TextEncoder().encode('busy')); },
      cancel() { state.cancelled = true; },
    }, { highWaterMark: 0 });
    attempts.push(state);
    return { status, headers: new Headers(headers), body };
  };
  let call = 0;
  const client = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxRetries: 1,
    baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {},
    fetchImpl: async () => {
      call += 1;
      if (call === 1) return make(429, { 'retry-after': '0' });
      if (call === 2) return respond(200, { data: closer([[1]]) });
      return make(503);
    },
  });
  const vectors = await client.embed(['a']);
  assert.deepEqual([...vectors[0]!], [1]);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]!.cancelled, true);
  assert.equal(attempts[0]!.pulls, 0);

  call = 0;
  const failing = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', maxRetries: 1,
    baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {},
    fetchImpl: async () => make(503),
  });
  await assert.rejects(() => failing.embed(['a']),
    (err) => codeOf(err) === API_SKILL_ERRORS.EMBEDDING_HTTP && /HTTP 503 after 2 attempts/.test(messageOf(err)));
  assert.equal(attempts.every((state) => state.cancelled && state.pulls === 0), true);
});


test('embedding timeout covers the response body read and retries an aborted read', async () => {
  const abortable = (init: FetchInit, _onCall?: unknown) => new ReadableStream<Uint8Array>({
    start(controller) {
      init.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        controller.error(error);
      });
    },
    pull() { return new Promise(() => {}); },
  }, { highWaterMark: 0 });

  let calls = 0;
  const recovered = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', timeoutMs: 5, maxRetries: 1,
    baseDelayMs: 0, sleep: async () => {},
    fetchImpl: async (_url: string, init: FetchInit) => {
      calls += 1;
      if (calls === 1) return { status: 200, headers: new Headers(), body: abortable(init) };
      return respond(200, { data: closer([[2]]) });
    },
  });
  type RecoveredRace = {
    hang?: true;
    vectors?: ReadonlyArray<ReadonlyArray<number>>;
    error?: unknown;
  };
  const raced = await Promise.race<RecoveredRace>([
    recovered.embed(['a']).then(
      (vectors): RecoveredRace => ({ vectors }),
      (error): RecoveredRace => ({ error }),
    ),
    new Promise<RecoveredRace>((resolve) => { setTimeout(() => resolve({ hang: true }), 300); }),
  ]);
  assert.equal(raced.hang, undefined);
  assert.equal(raced.error, undefined);
  assert.deepEqual([...raced.vectors![0]!], [2]);
  assert.equal(recovered.stats().retries, 1);

  const timedOut = createEmbeddingClient({
    baseUrl: 'https://api.example.com', model: 'm', timeoutMs: 5, maxRetries: 0,
    fetchImpl: async (_url: string, init: FetchInit) => ({ status: 200, headers: new Headers(), body: abortable(init) }),
  });
  type FailedRace = { hang?: true; ok?: true; error?: unknown };
  const failed = await Promise.race<FailedRace>([
    timedOut.embed(['a']).then(
      (): FailedRace => ({ ok: true }),
      (error): FailedRace => ({ error }),
    ),
    new Promise<FailedRace>((resolve) => { setTimeout(() => resolve({ hang: true }), 300); }),
  ]);
  assert.equal(failed.hang, undefined);
  assert.equal(codeOf(failed.error), API_SKILL_ERRORS.EMBEDDING_HTTP);
  assert.match(messageOf(failed.error), /timed out after 5ms/);
});
