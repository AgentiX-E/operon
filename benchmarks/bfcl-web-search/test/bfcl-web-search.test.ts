import test from 'node:test';
import assert from 'node:assert/strict';
import { resultString } from '../../bfcl/dist/index.js';
import {
  bfclHtmlToMarkdown, bfclHtmlToText, createBfclSearxngProvider,
  createBfclWebSearchExecutor, normalizeFetchUrl, retryAfterDelayMs, toBfclSerpApiResponse,
} from '../dist/bfcl-web-search.js';

type JsonResponse = { ok: boolean; status: number; json(): Promise<unknown> };

const zeroKinds = {
  invalid_arguments: 0, search_failure: 0, fetch_invalid_url: 0, fetch_http_status: 0, fetch_transport: 0,
};

function jsonResponse(payload: unknown, status = 200): JsonResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

const searchPayload = {
  results: [
    { title: 'Alpha', url: 'https://alpha.example', content: 'first result' },
    { title: 'No URL' },
    { url: 'https://no-title.example' },
    'not an object',
    { title: 'Beta', url: 'https://beta.example' },
    { title: 'Gamma', url: 'https://gamma.example', content: 'third result' },
  ],
};

test('toBfclSerpApiResponse maps ranked hits into the SerpAPI organic_results shape', () => {
  const query = { keywords: 'alpha beta', maxResults: 2, region: 'us-en' };
  const response = toBfclSerpApiResponse('searxng', 'duckduckgo', query, [
    { title: 'Alpha', link: 'https://alpha.example', snippet: 'first' },
    { title: 'Beta', link: 'https://beta.example', snippet: 'second' },
    { title: 'Gamma', link: 'https://gamma.example', snippet: 'third' },
  ]);
  assert.deepEqual(response, {
    search_metadata: {
      status: 'Success', engine: 'duckduckgo', backend: 'searxng',
      query: 'alpha beta', region: 'us-en',
    },
    organic_results: [
      { position: 1, title: 'Alpha', link: 'https://alpha.example', snippet: 'first' },
      { position: 2, title: 'Beta', link: 'https://beta.example', snippet: 'second' },
    ],
  });
  assert.deepEqual(
    toBfclSerpApiResponse('searxng', 'duckduckgo', { keywords: 'x', maxResults: 5, region: 'wt-wt' }, []),
    {
      search_metadata: {
        status: 'Success', engine: 'duckduckgo', backend: 'searxng', query: 'x', region: 'wt-wt',
      },
      organic_results: [],
    },
  );
});

test('SearXNG provider validates its options', () => {
  assert.throws(() => createBfclSearxngProvider(null as never), /needs a non-empty baseUrl/);
  assert.throws(() => createBfclSearxngProvider({ baseUrl: '   ' } as never), /needs a non-empty baseUrl/);
  assert.throws(() => createBfclSearxngProvider({ baseUrl: 'http://x', engine: '' } as never), /engine must be a non-empty string/);
  assert.throws(() => createBfclSearxngProvider({ baseUrl: 'http://x', fetch: 5 } as never), /fetch must be a function/);
  assert.throws(() => createBfclSearxngProvider({ baseUrl: 'http://x', timeoutMs: 0 } as never), /timeoutMs must be a positive integer/);
  assert.throws(() => createBfclSearxngProvider({ baseUrl: 'http://x', maxRetries: -1 } as never), /maxRetries must be a non-negative integer/);
  assert.throws(() => createBfclSearxngProvider({ baseUrl: 'http://x', baseDelayMs: 1.5 } as never), /baseDelayMs must be a non-negative integer/);
});

test('SearXNG provider fetches JSON, normalizes results and honours region and engine', async () => {
  const urls: string[] = [];
  const provider = createBfclSearxngProvider({
    baseUrl: 'http://searx.local/',
    fetch: async (url: string) => {
      urls.push(url);
      return jsonResponse(searchPayload);
    },
  });
  const response = await provider.search({ keywords: 'alpha beta', maxResults: 2, region: 'us-en' });
  assert.equal(provider.name, 'searxng');
  assert.deepEqual(response.hits, [
    { title: 'Alpha', link: 'https://alpha.example', snippet: 'first result' },
    { title: 'Beta', link: 'https://beta.example', snippet: '' },
  ]);
  assert.equal(
    urls[0],
    'http://searx.local/search?q=alpha%20beta&engines=duckduckgo&format=json&language=en',
  );

  const custom = createBfclSearxngProvider({
    baseUrl: 'http://searx.local',
    engine: 'google',
    fetch: async (url: string) => {
      urls.push(url);
      return jsonResponse({ results: [] });
    },
  });
  await custom.search({ keywords: 'tea', maxResults: 3, region: 'cn-zh' });
  await custom.search({ keywords: 'tea', maxResults: 3, region: 'wt-wt' });
  await custom.search({ keywords: 'tea', maxResults: 3, region: 'us' });
  assert.match(urls[1]!, /q=tea&engines=google/);
  assert.match(urls[1]!, /language=zh-CN/);
  assert.match(urls[2]!, /language=all/);
});

