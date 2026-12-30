import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SandboxError, SANDBOX_TOOL_ERRORS, WEB_SEARCH_ERRORS, WEB_SEARCH_RRF_K,
  WEB_SEARCH_READABILITY_MIN_CHARS, createWebSearchTool,
} from '../../dist/sandbox/index.js';
import type { EgressFetcher, ToolServices } from '../../dist/sandbox/index.js';
import { startServer, loopbackFetcher } from './fixtures/real-egress.ts';

const isCode = (code: string) => (error: unknown): boolean => error instanceof SandboxError && error.code === code;

interface Harness {
  readonly tool: ReturnType<typeof createWebSearchTool>;
  readonly sleeps: number[];
  setNow(value: number): void;
}

function harness(options: Record<string, unknown>, fetch?: EgressFetcher): Harness {
  const sleeps: number[] = [];
  let now = 1_700_000_000_000;
  const services: ToolServices = {
    ...(fetch === undefined ? {} : { fetch }),
    now: () => now,
    sleep: (ms: number) => { sleeps.push(ms); now += ms; },
    random: () => 0.5,
  };
  const tool = createWebSearchTool(options, services);
  return { tool, sleeps, setNow: (value: number) => { now = value; } };
}

interface LinkSpec {
  readonly url: string;
  readonly title?: string;
  readonly snippet?: string | null;
}

function htmlResults(links: readonly LinkSpec[]): string {
  return `<html><body>${links.map((link) => {
    const anchor = `<a class="result__a" href="${link.url}">${link.title ?? 'Title'}</a>`;
    if (link.snippet === null) return `<div class="result">${anchor}</div>`;
    return `<div class="result">${anchor}<a class="result__snippet">${link.snippet ?? 'Snippet'}</a></div>`;
  }).join('')}</body></html>`;
}

test('web_search exposes RRF and readability constants with stable default output shape', () => {
  assert.equal(WEB_SEARCH_RRF_K, 60);
  assert.equal(WEB_SEARCH_READABILITY_MIN_CHARS, 200);
  const { tool } = harness({
    search: () => [
      { title: 'One', url: 'https://one.example/a', snippet: 'first' },
      { title: 'Two', url: 'https://two.example/b', snippet: 'second' },
    ],
  });
  return tool.execute({ query: 'q' }, {}).then((output) => {
    assert.equal(output.domainPolicy, null);
    assert.equal('engines' in output, false);
    assert.equal('fusion' in output, false);
    const citations = output.citations as Array<Record<string, unknown>>;
    assert.equal(Object.isFrozen(citations), true);
    assert.equal(citations.length, 2);
    assert.deepEqual({ ...citations[0] }, {
      index: 1, title: 'One', url: 'https://one.example/a', snippet: 'first',
      citedText: 'first', startChar: 0, endChar: 5,
    });
    assert.equal(citations[1]!.index, 2);
    assert.equal(Object.isFrozen(citations[1]), true);
  });
});

