import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SandboxError, SANDBOX_TOOL_NAMES, SANDBOX_TOOL_ERRORS, SANDBOX_TOOLKIT_DEFAULTS,
  createSandboxToolkit, toolConfigError, toolInputError, isPlainRecord, assertOptionsObject,
  assertInputObject, positiveIntegerOption, boundedStringOption, deepFreeze, retryDelayMs,
  TOOL_SERVICES_DEFAULTS, API_CLIENT_TOOL_NAME, WEB_SEARCH_TOOL_NAME,
} from '../../dist/sandbox/index.js';
import type { EgressFetchRequest, EgressFetcher } from '../../dist/sandbox/index.js';
import { startServer, loopbackFetcher } from './fixtures/real-egress.ts';

const isCode = (code: string) => (error: unknown): boolean => error instanceof SandboxError && error.code === code;

test('tool vocabulary helpers validate closed shapes and expose defaults', () => {
  assert.deepEqual([...SANDBOX_TOOL_NAMES], ['web_search', 'api_call']);
  assert.equal(SANDBOX_TOOL_NAMES.includes(API_CLIENT_TOOL_NAME as never), true);
  assert.equal(SANDBOX_TOOL_NAMES.includes(WEB_SEARCH_TOOL_NAME as never), true);
  assert.equal(SANDBOX_TOOLKIT_DEFAULTS.registerWebSearch, true);
  assert.equal(SANDBOX_TOOLKIT_DEFAULTS.registerApiClient, true);

  const configError = toolConfigError('broken');
  assert.equal(configError.code, SANDBOX_TOOL_ERRORS.CONFIG);
  assert.deepEqual({ ...configError.details }, {});
  const inputError = toolInputError('bad input', { field: 'x' });
  assert.equal(inputError.code, SANDBOX_TOOL_ERRORS.INPUT);
  assert.equal(inputError.details.field, 'x');

  assert.equal(isPlainRecord({}), true);
  assert.equal(isPlainRecord(null), false);
  assert.equal(isPlainRecord([]), false);
  assert.equal(isPlainRecord('x'), false);

  assert.deepEqual({ ...assertOptionsObject({ a: 1 }, ['a'], 'cfg') }, { a: 1 });
  assert.throws(() => assertOptionsObject(null, ['a'], 'cfg'), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  assert.throws(() => assertOptionsObject({ b: 1 }, ['a'], 'cfg'), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  assert.deepEqual({ ...assertInputObject({ x: 1 }, ['x'], 'in') }, { x: 1 });
  assert.throws(() => assertInputObject([], ['x'], 'in'), isCode(SANDBOX_TOOL_ERRORS.INPUT));
  assert.throws(() => assertInputObject({ y: 1 }, ['x'], 'in'), isCode(SANDBOX_TOOL_ERRORS.INPUT));

  assert.equal(positiveIntegerOption(5, 'n', 1, 10), 5);
  for (const value of ['5', 1.5, 0, 11, null]) {
    assert.throws(() => positiveIntegerOption(value, 'n', 1, 10), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  }
  assert.equal(boundedStringOption('ok', 's', 1, 10), 'ok');
  for (const value of [5, '', 'x'.repeat(11), 'a\nb', 'a\u0000b']) {
    assert.throws(() => boundedStringOption(value, 's', 1, 10), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  }

  const frozen = deepFreeze({ nested: { list: [1, 2] }, primitive: 5 });
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.nested), true);
  assert.equal(Object.isFrozen(frozen.nested.list), true);
  assert.equal(deepFreeze(5), 5);

  const now = 1_700_000_000_000;
  assert.equal(retryDelayMs('2', 1, 100, 5000, now), 2000);
  assert.equal(retryDelayMs('99', 1, 100, 5000, now), 5000);
  assert.equal(retryDelayMs(new Date(now + 1500).toUTCString(), 1, 100, 5000, now), 1000);
  assert.equal(retryDelayMs(new Date(now - 5000).toUTCString(), 1, 100, 5000, now), 0);
  assert.equal(retryDelayMs('not-a-date', 2, 100, 5000, now), 200);
  assert.equal(retryDelayMs('  ', 1, 100, 5000, now), 100);
  assert.equal(retryDelayMs(undefined, 3, 100, 5000, now), 400);
  assert.equal(retryDelayMs(undefined, 1, 10000, 100, now), 100);
});

test('toolkit registers web_search and api_call by default and describes them as functions', () => {
  const toolkit = createSandboxToolkit({ fetch: loopbackFetcher() });
  assert.deepEqual([...toolkit.names], ['api_call', 'web_search']);
  assert.deepEqual([...toolkit.list()], ['api_call', 'web_search']);
  assert.equal(toolkit.isRegistered('web_search'), true);
  assert.equal(toolkit.isRegistered('api_call'), true);
  assert.equal(toolkit.isRegistered('nope'), false);
  assert.equal(toolkit.isRegistered(5 as never), false);
  assert.equal(Object.isFrozen(toolkit), true);
  assert.equal(Object.isFrozen(toolkit.names), true);
  assert.equal(toolkit.get('web_search').name, WEB_SEARCH_TOOL_NAME);
  assert.equal(toolkit.get('api_call').name, API_CLIENT_TOOL_NAME);

  const descriptors = toolkit.describe();
  assert.equal(Object.isFrozen(descriptors), true);
  assert.equal(descriptors.length, 2);
  const first = descriptors[0]!;
  assert.equal(Object.isFrozen(first), true);
  assert.equal(first.type, 'function');
  assert.equal(first.function.name, 'api_call');
  assert.equal(Object.isFrozen(first.function), true);
  assert.equal(Object.isFrozen(first.function.parameters), true);
  assert.equal(first.function.parameters.additionalProperties, false);
  assert.equal(typeof first.function.description, 'string');
  assert.equal(descriptors[1]!.function.name, 'web_search');

  assert.throws(() => toolkit.get('unknown'), isCode(SANDBOX_TOOL_ERRORS.UNKNOWN));
  assert.throws(() => toolkit.get(5 as never), isCode(SANDBOX_TOOL_ERRORS.UNKNOWN));
});

test('toolkit lets the host disable each tool and pass per-tool configuration', () => {
  const fetch = loopbackFetcher();
  const none = createSandboxToolkit({ fetch, webSearch: false, apiClient: false });
  assert.deepEqual([...none.list()], []);
  assert.deepEqual([...none.describe()], []);

  const noSearch = createSandboxToolkit({ fetch: { fetch: async () => { throw new Error('x'); } }, webSearch: false });
  assert.deepEqual([...noSearch.list()], ['api_call']);
  const noApi = createSandboxToolkit({ fetch, apiClient: false });
  assert.deepEqual([...noApi.list()], ['web_search']);
  const disabledFlags = createSandboxToolkit({
    fetch, webSearch: { enabled: false }, apiClient: { enabled: false },
  });
  assert.deepEqual([...disabledFlags.list()], []);

  const configured = createSandboxToolkit({
    fetch,
    webSearch: { limit: 2, maxResults: 4, maxReadTop: 1 },
    apiClient: { baseUrl: 'http://example.com/api/', allowedMethods: ['GET'], maxUrlChars: 128 },
  });
  const searchSchema = configured.get('web_search').inputSchema as Record<string, any>;
  assert.equal(searchSchema.properties.limit.default, 2);
  assert.equal(searchSchema.properties.limit.maximum, 4);
  assert.equal(searchSchema.properties.readTop.maximum, 1);
  const apiSchema = configured.get('api_call').inputSchema as Record<string, any>;
  assert.deepEqual(apiSchema.properties.method.enum, ['GET']);
  assert.equal(apiSchema.properties.url.maxLength, 128);
});

test('toolkit validates option shape and service overrides', () => {
  const fetch = loopbackFetcher();
  assert.throws(() => createSandboxToolkit(null), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  assert.throws(() => createSandboxToolkit([]), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  assert.throws(() => createSandboxToolkit({ unknown: true }), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  assert.throws(() => createSandboxToolkit({ fetch, services: 5 }), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  assert.throws(() => createSandboxToolkit({ fetch, services: { unknown: 1 } }), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  assert.throws(() => createSandboxToolkit({ fetch, services: { now: 5 } }), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  assert.throws(() => createSandboxToolkit({ fetch, services: { sleep: 'x' } }), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  assert.throws(() => createSandboxToolkit({ fetch, services: { random: null } }), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  // Default registration needs a fetch transport (or a search backend).
  assert.throws(() => createSandboxToolkit(), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  const backendOnly = createSandboxToolkit({ apiClient: false, webSearch: { search: () => [] } });
  assert.deepEqual([...backendOnly.list()], ['web_search']);

  const ticks = [10, 15];
  const toolkit = createSandboxToolkit({
    fetch,
    webSearch: false,
    apiClient: { baseUrl: 'http://example.com/', retry: false },
    services: { now: () => ticks.shift() ?? 15, sleep: () => undefined, random: () => 0 },
  });
  assert.equal(toolkit.list().length, 1);
});

test('toolkit execute wraps results, exceptions and unknown tools without throwing', async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  try {
    let tick = 100;
    const requests: EgressFetchRequest[] = [];
    const real = loopbackFetcher();
    const recording: EgressFetcher = {
      fetch: (request) => { requests.push(request); return real.fetch(request); },
    };
    const toolkit = createSandboxToolkit({
      fetch: recording,
      webSearch: false,
      apiClient: { baseUrl: `${server.origin}/` },
      services: {
        now: () => { const current = tick; tick += 5; return current; },
        sleep: () => undefined,
        random: () => 0.5,
      },
    });
    const result = await toolkit.execute('api_call', { path: 'x' }, { runId: 'run-1', tenant: 'team' });
    assert.equal(result.ok, true);
    assert.equal(result.name, 'api_call');
    assert.equal(result.error, null);
    assert.equal(result.durationMs, 5);
    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.output), true);
    assert.equal(Object.isFrozen(result.output!.headers), true);
    assert.equal(result.output!.body, 'ok');
    assert.equal(requests[0]!.runId, 'run-1');
    assert.equal(requests[0]!.tenant, 'team');

    const unknown = await toolkit.execute('missing', {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.output, null);
    assert.equal(unknown.name, 'missing');
    assert.equal(unknown.error!.code, SANDBOX_TOOL_ERRORS.UNKNOWN);
    assert.equal(Object.isFrozen(unknown.error), true);
    assert.deepEqual([...(unknown.error!.details.available as string[])], ['api_call']);
    const unknownNonString = await toolkit.execute(5 as never, {});
    assert.equal(unknownNonString.error!.code, SANDBOX_TOOL_ERRORS.UNKNOWN);
    assert.equal(unknownNonString.name, '5');

    const invalid = await toolkit.execute('api_call', { path: 5 }, {});
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error!.code, SANDBOX_TOOL_ERRORS.INPUT);

    const getterThrow = await toolkit.execute('api_call', {
      get path(): string { throw new Error('getter boom'); },
    }, {});
    assert.equal(getterThrow.ok, false);
    assert.equal(getterThrow.error!.code, SANDBOX_TOOL_ERRORS.EXECUTION);
    assert.match(getterThrow.error!.message, /getter boom/);

    const stringThrow = await toolkit.execute('api_call', {
      get path(): string { throw 'string boom'; },
    }, {});
    assert.equal(stringThrow.ok, false);
    assert.equal(stringThrow.error!.code, SANDBOX_TOOL_ERRORS.EXECUTION);
    assert.match(stringThrow.error!.message, /string boom/);

    const nonObjectContext = await toolkit.execute('api_call', { path: 'y' }, null as never);
    assert.equal(nonObjectContext.ok, true);
    assert.equal(requests[1]!.runId, 'sandbox-tools');
    assert.equal('tenant' in requests[1]!, false);

    const zeroElapsed = createSandboxToolkit({
      fetch: recording,
      webSearch: false,
      apiClient: { baseUrl: `${server.origin}/`, retry: false },
      services: { now: () => 0, sleep: () => undefined, random: () => 0 },
    });
    const zero = await zeroElapsed.execute('api_call', { path: 'z' }, {});
    assert.equal(zero.ok, true);
    assert.equal(zero.durationMs, 0);
  } finally {
    await server.close();
  }
});

test('toolkit execute surfaces web_search errors as results, not rejections', async () => {
  const toolkit = createSandboxToolkit({
    apiClient: false,
    webSearch: { search: () => { throw new Error('backend offline'); }, cache: false },
  });
  const result = await toolkit.execute('web_search', { query: 'hello' });
  assert.equal(result.ok, false);
  assert.equal(result.name, 'web_search');
  assert.equal(result.output, null);
  assert.equal(result.error!.code, 'E_WEB_SEARCH_BACKEND');
  assert.match(result.error!.message, /backend offline/);
  const invalid = await toolkit.execute('web_search', {});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error!.code, SANDBOX_TOOL_ERRORS.INPUT);
  assert.equal(typeof TOOL_SERVICES_DEFAULTS.sleep, 'function');
});