test('SearXNG provider retries errors and fails after the budget', async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const flaky = createBfclSearxngProvider({
    baseUrl: 'http://searx.local',
    maxRetries: 2,
    baseDelayMs: 10,
    sleep: async (ms: number) => { sleeps.push(ms); },
    fetch: async () => {
      calls += 1;
      return calls === 2 ? jsonResponse(searchPayload) : jsonResponse({ error: 'nope' }, 429);
    },
  });
  const recovered = await flaky.search({ keywords: 'alpha', maxResults: 1, region: 'us-en' });
  assert.deepEqual(recovered.hits.map((hit) => hit.title), ['Alpha']);
  assert.deepEqual(sleeps, [10]);

  const failing = createBfclSearxngProvider({
    baseUrl: 'http://searx.local',
    maxRetries: 1,
    baseDelayMs: 5,
    sleep: async () => {},
    fetch: async () => jsonResponse({}, 503),
  });
  await assert.rejects(failing.search({ keywords: 'a', maxResults: 1, region: 'us-en' }), /status 503/);

  const malformed = createBfclSearxngProvider({
    baseUrl: 'http://searx.local',
    maxRetries: 0,
    fetch: async () => jsonResponse({ nope: true }),
  });
  await assert.rejects(malformed.search({ keywords: 'a', maxResults: 1, region: 'us-en' }), /missing a results array/);

  const nonError = createBfclSearxngProvider({
    baseUrl: 'http://searx.local',
    maxRetries: 0,
    fetch: async () => { throw 'boom'; },
  });
  await assert.rejects(nonError.search({ keywords: 'a', maxResults: 1, region: 'us-en' }), /boom/);

  const defaultSleep = createBfclSearxngProvider({
    baseUrl: 'http://searx.local',
    maxRetries: 1,
    baseDelayMs: 1,
    fetch: (() => {
      let count = 0;
      return async () => {
        count += 1;
        return count === 1 ? jsonResponse({}, 500) : jsonResponse(searchPayload);
      };
    })(),
  });
  const afterSleep = await defaultSleep.search({ keywords: 'alpha', maxResults: 1, region: 'us-en' });
  assert.equal(afterSleep.hits.length, 1);

  const defaultFetch = createBfclSearxngProvider({ baseUrl: 'http://searx.local', maxRetries: 0 });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => jsonResponse({ results: [{ title: 'F', url: 'https://f.example', content: 'c' }] })) as never;
  try {
    const response = await defaultFetch.search({ keywords: 'alpha', maxResults: 1, region: 'us-en' });
    assert.deepEqual(response.hits, [{ title: 'F', link: 'https://f.example', snippet: 'c' }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SearXNG provider aborts a hanging request after its timeout', async () => {
  const hanging = createBfclSearxngProvider({
    baseUrl: 'http://searx.local',
    timeoutMs: 5,
    maxRetries: 0,
    fetch: (_url: string, init: { signal: AbortSignal }) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('request aborted')));
    }),
  });
  await assert.rejects(hanging.search({ keywords: 'alpha', maxResults: 1, region: 'us-en' }), /request aborted/);
});

test('web search executor validates provider, snippet flag, cache and timeout', () => {
  const provider = { name: 'test', search: async () => ({ hits: [] }) };
  assert.throws(() => createBfclWebSearchExecutor(null as never), /needs a provider with name and search/);
  assert.throws(() => createBfclWebSearchExecutor({ provider: { name: '', search: async () => ({ hits: [] }) }, showSnippet: true } as never), /needs a provider with name and search/);
  assert.throws(() => createBfclWebSearchExecutor({ provider: { name: 'x', search: 5 }, showSnippet: true } as never), /needs a provider with name and search/);
  assert.throws(() => createBfclWebSearchExecutor({ provider, showSnippet: 'yes' } as never), /boolean showSnippet/);
  assert.throws(() => createBfclWebSearchExecutor({ provider, showSnippet: true, cache: {} } as never), /cache must be a Map/);
  assert.throws(() => createBfclWebSearchExecutor({ provider, showSnippet: true, timeoutMs: 0 } as never), /timeoutMs must be a positive integer/);
  assert.throws(() => createBfclWebSearchExecutor({ provider, showSnippet: true, fetchText: 5 } as never), /fetchText must be a function/);
  for (const fetchRetries of [-1, 1.5, '2']) {
    assert.throws(
      () => createBfclWebSearchExecutor({ provider, showSnippet: true, fetchRetries } as never),
      /fetchRetries must be a non-negative integer/,
    );
  }
  for (const fetchRetryDelayMs of [-1, 1.5, '5']) {
    assert.throws(
      () => createBfclWebSearchExecutor({ provider, showSnippet: true, fetchRetryDelayMs } as never),
      /fetchRetryDelayMs must be a non-negative integer/,
    );
  }
});

test('web search executor returns BFCL-shaped tool results, caches queries and omits snippets when configured', async () => {
  const queries: Array<{ keywords: string; maxResults: number; region: string }> = [];
  const provider = {
    name: 'searxng',
    search: async (query: { keywords: string; maxResults: number; region: string }) => {
      queries.push(query);
      return {
        hits: [
          { title: 'Alpha', link: 'https://alpha.example', snippet: 'first' },
          { title: 'Beta', link: 'https://beta.example', snippet: 'second' },
        ],
      };
    },
  };
  const executor = createBfclWebSearchExecutor({ provider, showSnippet: true });
  const first = await executor.handle('search_engine_query("alpha beta", 1, "us-en")');
  assert.equal(first, resultString([
    { title: 'Alpha', href: 'https://alpha.example', body: 'first' },
  ]));
  const second = await executor.handle('search_engine_query(keywords="alpha beta", max_results=1, region="us-en")');
  assert.equal(second, first);
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0], { keywords: 'alpha beta', maxResults: 1, region: 'us-en' });
  assert.deepEqual(executor.stats(), {
    searches: 1, cacheHits: 1, fetchUrlRequests: 0, fetchCacheHits: 0, fetchCacheNormalizedHits: 0,
    fetchRetries: 0, fetchRetryRecoveries: 0, fetchRetryAfterWaits: 0,
    fetchStatuses: {}, fetchHostErrors: {}, fetchCapped: 0, hostPoliteness: null,
    errors: 0, errorKinds: zeroKinds, errorSamples: [],
  });

  const defaults = await executor.handle('search_engine_query("defaults")');
  assert.equal(defaults, resultString([
    { title: 'Alpha', href: 'https://alpha.example', body: 'first' },
    { title: 'Beta', href: 'https://beta.example', body: 'second' },
  ]));
  assert.deepEqual(queries[1], { keywords: 'defaults', maxResults: 10, region: 'wt-wt' });

  const noSnippet = createBfclWebSearchExecutor({ provider, showSnippet: false });
  const hidden = await noSnippet.handle('search_engine_query("alpha beta", 1, "us-en")');
  assert.equal(hidden, resultString([{ title: 'Alpha', href: 'https://alpha.example' }]));

  const sharedCache = new Map<string, string>();
  const one = createBfclWebSearchExecutor({ provider: { name: 'other', search: provider.search }, showSnippet: true, cache: sharedCache });
  await one.handle('search_engine_query("shared")');
  const two = createBfclWebSearchExecutor({ provider: { name: 'other', search: provider.search }, showSnippet: true, cache: sharedCache });
  await two.handle('search_engine_query("shared")');
  assert.equal(one.stats().searches, 1);
  assert.equal(two.stats().cacheHits, 1);

  assert.equal(await executor.handle('memory_append("text")'), null);
  assert.equal(await executor.handle('not a call'), null);
  assert.equal(await executor.handle(null), null);
});