test('web_search allow and deny domain policies filter backend and parsed results', async () => {
  const backend = harness({
    domains: { allow: ['Example.COM', 'example.com'] },
    search: () => [
      { title: 'A', url: 'https://www.example.com/a', snippet: 's' },
      { title: 'B', url: 'https://example.com/b', snippet: 's' },
      { title: 'C', url: 'https://evil.org/c', snippet: 's' },
      { title: 'D', url: 'https://notexample.com/d', snippet: 's' },
    ],
  });
  const allowed = await backend.tool.execute({ query: 'q' }, {});
  assert.deepEqual((allowed.results as Array<{ url: string }>).map((entry) => entry.url), [
    'https://www.example.com/a', 'https://example.com/b',
  ]);
  assert.equal(Object.isFrozen(allowed.domainPolicy), true);
  assert.deepEqual({ ...(allowed.domainPolicy as Record<string, unknown>) }, { allow: ['example.com'] });
  assert.equal((allowed.citations as unknown[]).length, 2);

  const denied = harness({
    domains: { deny: ['Blocked.Example'] },
    search: () => [
      { title: 'Blocked', url: 'https://blocked.example/x', snippet: 's' },
      { title: 'Sub', url: 'https://sub.blocked.example/y', snippet: 's' },
      { title: 'Other', url: 'https://blocked.example.org/z', snippet: 's' },
      { title: 'Kept', url: 'https://kept.example/w', snippet: 's' },
    ],
  });
  const deniedOutput = await denied.tool.execute({ query: 'q' }, {});
  assert.deepEqual((deniedOutput.results as Array<{ url: string }>).map((entry) => entry.url), [
    'https://blocked.example.org/z', 'https://kept.example/w',
  ]);
  assert.deepEqual({ ...(deniedOutput.domainPolicy as Record<string, unknown>) }, { deny: ['blocked.example'] });

  let base = '';
  const server = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(htmlResults([
      { url: 'https://blocked.example/parse', title: 'Blocked' },
      { url: `${base}/kept-one`, title: 'Kept one' },
      { url: 'https://blocked.sub.example/parse', title: 'Blocked sub' },
      { url: `${base}/kept-two`, title: 'Kept two' },
    ]));
  });
  base = server.origin;
  try {
    const parsed = harness({
      endpoint: `${server.origin}/search`,
      domains: { deny: ['blocked.example', 'blocked.sub.example'] },
      limit: 2, cache: false, retry: false,
    }, loopbackFetcher());
    const output = await parsed.tool.execute({ query: 'q' }, {});
    assert.deepEqual((output.results as Array<{ url: string }>).map((entry) => entry.url), [
      `${server.origin}/kept-one`, `${server.origin}/kept-two`,
    ]);
  } finally {
    await server.close();
  }
});

