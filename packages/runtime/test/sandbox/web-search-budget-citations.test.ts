import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SandboxError, SANDBOX_TOOL_ERRORS, WEB_SEARCH_ERRORS, WEB_SEARCH_CITATION_EXCERPT_MAX_CHARS,
  createWebSearchTool,
} from '../../dist/sandbox/index.js';
import type { ToolServices } from '../../dist/sandbox/index.js';
import { startServer, loopbackFetcher } from './fixtures/real-egress.ts';

const isCode = (code: string) => (error: unknown): boolean => error instanceof SandboxError && error.code === code;
const services: ToolServices = {
  now: () => 1_700_000_000_000,
  sleep: () => {},
  random: () => 0.5,
};

test('web_search maxUses budgets accepted invocations and reports usesRemaining', async () => {
  assert.equal(WEB_SEARCH_CITATION_EXCERPT_MAX_CHARS, 160);
  let calls = 0;
  const unlimited = createWebSearchTool({
    search: () => { calls += 1; return [{ title: 'T', url: 'https://a.example/1', snippet: 'one' }]; },
  }, services);
  const first = await unlimited.execute({ query: 'one' }, {});
  assert.equal(first.usesRemaining, null);
  assert.equal(calls, 1);

  const budgeted = createWebSearchTool({
    maxUses: 2,
    search: () => [{ title: 'T', url: 'https://a.example/1', snippet: 'one' }],
  }, services);
  await assert.rejects(budgeted.execute({ query: '' }, {}), isCode(SANDBOX_TOOL_ERRORS.INPUT));
  const a = await budgeted.execute({ query: 'one' }, {});
  assert.equal(a.usesRemaining, 1);
  const b = await budgeted.execute({ query: 'one' }, {});
  assert.equal(b.cached, true);
  assert.equal(b.usesRemaining, 0);
  await assert.rejects(budgeted.execute({ query: 'one' }, {}), (error: unknown) => {
    return isCode(WEB_SEARCH_ERRORS.USES_EXHAUSTED)(error)
      && (error as SandboxError).details.maxUses === 2;
  });

  for (const bad of [0, -1, 1.5, '2', 100001]) {
    assert.throws(() => createWebSearchTool({ maxUses: bad, search: () => [] }, services),
      isCode(SANDBOX_TOOL_ERRORS.CONFIG));
  }
});

test('web_search citations carry bounded character spans anchored at the query term', async () => {
  const tool = createWebSearchTool({
    search: () => [
      { title: 'Empty', url: 'https://a.example/empty', snippet: '' },
      { title: 'Hit', url: 'https://a.example/hit', snippet: 'prefix text needle and more' },
      { title: 'Cut', url: 'https://a.example/cut', snippet: `${'word '.repeat(60)}tail` },
      { title: 'NoSpace', url: 'https://a.example/nospace', snippet: 'x'.repeat(250) },
    ],
  }, services);
  const hit = await tool.execute({ query: 'needle' }, {});
  const citations = hit.citations as Array<Record<string, unknown>>;
  assert.deepEqual({ ...citations[0] }, {
    index: 1, title: 'Empty', url: 'https://a.example/empty', snippet: '',
    citedText: '', startChar: 0, endChar: 0,
  });
  assert.equal(citations[1]!.startChar, 12);
  assert.equal(citations[1]!.endChar, 'prefix text needle and more'.length);
  assert.equal(citations[1]!.citedText, 'needle and more');
  assert.equal(Object.isFrozen(citations[1]), true);

  const cut = await tool.execute({ query: 'ab cd' }, {});
  const cutCitations = cut.citations as Array<Record<string, unknown>>;
  const cutSnippet = cutCitations[2]!.snippet as string;
  const cutEnd = cutCitations[2]!.endChar as number;
  assert.equal(cutCitations[2]!.startChar, 0);
  assert.ok(cutEnd <= WEB_SEARCH_CITATION_EXCERPT_MAX_CHARS);
  assert.equal(cutSnippet[cutEnd], ' ');
  assert.equal(cutCitations[2]!.citedText, cutSnippet.slice(0, cutEnd));
  const noSpaceEnd = cutCitations[3]!.endChar as number;
  assert.equal(noSpaceEnd, WEB_SEARCH_CITATION_EXCERPT_MAX_CHARS);
  assert.equal((cutCitations[3]!.citedText as string).length, WEB_SEARCH_CITATION_EXCERPT_MAX_CHARS);
});

test('web_search HTML results expose citations and enforce maxUses over real HTTP', async () => {
  let hits = 0;
  const server = await startServer((_req, res) => {
    hits += 1;
    const body = '<html><body><div class="result"><a class="result__a" href="https://target.example/doc">Doc</a>'
      + '<a class="result__snippet">intro alpha searchterm omega</a></div></body></html>';
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(body);
  });
  try {
    const tool = createWebSearchTool({
      endpoint: `${server.origin}/html/`,
      maxUses: 1,
    }, { ...services, fetch: loopbackFetcher() });
    const output = await tool.execute({ query: 'searchterm' }, {});
    assert.equal(hits, 1);
    assert.equal(output.usesRemaining, 0);
    const citation = (output.citations as Array<Record<string, unknown>>)[0]!;
    assert.equal(citation.url, 'https://target.example/doc');
    assert.equal(citation.citedText, 'searchterm omega');
    assert.equal(citation.startChar, 'intro alpha '.length);
    await assert.rejects(tool.execute({ query: 'searchterm' }, {}),
      isCode(WEB_SEARCH_ERRORS.USES_EXHAUSTED));
    assert.equal(hits, 1);
  } finally {
    await server.close();
  }
});