test('web search executor rejects malformed calls and provider errors as BFCL error objects', async () => {
  let calls = 0;
  const executor = createBfclWebSearchExecutor({
    provider: {
      name: 'failing',
      search: async () => {
        calls += 1;
        if (calls === 1) throw new Error('upstream down');
        throw 'string failure';
      },
    },
    showSnippet: true,
  });
  const malformed = [
    'search_engine_query()',
    'search_engine_query(1)',
    'search_engine_query("x", 0)',
    'search_engine_query("x", 1.5)',
    'search_engine_query("x", 1, "")',
    'search_engine_query("x", 1, "us-en", "extra")',
    'search_engine_query(keywords="x", other=1)',
    'search_engine_query(query="x")',
    'search_engine_query(keywords="x", max_results="2")',
    'search_engine_query(keywords="x", region=5)',
  ];
  for (const call of malformed) {
    assert.equal(await executor.handle(call), resultString({ error: 'invalid search_engine_query arguments' }), call);
  }
  assert.equal(await executor.handle('search_engine_query("alpha")'), resultString({ error: 'upstream down' }));
  assert.equal(await executor.handle('search_engine_query("alpha")'), resultString({ error: 'string failure' }));
  assert.equal(executor.stats().errors, malformed.length + 2);
  assert.equal(executor.stats().searches, 2);
  assert.deepEqual(executor.stats().errorKinds, {
    ...zeroKinds, invalid_arguments: malformed.length, search_failure: 2,
  });
  assert.deepEqual(executor.stats().errorSamples, [
    'invalid search_engine_query arguments', 'upstream down', 'string failure',
  ]);
});