test('web_search domain policy validation rejects malformed configuration', () => {
  const fetch = loopbackFetcher();
  const run = (domains: unknown) => () => createWebSearchTool({
    endpoint: 'http://127.0.0.1:1/search', domains, cache: false, retry: false,
  }, { fetch, now: () => 0, sleep: () => undefined, random: () => 0.5 });
  for (const bad of [
    null, [], 'example.com', { unknown: ['example.com'] }, {},
    { allow: ['example.com'], deny: ['other.com'] },
    { allow: 'example.com' }, { allow: [] }, { allow: [5] },
    { allow: ['bad domain'] }, { allow: ['-bad.example'] },
    { allow: ['a'.repeat(254)] }, { deny: [] },
  ]) {
    assert.throws(run(bad), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  }
  const ok = createWebSearchTool({
    endpoint: 'http://127.0.0.1:1/search', domains: { allow: ['Example.com', 'example.com'] },
  }, { fetch, now: () => 0, sleep: () => undefined, random: () => 0.5 });
  assert.equal(ok.name, 'web_search');
});

test('web_search endpoints configuration validation rejects malformed configuration', () => {
  const fetch = loopbackFetcher();
  const base = { fetch, now: () => 0, sleep: () => undefined, random: () => 0.5 };
  for (const bad of [
    null, [], 'http://a.example/', [7],
    ['http://only-one.example/'],
    ['http://a.example/', 'http://a.example/'],
    ['http://a.example/', 'ftp://b.example/'],
    ['http://a.example/', 'http://b.example/', 'http://c.example/', 'http://d.example/',
      'http://e.example/', 'http://f.example/'],
  ]) {
    assert.throws(() => createWebSearchTool({ endpoints: bad }, base), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  }
  assert.throws(() => createWebSearchTool({
    endpoint: 'http://a.example/', endpoints: ['http://b.example/', 'http://c.example/'],
  }, base), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  assert.throws(() => createWebSearchTool({
    search: () => [], endpoints: ['http://b.example/', 'http://c.example/'],
  }, base), isCode(SANDBOX_TOOL_ERRORS.CONFIG));
});

test('web_search multi-engine RRF fuses rankings, fills snippets and reports engines', async () => {
  const serverA = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(htmlResults([
      { url: 'https://target.example/a', title: 'A title', snippet: null },
      { url: 'https://target.example/b', title: 'B title' },
      { url: 'https://target.example/c', title: 'C title' },
    ]));
  });
  const serverB = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(htmlResults([
      { url: 'https://target.example/b', title: 'B title' },
      { url: 'https://target.example/a', title: 'A title', snippet: 'filled snippet' },
      { url: 'https://target.example/d', title: 'D title' },
    ]));
  });
  try {
    const { tool } = harness({
      endpoints: [`${serverA.origin}/search`, `${serverB.origin}/search`],
      limit: 4, maxResults: 4, cache: false, retry: false,
    }, loopbackFetcher());
    const output = await tool.execute({ query: 'rank' }, {});
    const results = output.results as Array<Record<string, string>>;
    assert.deepEqual(results.map((entry) => entry.url), [
      'https://target.example/a', 'https://target.example/b',
      'https://target.example/c', 'https://target.example/d',
    ]);
    assert.equal(results[0]!.snippet, 'filled snippet');
    assert.equal(results[0]!.title, 'A title');
    assert.equal(results[2]!.snippet, 'Snippet');
    assert.equal(Object.isFrozen(output.fusion), true);
    assert.deepEqual({ ...(output.fusion as Record<string, unknown>) }, {
      algorithm: 'rrf', k: 60, contributors: 2,
    });
    const engines = output.engines as Array<Record<string, unknown>>;
    assert.equal(Object.isFrozen(engines), true);
    assert.equal(engines.length, 2);
    assert.equal(Object.isFrozen(engines[0]), true);
    assert.deepEqual({ ...engines[0] }, {
      endpoint: `${serverA.origin}/search`, ok: true, results: 3, attempts: 1, error: null,
    });
    assert.equal(engines[1]!.ok, true);
    assert.equal(engines[1]!.results, 3);
    assert.equal(output.attempts, 2);
    assert.equal((output.citations as unknown[]).length, 4);

    const bounded = await tool.execute({ query: 'rank', limit: 2 }, {});
    assert.equal((bounded.results as unknown[]).length, 2);
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('web_search multi-engine tolerates partial failures across HTTP, rate limit, challenge and transport', async () => {
  let baseGood = '';
  const good = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(htmlResults([{ url: `${baseGood}/ok`, title: 'Good', snippet: 's' }]));
  });
  baseGood = good.origin;
  const failing = await startServer((req, res) => {
    if (req.url?.startsWith('/http')) {
      res.writeHead(503, { 'content-type': 'text/html', 'retry-after': '0' });
      res.end('unavailable');
    } else if (req.url?.startsWith('/limited')) {
      res.writeHead(429, { 'content-type': 'text/html', 'retry-after': '0' });
      res.end('slow down');
    } else {
      res.writeHead(403, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' });
      res.end('<title>Just a moment</title>');
    }
  });
  try {
    const scenarios: Array<{ path: string; code: string; status: number }> = [
      { path: '/http', code: WEB_SEARCH_ERRORS.HTTP, status: 503 },
      { path: '/limited', code: WEB_SEARCH_ERRORS.RATE_LIMITED, status: 429 },
      { path: '/challenge', code: WEB_SEARCH_ERRORS.BOT_CHALLENGE, status: 403 },
    ];
    for (const scenario of scenarios) {
      const { tool } = harness({
        endpoints: [`${good.origin}/search`, `${failing.origin}${scenario.path}`],
        cache: false, retry: false, limit: 1, maxResults: 1,
      }, loopbackFetcher());
      const output = await tool.execute({ query: 'partial' }, {});
      assert.equal((output.results as unknown[]).length, 1);
      assert.equal(output.attempts, 2);
      assert.deepEqual({ ...(output.fusion as Record<string, unknown>) }, {
        algorithm: 'rrf', k: 60, contributors: 1,
      });
      const engines = output.engines as Array<Record<string, any>>;
      assert.equal(engines[0]!.ok, true);
      assert.equal(engines[1]!.ok, false);
      assert.equal(engines[1]!.results, 0);
      assert.equal(engines[1]!.error.code, scenario.code);
      assert.equal(engines[1]!.error.status, scenario.status);
    }

    const transport = harness({
      endpoints: [`${good.origin}/search`, 'http://127.0.0.1:1/search'],
      cache: false, retry: false, limit: 1, maxResults: 1,
    }, loopbackFetcher());
    const transportOutput = await transport.tool.execute({ query: 'partial' }, {});
    const transportEngines = transportOutput.engines as Array<Record<string, any>>;
    assert.equal(transportEngines[1]!.ok, false);
    assert.equal(transportEngines[1]!.error.code, WEB_SEARCH_ERRORS.TRANSPORT);
    assert.equal(transportEngines[1]!.error.status, null);
    assert.equal(transportEngines[1]!.attempts, 1);
  } finally {
    await good.close();
    await failing.close();
  }
});

test('web_search multi-engine fails with the prioritised error when every engine fails', async () => {
  const failing = await startServer((req, res) => {
    if (req.url?.startsWith('/http-a')) {
      res.writeHead(503, { 'content-type': 'text/html' });
      res.end('a');
    } else if (req.url?.startsWith('/http-b')) {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('b');
    } else if (req.url?.startsWith('/limited')) {
      res.writeHead(429, { 'content-type': 'text/html' });
      res.end('slow');
    } else {
      res.writeHead(403, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' });
      res.end('<title>Attention Required</title>');
    }
  });
  const run = async (paths: string[], code: string) => {
    const { tool } = harness({
      endpoints: paths.map((path) => (path.startsWith('http') ? path : `${failing.origin}${path}`)),
      cache: false, retry: false,
    }, loopbackFetcher());
    await assert.rejects(tool.execute({ query: 'fail' }, {}), (error: unknown) => {
      assert.equal(error instanceof SandboxError, true);
      const sandboxError = error as SandboxError;
      assert.equal(sandboxError.code, code);
      assert.equal(sandboxError.details.attempts, paths.length);
      const engines = sandboxError.details.engines as unknown[];
      assert.equal(engines.length, paths.length);
      return true;
    });
  };
  try {
    await run(['/http-a', '/limited'], WEB_SEARCH_ERRORS.RATE_LIMITED);
    await run(['/challenge', '/limited'], WEB_SEARCH_ERRORS.BOT_CHALLENGE);
    await run(['/http-a', '/http-b'], WEB_SEARCH_ERRORS.HTTP);
    await run(['http://127.0.0.1:1/a', 'http://127.0.0.1:2/b'], WEB_SEARCH_ERRORS.TRANSPORT);
  } finally {
    await failing.close();
  }
});

test('web_search multi-engine caches fused results and degrades to stale cache on total failure', async () => {
  let hitsA = 0;
  let hitsB = 0;
  let failing = false;
  let baseA = '';
  const serverA = await startServer((_req, res) => {
    hitsA += 1;
    if (failing) {
      res.writeHead(429, { 'content-type': 'text/html' });
      res.end('slow');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(htmlResults([{ url: `${baseA}/a`, title: 'A', snippet: 's' }]));
  });
  baseA = serverA.origin;
  const serverB = await startServer((_req, res) => {
    hitsB += 1;
    if (failing) {
      res.writeHead(503, { 'content-type': 'text/html' });
      res.end('down');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(htmlResults([{ url: `${baseA}/a`, title: 'A', snippet: 'b' }]));
  });
  try {
    const h = harness({
      endpoints: [`${serverA.origin}/search`, `${serverB.origin}/search`],
      cache: { ttlMs: 1000, maxEntries: 4 }, retry: false, limit: 1, maxResults: 1,
    }, loopbackFetcher());
    const first = await h.tool.execute({ query: 'cache' }, {});
    assert.equal(first.cached, false);
    assert.equal(first.attempts, 2);
    assert.equal(hitsA, 1);
    assert.equal(hitsB, 1);

    const second = await h.tool.execute({ query: 'CACHE' }, {});
    assert.equal(second.cached, true);
    assert.equal(second.attempts, 0);
    assert.deepEqual(second.results, first.results);
    assert.deepEqual({ ...(second.fusion as Record<string, unknown>) }, {
      algorithm: 'rrf', k: 60, contributors: 2,
    });
    assert.equal((second.engines as Array<Record<string, unknown>>).length, 2);
    assert.equal(hitsA, 1);
    assert.equal(hitsB, 1);

    failing = true;
    h.setNow(1_700_000_002_000);
    const degraded = await h.tool.execute({ query: 'cache' }, {});
    assert.equal(degraded.cached, true);
    assert.deepEqual(degraded.results, first.results);
    assert.equal(Object.isFrozen(degraded.degraded), true);
    const detail = degraded.degraded as Record<string, unknown>;
    assert.equal(detail.cachedFallback, true);
    assert.equal(detail.code, WEB_SEARCH_ERRORS.RATE_LIMITED);
    assert.equal(detail.status, 429);
    assert.equal(degraded.attempts, 2);
    assert.equal((degraded.engines as Array<Record<string, unknown>>).length, 2);
    assert.deepEqual({ ...(degraded.fusion as Record<string, unknown>) }, {
      algorithm: 'rrf', k: 60, contributors: 2,
    });
    assert.equal(hitsA, 2);
    assert.equal(hitsB, 2);
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('web_search readability extraction prefers main containers and paragraphs', async () => {
  let base = '';
  const server = await startServer((req, res) => {
    if (req.url?.startsWith('/search')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(htmlResults([
        { url: `${base}/article`, title: 'Article' },
        { url: `${base}/paragraphs`, title: 'Paragraphs' },
        { url: `${base}/short`, title: 'Short' },
      ]));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/article') {
      res.end('<title>Art</title><body><nav>NAV-MARKER</nav>'
        + `<article><p>${'article words '.repeat(20)}</p></article>`
        + '<footer>FOOT-MARKER</footer></body>');
    } else if (req.url === '/paragraphs') {
      res.end('<title>Par</title><body><main>short main</main>'
        + `<p>${'paragraph text '.repeat(20)}</p><p>   </p></body>`);
    } else {
      res.end('<title>Short Page</title><article>tiny</article>');
    }
  });
  base = server.origin;
  try {
    const { tool } = harness({
      endpoint: `${server.origin}/search`, cache: false, retry: false, maxContentChars: 2000,
    }, loopbackFetcher());
    const output = await tool.execute({ query: 'read', readTop: 3 }, {});
    const pages = output.pages as Array<Record<string, any>>;
    assert.equal(pages.length, 3);
    assert.equal(pages[0]!.ok, true);
    assert.equal(pages[0]!.title, 'Art');
    assert.match(String(pages[0]!.content), /^article words/);
    assert.equal(String(pages[0]!.content).includes('NAV-MARKER'), false);
    assert.equal(String(pages[0]!.content).includes('FOOT-MARKER'), false);

    assert.equal(pages[1]!.ok, true);
    assert.match(String(pages[1]!.content), /^paragraph text/);
    assert.equal(String(pages[1]!.content).includes('short main'), false);

    assert.equal(pages[2]!.ok, true);
    assert.equal(pages[2]!.title, 'Short Page');
    assert.match(String(pages[2]!.content), /tiny/);
    assert.equal(pages[2]!.truncated, false);
  } finally {
    await server.close();
  }
});