test('web search executor handles fetch_url_content modes, validation and failures', async () => {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const html = '<html><head><style>.x{color:red}</style><script>alert(1)</script></head>'
    + '<body><h1>Title</h1><p>Hello &amp; welcome &nbsp; here.</p>'
    + '<a href="https://link.example">Read <b>more</b></a>'
    + '<ul><li>One</li><li>Two</li></ul><br><div>End</div></body></html>';
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchText: async (url: string, headers: Record<string, string>) => {
      seen.push({ url, headers });
      return { ok: true, status: 200, text: async () => html };
    },
  });
  const raw = JSON.parse(await executor.handle('fetch_url_content("https://page.example", "raw")') as string) as { content: string };
  assert.equal(raw.content, html);
  assert.equal(seen[0]!.url, 'https://page.example');
  assert.match(seen[0]!.headers['User-Agent']!, /Chrome/);

  const markdown = JSON.parse(await executor.handle('fetch_url_content(url="https://page.example", mode="markdown")') as string) as { content: string };
  assert.match(markdown.content, /# Title/);
  assert.match(markdown.content, /\[Read more\]\(https:\/\/link\.example\)/);
  assert.match(markdown.content, /- One\n- Two/);

  const truncated = JSON.parse(await executor.handle('fetch_url_content("https://page.example", "truncate")') as string) as { content: string };
  assert.doesNotMatch(truncated.content, /alert/);
  assert.match(truncated.content, /Hello & welcome here\./);
  assert.deepEqual(executor.stats(), {
    searches: 0, cacheHits: 0, fetchUrlRequests: 3, fetchCacheHits: 0, fetchCacheNormalizedHits: 0,
    fetchRetries: 0, fetchRetryRecoveries: 0, fetchRetryAfterWaits: 0,
    fetchStatuses: { '200': 3 }, fetchHostErrors: {}, fetchCapped: 0, hostPoliteness: null,
    errors: 0, errorKinds: zeroKinds, errorSamples: [],
  });

  const invalid = [
    'fetch_url_content()',
    'fetch_url_content("ftp://page.example")',
    'fetch_url_content("https://page.example", "bad")',
    'fetch_url_content("https://page.example", "raw", "extra")',
    'fetch_url_content(url="https://page.example", other="raw")',
    'fetch_url_content(mode="raw")',
    'fetch_url_content(url=5)',
  ];
  for (const call of invalid) {
    assert.equal(await executor.handle(call), resultString({ error: 'Invalid URL or mode in fetch_url_content' }), call);
  }

  const failing = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchText: (async () => ({
      ok: false, status: 500, text: async () => 'ignored',
    })) as never,
  });
  assert.equal(
    await failing.handle('fetch_url_content("https://page.example")'),
    resultString({ error: 'An error occurred while fetching https://page.example: HTTP status 500' }),
  );

  let throwCount = 0;
  const throws = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchText: async () => {
      throwCount += 1;
      if (throwCount === 1) throw new Error('socket closed');
      throw 'plain';
    },
  });
  assert.equal(
    await throws.handle('fetch_url_content("https://page.example")'),
    resultString({ error: 'An error occurred while fetching https://page.example: socket closed' }),
  );
  assert.equal(
    await throws.handle('fetch_url_content("https://page.example")'),
    resultString({ error: 'An error occurred while fetching https://page.example: plain' }),
  );

  const defaultFetch = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true, status: 200, text: async () => '<p>Default &lt;ok&gt;</p>',
  })) as never;
  try {
    const response = JSON.parse(await defaultFetch.handle('fetch_url_content("https://page.example", "truncate")') as string) as { content: string };
    assert.equal(response.content, 'Default <ok>');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('default fetch_url_content client aborts a hanging request after its timeout', async () => {
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    timeoutMs: 5,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('url fetch aborted')));
  })) as never;
  try {
    const result = JSON.parse(await executor.handle('fetch_url_content("https://page.example")') as string) as { error: string };
    assert.match(result.error, /url fetch aborted/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('SearXNG provider fuses multiple engines with RRF and tolerates partial failures', async () => {
  const urls: string[] = [];
  const provider = createBfclSearxngProvider({
    baseUrl: 'http://searx.local',
    maxRetries: 0,
    engines: ['duckduckgo', 'bing', 'duckduckgo'],
    fetch: async (url: string) => {
      urls.push(url);
      if (url.includes('engines=bing')) return jsonResponse({ error: 'down' }, 503);
      return jsonResponse({
        results: [
          { title: 'A', url: 'https://a.example', content: 'a1' },
          { title: 'B', url: 'https://b.example', content: 'b1' },
        ],
      });
    },
  });
  const response = await provider.search({ keywords: 'q', maxResults: 2, region: 'wt-wt' });
  assert.equal(urls.length, 2);
  assert.match(urls[0]!, /engines=duckduckgo/);
  assert.match(urls[1]!, /engines=bing/);
  assert.deepEqual(response.hits.map((hit) => hit.link), ['https://a.example', 'https://b.example']);

  const bothDown = createBfclSearxngProvider({
    baseUrl: 'http://searx.local',
    maxRetries: 0,
    engines: ['duckduckgo', 'bing'],
    fetch: async () => jsonResponse({}, 503),
  });
  await assert.rejects(bothDown.search({ keywords: 'q', maxResults: 1, region: 'wt-wt' }), /status 503/);

  const nonError = createBfclSearxngProvider({
    baseUrl: 'http://searx.local',
    maxRetries: 0,
    engines: ['duckduckgo', 'bing'],
    fetch: async () => { throw 'plain-down'; },
  });
  await assert.rejects(nonError.search({ keywords: 'q', maxResults: 1, region: 'wt-wt' }), /plain-down/);
});

test('SearXNG provider validates engine lists', () => {
  const base = { baseUrl: 'http://x', fetch: async () => jsonResponse({ results: [] }) };
  assert.throws(() => createBfclSearxngProvider({ ...base, engines: [] } as never), /array of 1 to 5/);
  assert.throws(() => createBfclSearxngProvider({ ...base, engines: 'bing' } as never), /array of 1 to 5/);
  assert.throws(() => createBfclSearxngProvider({ ...base, engines: ['a', 'b', 'c', 'd', 'e', 'f'] } as never), /array of 1 to 5/);
  assert.throws(() => createBfclSearxngProvider({ ...base, engines: ['bing', ' '] } as never), /non-empty strings/);
  assert.throws(() => createBfclSearxngProvider({ ...base, engines: [5] } as never), /non-empty strings/);
});

test('web search executor validates fetchUserAgent and hostPoliteness options', () => {
  const provider = { name: 'test', search: async () => ({ hits: [] }) };
  for (const fetchUserAgent of ['', 'a\nb', 5, 'x'.repeat(513)]) {
    assert.throws(
      () => createBfclWebSearchExecutor({ provider, showSnippet: true, fetchUserAgent } as never),
      /fetchUserAgent must be a single-line non-empty string/,
    );
  }
  for (const hostPoliteness of [null, {}, { wait: () => 0 }, { wait: () => 0, report: () => true }, 5]) {
    assert.throws(
      () => createBfclWebSearchExecutor({ provider, showSnippet: true, hostPoliteness } as never),
      /hostPoliteness must provide wait, report and stats/,
    );
  }
});

test('polite fetch uses the configured User-Agent, pacer and per-host stats', async () => {
  const waits: string[] = [];
  const reports: Array<Record<string, unknown>> = [];
  const pacerStats = { waits: 1, waitedMs: 0, cooldowns: 1, cooldownWaits: 0, hosts: 1 };
  const pacer = {
    wait: async (host: string) => { waits.push(host); return 0; },
    report: (_host: string, response: Record<string, unknown>) => { reports.push(response); return true; },
    stats: () => pacerStats,
  };
  const headersSeen: Array<Record<string, string>> = [];
  let calls = 0;
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'test', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchUserAgent: 'OperonBenchmark/0.1 (https://github.com/AgentiX-E/operon)',
    hostPoliteness: pacer,
    maxContentChars: 20,
    fetchText: async (_url: string, headers: Record<string, string>) => {
      headersSeen.push(headers);
      calls += 1;
      if (calls === 1) {
        return {
          ok: false, status: 429, text: async () => '',
          headers: { get: (name: string) => (name === 'retry-after' ? '7' : null) },
        };
      }
      return { ok: true, status: 200, text: async () => 'abcdefghijklmnopqrstuvwxyz0123456789' };
    },
  });
  assert.equal(
    await executor.handle('fetch_url_content("https://EN.Wikipedia.org/wiki/X")'),
    resultString({ error: 'An error occurred while fetching https://EN.Wikipedia.org/wiki/X: HTTP status 429' }),
  );
  const second = JSON.parse(await executor.handle('fetch_url_content("https://en.wikipedia.org/wiki/Y")') as string) as { content: string };
  assert.equal(second.content, 'abcdefghijklmnopqrst\n[truncated 16 characters]');
  assert.equal(headersSeen[0]!['User-Agent'], 'OperonBenchmark/0.1 (https://github.com/AgentiX-E/operon)');
  assert.deepEqual(waits, ['en.wikipedia.org', 'en.wikipedia.org']);
  assert.deepEqual(reports, [
    { status: 429, retryAfterMs: 7000 },
    { status: 200, retryAfterMs: null },
  ]);
  const stats = executor.stats();
  assert.deepEqual(stats.fetchStatuses, { '429': 1, '200': 1 });
  assert.deepEqual(stats.fetchHostErrors, { 'en.wikipedia.org': 1 });
  assert.equal(stats.fetchCapped, 1);
  assert.deepEqual(stats.hostPoliteness, pacerStats);
});

test('HTML conversion helpers strip non-content and preserve readable structure', () => {
  assert.equal(
    bfclHtmlToText('<style>x{}</style><script>y()</script><div>A&nbsp;&amp;&nbsp;B</div><br><p>C &lt; D &gt; E &quot;q&quot; &#39;s&#39;</p>'),
    'A & B\nC < D > E "q" \'s\'',
  );
  assert.equal(
    bfclHtmlToMarkdown('<h2>Head</h2><ol><li><i>First</i></li></ol><a href="/rel">Link</a><p>Text</p>'),
    '## Head\n- First\n[Link](/rel)\nText',
  );
  assert.equal(bfclHtmlToText('<p>   </p>'), '');
  assert.equal(
    bfclHtmlToText('<p>Before</p><SCRIPT type="text/javascript">bad()</SCRIPT ><p>After</p>'),
    'Before\nAfter',
  );
  assert.equal(
    bfclHtmlToText('<p>Keep</p><script title="a > b">leak()</script><p>Tail</p>'),
    'Keep\nTail',
  );
  assert.equal(bfclHtmlToText('<p>Head</p><script>unterminated'), 'Head');
  assert.equal(bfclHtmlToText('<p>x &amp;lt; y</p>'), 'x &lt; y');
  assert.equal(bfclHtmlToText('<p>a < b and c > d</p>'), 'a < b and c > d');
  assert.equal(
    bfclHtmlToMarkdown('<a href="/x">L<b>abel</b></a><p>Done</p>'),
    '[Label](/x)\nDone',
  );
  assert.match(bfclHtmlToText('<p>a</p><script_>kept()</script_>'), /kept\(\)/);
  assert.equal(bfclHtmlToText('<script>x</scriptfoo>y</script><p>ok</p>'), 'ok');
  assert.equal(bfclHtmlToText('<p>a</p><script/>z'), 'a\nz');
  assert.equal(bfclHtmlToText('<p>a</p><div'), 'a\n<div');
  assert.equal(bfclHtmlToText('a <'), 'a <');
  assert.equal(bfclHtmlToText('a<script'), 'a');
  assert.equal(bfclHtmlToText('a<script>x</script'), 'a');
  assert.equal(bfclHtmlToText('<p>&#X41; &#1114112; &#xD800; &#65;</p>'), 'A &#1114112; &#xD800; A');
  assert.equal(bfclHtmlToText("<script type='x'>a</script><p>b</p>"), 'b');
  assert.equal(bfclHtmlToText('<script>x</script/><p>ok</p>'), 'ok');
});

test('fetch failures are bucketed by HTTP status, transport throw and body read failure', async () => {
  let mode = 'status';
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchText: async () => {
      if (mode === 'status') return { ok: false, status: 503, text: async () => 'ignored' };
      if (mode === 'read') return { ok: true, status: 200, text: async () => { throw new Error('body reset'); } };
      if (mode === 'read-string') return { ok: true, status: 200, text: async () => { throw 'plain reset'; } };
      return { ok: true, status: 200, text: async () => 'ok' };
    },
  });
  assert.equal(
    await executor.handle('fetch_url_content("https://a.test")'),
    resultString({ error: 'An error occurred while fetching https://a.test: HTTP status 503' }),
  );
  mode = 'read';
  assert.equal(
    await executor.handle('fetch_url_content("https://b.test")'),
    resultString({ error: 'An error occurred while fetching https://b.test: body reset' }),
  );
  mode = 'read-string';
  assert.equal(
    await executor.handle('fetch_url_content("https://d.test")'),
    resultString({ error: 'An error occurred while fetching https://d.test: plain reset' }),
  );
  mode = 'ok';
  assert.equal(await executor.handle('fetch_url_content("https://c.test")'), resultString({ content: 'ok' }));
  const stats = executor.stats();
  assert.equal(stats.errors, 3);
  assert.deepEqual(stats.errorKinds, { ...zeroKinds, fetch_http_status: 1, fetch_transport: 2 });
  assert.deepEqual(stats.errorSamples, [
    'An error occurred while fetching https://a.test: HTTP status 503',
    'An error occurred while fetching https://b.test: body reset',
    'An error occurred while fetching https://d.test: plain reset',
  ]);
});

test('bounded fetch retries recover retryable statuses and transport errors and stop at the budget', async () => {
  const sequence: Array<'429' | 'throw' | '503' | '403' | 'ok'> = ['429', 'throw', 'ok'];
  let calls = 0;
  const recovering = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchRetries: 2,
    fetchRetryDelayMs: 0,
    fetchText: async () => {
      const mode = sequence[calls];
      calls += 1;
      if (mode === '429') return { ok: false, status: 429, text: async () => 'limited' };
      if (mode === 'throw') throw new Error('socket reset');
      return { ok: true, status: 200, text: async () => 'recovered' };
    },
  });
  assert.equal(
    await recovering.handle('fetch_url_content("https://retry.test")'),
    resultString({ content: 'recovered' }),
  );
  assert.equal(calls, 3);
  const recoveredStats = recovering.stats();
  assert.equal(recoveredStats.fetchRetries, 2);
  assert.equal(recoveredStats.fetchRetryRecoveries, 1);
  assert.equal(recoveredStats.errors, 0);
  assert.equal(recoveredStats.fetchUrlRequests, 1);

  let exhaustedCalls = 0;
  const exhausted = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchRetries: 1,
    fetchRetryDelayMs: 1,
    fetchText: async () => {
      exhaustedCalls += 1;
      return { ok: false, status: 503, text: async () => 'busy' };
    },
  });
  assert.equal(
    await exhausted.handle('fetch_url_content("https://busy.test")'),
    resultString({ error: 'An error occurred while fetching https://busy.test: HTTP status 503' }),
  );
  assert.equal(exhaustedCalls, 2);
  assert.equal(exhausted.stats().fetchRetries, 1);
  assert.equal(exhausted.stats().fetchRetryRecoveries, 0);
  assert.equal(exhausted.stats().errorKinds.fetch_http_status, 1);

  let forbiddenCalls = 0;
  const forbidden = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchRetries: 2,
    fetchRetryDelayMs: 0,
    fetchText: async () => {
      forbiddenCalls += 1;
      return { ok: false, status: 403, text: async () => 'blocked' };
    },
  });
  assert.equal(
    await forbidden.handle('fetch_url_content("https://blocked.test")'),
    resultString({ error: 'An error occurred while fetching https://blocked.test: HTTP status 403' }),
  );
  assert.equal(forbiddenCalls, 1);
  assert.equal(forbidden.stats().fetchRetries, 0);
  assert.equal(forbidden.stats().fetchRetryRecoveries, 0);
});

test('invalid fetch arguments are counted separately from invalid search arguments', async () => {
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
  });
  await executor.handle('fetch_url_content()');
  await executor.handle('fetch_url_content("ftp://x")');
  await executor.handle('search_engine_query()');
  const stats = executor.stats();
  assert.equal(stats.errors, 3);
  assert.deepEqual(stats.errorKinds, { ...zeroKinds, fetch_invalid_url: 2, invalid_arguments: 1 });
  assert.deepEqual(stats.errorSamples, [
    'Invalid URL or mode in fetch_url_content', 'invalid search_engine_query arguments',
  ]);
});

test('error samples are capped at eight distinct entries and each sample at 200 characters', async () => {
  let attempt = 0;
  const executor = createBfclWebSearchExecutor({
    provider: {
      name: 'flaky',
      search: async () => {
        attempt += 1;
        if (attempt === 1) throw `${'x'.repeat(250)}-first-long-message`;
        throw new Error(`failure ${attempt}`);
      },
    },
    showSnippet: true,
  });
  for (let index = 0; index < 10; index += 1) {
    await executor.handle(`search_engine_query("q${index}")`);
  }
  const stats = executor.stats();
  assert.equal(stats.errors, 10);
  assert.equal(stats.errorKinds.search_failure, 10);
  assert.equal(stats.errorSamples.length, 8);
  assert.equal(stats.errorSamples[0], `${'x'.repeat(200)}…`);
  assert.equal(new Set(stats.errorSamples).size, 8);
  assert.equal(stats.errorSamples[7], 'failure 8');
});

test('maxContentChars truncates fetched content with a marker and keeps short bodies intact', async () => {
  const body = 'abcdefghij';
  const capped = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    maxContentChars: 4,
    fetchText: async () => ({ ok: true, status: 200, text: async () => body }),
  });
  const cut = JSON.parse(await capped.handle('fetch_url_content("https://page.test")') as string) as { content: string };
  assert.equal(cut.content, 'abcd\n[truncated 6 characters]');

  const exact = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    maxContentChars: 10,
    fetchText: async () => ({ ok: true, status: 200, text: async () => body }),
  });
  const kept = JSON.parse(await exact.handle('fetch_url_content("https://page.test")') as string) as { content: string };
  assert.equal(kept.content, body);

  const unlimited = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchText: async () => ({ ok: true, status: 200, text: async () => body }),
  });
  const full = JSON.parse(await unlimited.handle('fetch_url_content("https://page.test")') as string) as { content: string };
  assert.equal(full.content, body);

  const rejecting = [
    -1, '4',
  ];
  for (const maxContentChars of rejecting) {
    assert.throws(
      () => createBfclWebSearchExecutor({
        provider: { name: 'p', search: async () => ({ hits: [] }) },
        showSnippet: true,
        maxContentChars,
      }),
      /maxContentChars must be a non-negative integer/,
    );
  }
  assert.throws(
    () => createBfclWebSearchExecutor({
      provider: { name: 'p', search: async () => ({ hits: [] }) },
      showSnippet: true,
      maxContentChars: 1.5,
    }),
    /maxContentChars must be a non-negative integer/,
  );
});

test('stats returns defensive copies of the error buckets and samples', async () => {
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
  });
  await executor.handle('search_engine_query()');
  const first = executor.stats();
  first.errorKinds.invalid_arguments = 99;
  first.errorSamples.push('injected');
  const second = executor.stats();
  assert.equal(second.errorKinds.invalid_arguments, 1);
  assert.deepEqual(second.errorSamples, ['invalid search_engine_query arguments']);
});

test('an injected fetch cache serves repeated URL and mode lookups without refetching', async () => {
  let calls = 0;
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchCache: new Map<string, string>(),
    fetchText: async () => {
      calls += 1;
      return { ok: true, status: 200, text: async () => `<p>page ${calls}</p>` };
    },
  });
  const first = await executor.handle('fetch_url_content("https://a.test")');
  const second = await executor.handle('fetch_url_content("https://a.test")');
  assert.equal(second, first);
  assert.equal(calls, 1);
  assert.equal(first, resultString({ content: '<p>page 1</p>' }));

  const markdown = await executor.handle('fetch_url_content("https://a.test", "markdown")');
  assert.equal(calls, 2);
  assert.notEqual(markdown, first);
  const markdownAgain = await executor.handle('fetch_url_content(url="https://a.test", mode="markdown")');
  assert.equal(markdownAgain, markdown);
  assert.equal(calls, 2);

  const stats = executor.stats();
  assert.equal(stats.fetchUrlRequests, 4);
  assert.equal(stats.fetchCacheHits, 2);
  assert.equal(stats.errors, 0);
});

test('a fetch cache also serves cached failures without new network attempts', async () => {
  let calls = 0;
  const cache = new Map<string, string>();
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchCache: cache,
    fetchText: async () => {
      calls += 1;
      return { ok: false, status: 429, text: async () => 'slow down' };
    },
  });
  const first = await executor.handle('fetch_url_content("https://w.test")');
  const second = await executor.handle('fetch_url_content("https://w.test")');
  assert.equal(first, resultString({ error: 'An error occurred while fetching https://w.test: HTTP status 429' }));
  assert.equal(second, first);
  assert.equal(calls, 1);
  assert.equal(cache.size, 1);
  const stats = executor.stats();
  assert.equal(stats.errors, 1);
  assert.equal(stats.fetchCacheHits, 1);
  assert.equal(stats.errorKinds.fetch_http_status, 1);

  assert.throws(
    () => createBfclWebSearchExecutor({
      provider: { name: 'p', search: async () => ({ hits: [] }) },
      showSnippet: true,
      fetchCache: {},
    }),
    /fetchCache must be a Map/,
  );
});

test('normalizeFetchUrl canonicalizes equivalent URL forms without conflating different resources', () => {
  assert.equal(
    normalizeFetchUrl('HTTPS://WWW.Example.COM:443/wiki/Toyota/?b=2&a=1#History'),
    'https://example.com/wiki/Toyota?a=1&b=2',
  );
  assert.equal(
    normalizeFetchUrl('https://en.m.wikipedia.org/wiki/Toyota'),
    'https://en.wikipedia.org/wiki/Toyota',
  );
  assert.equal(
    normalizeFetchUrl('https://en.wikipedia.org/wiki/Toyota/#History'),
    'https://en.wikipedia.org/wiki/Toyota',
  );
  assert.equal(normalizeFetchUrl('https://en.mobile.wikipedia.org/wiki/Toyota'), 'https://en.wikipedia.org/wiki/Toyota');
  assert.equal(
    normalizeFetchUrl('https://example.com/a?tag=2&tag=1&b=1&a=2'),
    'https://example.com/a?a=2&b=1&tag=1&tag=2',
  );
  assert.equal(normalizeFetchUrl('https://example.com/a?tag=1&tag=1'), 'https://example.com/a?tag=1&tag=1');
  assert.equal(normalizeFetchUrl('https://example.com/a?tag=1&tag=2'), 'https://example.com/a?tag=1&tag=2');
  assert.equal(normalizeFetchUrl('https://example.com/a?b=1&a=1'), 'https://example.com/a?a=1&b=1');
  assert.equal(normalizeFetchUrl('https://example.com/a?b=1&a=1&a=1&tag=2&tag=1&tag=2'), 'https://example.com/a?a=1&a=1&b=1&tag=1&tag=2&tag=2');
  assert.equal(normalizeFetchUrl('https://m.wikipedia.org/wiki/Toyota'), 'https://wikipedia.org/wiki/Toyota');
  assert.equal(normalizeFetchUrl('https://mobile.example.com/a//b/'), 'https://example.com/a/b');
  assert.equal(normalizeFetchUrl('https://example.com/'), 'https://example.com/');
  assert.equal(normalizeFetchUrl('http://example.com:80/'), 'http://example.com/');
  assert.equal(normalizeFetchUrl('http://example.com:8080/Path'), 'http://example.com:8080/Path');
  assert.equal(normalizeFetchUrl('https://example.com/a?utm_source=x&utm_medium=y&fbclid=z'), 'https://example.com/a');
  assert.equal(normalizeFetchUrl('https://example.com/a?'), 'https://example.com/a');
  assert.equal(
    normalizeFetchUrl('https://en.wikipedia.org/w/index.php?title=Toyota&action=raw'),
    'https://en.wikipedia.org/w/index.php?action=raw&title=Toyota',
  );
  assert.equal(normalizeFetchUrl('ftp://example.com/a'), 'ftp://example.com/a');
  assert.equal(normalizeFetchUrl('not a url'), 'not a url');
  assert.equal(normalizeFetchUrl('  https://example.com/a  '), 'https://example.com/a');
  for (const sample of [
    'HTTPS://WWW.Example.COM:443/wiki/Toyota/?b=2&a=1#History',
    'https://en.m.wikipedia.org/wiki/Toyota',
    'https://example.com/a?utm_source=x&tag=2&tag=1',
  ]) {
    const once = normalizeFetchUrl(sample);
    assert.equal(normalizeFetchUrl(once), once, sample);
  }
});

test('fetchUrlNormalization serves equivalent URL forms from one fetch cache entry', async () => {
  const fetched: string[] = [];
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchCache: new Map<string, string>(),
    fetchUrlNormalization: true,
    fetchText: async (url: string) => {
      fetched.push(url);
      return { ok: true, status: 200, text: async () => `<p>${fetched.length}</p>` };
    },
  });
  const first = await executor.handle('fetch_url_content("https://en.m.wikipedia.org/wiki/Toyota#History")');
  const second = await executor.handle('fetch_url_content(url="https://en.wikipedia.org/wiki/Toyota/", mode="raw")');
  assert.equal(second, first);
  assert.deepEqual(fetched, ['https://en.m.wikipedia.org/wiki/Toyota#History']);
  const markdown = await executor.handle('fetch_url_content("https://en.wikipedia.org/wiki/Toyota", "markdown")');
  assert.notEqual(markdown, first);
  assert.equal(fetched.length, 2);
  const stats = executor.stats();
  assert.equal(stats.fetchUrlRequests, 3);
  assert.equal(stats.fetchCacheHits, 1);
  assert.equal(stats.fetchCacheNormalizedHits, 1);
  assert.equal(stats.errors, 0);
});

test('without fetchUrlNormalization different URL forms stay distinct cache entries', async () => {
  let calls = 0;
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchCache: new Map<string, string>(),
    fetchText: async () => {
      calls += 1;
      return { ok: true, status: 200, text: async () => `<p>${calls}</p>` };
    },
  });
  await executor.handle('fetch_url_content("https://en.wikipedia.org/wiki/Toyota")');
  await executor.handle('fetch_url_content("https://en.wikipedia.org/wiki/Toyota/#History")');
  assert.equal(calls, 2);
  const stats = executor.stats();
  assert.equal(stats.fetchCacheHits, 0);
  assert.equal(stats.fetchCacheNormalizedHits, 0);
});

test('fetchUrlNormalization validates its type and requires a fetch cache', () => {
  assert.throws(
    () => createBfclWebSearchExecutor({
      provider: { name: 'p', search: async () => ({ hits: [] }) },
      showSnippet: true,
      fetchUrlNormalization: 'yes',
    }),
    /fetchUrlNormalization must be a boolean/,
  );
  assert.throws(
    () => createBfclWebSearchExecutor({
      provider: { name: 'p', search: async () => ({ hits: [] }) },
      showSnippet: true,
      fetchUrlNormalization: true,
    }),
    /fetchUrlNormalization needs a fetchCache/,
  );
});

test('retryAfterDelayMs accepts delta-seconds and HTTP-date, clamps, and ignores other statuses', () => {
  const headers = (value: string | null) => ({ get: () => value });
  assert.equal(retryAfterDelayMs({ ok: false, status: 429, text: async () => '', headers: headers('10') }), 10000);
  assert.equal(retryAfterDelayMs({ ok: false, status: 503, text: async () => '', headers: headers(' 2 ') }), 2000);
  assert.equal(retryAfterDelayMs({ ok: false, status: 429, text: async () => '', headers: headers('999') }), 60000);
  assert.equal(
    retryAfterDelayMs(
      { ok: false, status: 429, text: async () => '', headers: headers('Wed, 21 Oct 2015 07:28:00 GMT') },
      Date.parse('Wed, 21 Oct 2015 07:27:30 GMT'),
    ),
    30000,
  );
  assert.equal(
    retryAfterDelayMs(
      { ok: false, status: 429, text: async () => '', headers: headers('Wed, 21 Oct 2015 07:28:00 GMT') },
      Date.parse('Wed, 21 Oct 2015 07:29:00 GMT'),
    ),
    null,
  );
  assert.equal(retryAfterDelayMs({ ok: false, status: 429, text: async () => '', headers: headers('soon') }), null);
  assert.equal(retryAfterDelayMs({ ok: false, status: 429, text: async () => '', headers: headers('') }), null);
  assert.equal(retryAfterDelayMs({ ok: false, status: 429, text: async () => '', headers: headers(null) }), null);
  assert.equal(retryAfterDelayMs({ ok: false, status: 429, text: async () => '' }), null);
  assert.equal(retryAfterDelayMs({ ok: false, status: 403, text: async () => '', headers: headers('10') }), null);
});

test('a 429 with Retry-After waits the advised delay instead of the exponential backoff', async () => {
  const waits: number[] = [];
  let calls = 0;
  const executor = createBfclWebSearchExecutor({
    provider: { name: 'p', search: async () => ({ hits: [] }) },
    showSnippet: true,
    fetchRetries: 2,
    fetchRetryDelayMs: 500,
    sleep: async (ms: number) => { waits.push(ms); },
    fetchText: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          status: 429,
          text: async () => 'slow down',
          headers: { get: (name: string) => (name.toLowerCase() === 'retry-after' ? '10' : null) },
        };
      }
      return { ok: true, status: 200, text: async () => 'page body' };
    },
  });
  assert.equal(
    await executor.handle('fetch_url_content("https://wiki.test")'),
    resultString({ content: 'page body' }),
  );
  assert.deepEqual(waits, [10000]);
  const stats = executor.stats();
  assert.equal(stats.fetchRetries, 1);
  assert.equal(stats.fetchRetryAfterWaits, 1);
  assert.equal(stats.fetchRetryRecoveries, 1);
  assert.equal(stats.errors, 0);

  assert.throws(
    () => createBfclWebSearchExecutor({
      provider: { name: 'p', search: async () => ({ hits: [] }) },
      showSnippet: true,
      sleep: 'soon',
    }),
    /web search sleep must be a function/,
  );
});
