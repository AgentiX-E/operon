import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, ApiSkillError, REQUEST_GOVERNOR_SCHEMA, REQUEST_GOVERNOR_DEFAULTS,
  REQUEST_GOVERNOR_MAX_PENALTY, createRequestGovernor, resolveRateLimiter,
  createChatClient, createEmbeddingClient, createToolCallClient,
} from '../../dist/skills/index.js';

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof ApiSkillError && error.code === code;
const asGovernorOptions = (value: unknown): Parameters<typeof createRequestGovernor>[0] =>
  value as Parameters<typeof createRequestGovernor>[0];

test('request governor exposes frozen defaults and validates every option', () => {
  assert.equal(REQUEST_GOVERNOR_SCHEMA, 'operon.apiskill.request-governor/v1');
  assert.equal(REQUEST_GOVERNOR_MAX_PENALTY, 4);
  assert.equal(Object.isFrozen(REQUEST_GOVERNOR_DEFAULTS), true);
  const governor = createRequestGovernor();
  assert.equal(governor.schema, REQUEST_GOVERNOR_SCHEMA);
  const stats = governor.stats();
  assert.equal(Object.isFrozen(governor), true);
  assert.equal(Object.isFrozen(stats), true);
  assert.deepEqual({ ...stats }, {
    schema: REQUEST_GOVERNOR_SCHEMA,
    maxRequests: REQUEST_GOVERNOR_DEFAULTS.maxRequests,
    effectiveMaxRequests: REQUEST_GOVERNOR_DEFAULTS.maxRequests,
    windowMs: REQUEST_GOVERNOR_DEFAULTS.windowMs,
    maxConcurrent: REQUEST_GOVERNOR_DEFAULTS.maxConcurrent,
    granted: 0, throttled: 0, waitedMs: 0, cooldownUntil: 0, active: 0,
  });

  assert.throws(() => createRequestGovernor(asGovernorOptions(null)), isCode(API_SKILL_ERRORS.INPUT));
  for (const bad of [
    { maxRequests: 0 }, { maxRequests: 1.5 }, { windowMs: 0 }, { maxConcurrent: 0 },
    { cooldownMs: -1 }, { cooldownMs: 200, maxCooldownMs: 100 }, { pollMs: 0 },
  ]) {
    assert.throws(() => createRequestGovernor(asGovernorOptions(bad)), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const bad of [{ now: 1 }, { sleep: 'x' }]) {
    assert.throws(() => createRequestGovernor(asGovernorOptions(bad)), isCode(API_SKILL_ERRORS.INPUT));
  }
});

test('request governor paces a sliding window and reports frozen stats', async () => {
  const clock = { t: 0 };
  const sleeps: number[] = [];
  const governor = createRequestGovernor({
    maxRequests: 2, windowMs: 1000, maxConcurrent: 4,
    now: () => clock.t,
    sleep: (ms: number) => { sleeps.push(ms); clock.t += ms; },
  });
  const r1 = await governor.acquire();
  const r2 = await governor.acquire();
  assert.deepEqual(sleeps, []);
  clock.t = 400;
  const r3 = await governor.acquire();
  assert.deepEqual(sleeps, [600]);
  assert.equal(clock.t, 1000);
  const stats = governor.stats();
  assert.equal(stats.granted, 3);
  assert.equal(stats.waitedMs, 600);
  assert.equal(stats.active, 3);
  r1();
  r2();
  r3();
  clock.t = 2500;
  const pruned = governor.stats();
  assert.equal(pruned.active, 0);
  assert.equal(pruned.granted, 3);
});

test('request governor enforces concurrency, idempotent release and default timers', async () => {
  const pending: Array<{ ms: number; resolve: () => void }> = [];
  const governor = createRequestGovernor({
    maxRequests: 10, windowMs: 1000, maxConcurrent: 1,
    now: () => 0,
    sleep: (ms: number) => new Promise<void>((resolve) => { pending.push({ ms, resolve }); }),
  });
  const r1 = await governor.acquire();
  const second = governor.acquire();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.ms, 10);
  r1();
  r1();
  assert.equal(governor.stats().active, 0);
  pending[0]!.resolve();
  const r2 = await second;
  assert.equal(governor.stats().active, 1);
  assert.equal(governor.stats().granted, 2);
  r2();
  assert.equal(governor.stats().active, 0);

  const real = createRequestGovernor({ maxConcurrent: 1, pollMs: 1 });
  const first = await real.acquire();
  setTimeout(() => { first(); }, 5);
  const released = await real.acquire();
  released();
  assert.equal(real.stats().granted, 2);
});

test('request governor applies additive-decrease cooldowns from Retry-After or backoff', async () => {
  const clock = { t: 0 };
  const governor = createRequestGovernor({
    maxRequests: 8, windowMs: 1000, maxConcurrent: 2, cooldownMs: 100, maxCooldownMs: 500,
    now: () => clock.t,
    sleep: (ms: number) => { clock.t += ms; },
  });
  governor.onRateLimit();
  assert.equal(governor.stats().effectiveMaxRequests, 4);
  assert.equal(governor.stats().cooldownUntil, 100);
  governor.onRateLimit(undefined);
  assert.equal(governor.stats().effectiveMaxRequests, 2);
  assert.equal(governor.stats().cooldownUntil, 200);
  governor.onRateLimit(Number.NaN);
  assert.equal(governor.stats().effectiveMaxRequests, 1);
  assert.equal(governor.stats().cooldownUntil, 400);
  governor.onRateLimit(-5);
  assert.equal(governor.stats().effectiveMaxRequests, 1);
  assert.equal(governor.stats().cooldownUntil, 500);
  assert.equal(governor.stats().throttled, 4);
  const release = await governor.acquire();
  assert.equal(clock.t, 500);
  assert.equal(governor.stats().waitedMs, 500);
  release();

  const second = { t: 0 };
  const explicit = createRequestGovernor({
    maxRequests: 4, windowMs: 1000, cooldownMs: 100, maxCooldownMs: 1000,
    now: () => second.t,
    sleep: (ms: number) => { second.t += ms; },
  });
  explicit.onRateLimit(700.2);
  assert.equal(explicit.stats().cooldownUntil, 701);
  explicit.onRateLimit(5);
  assert.equal(explicit.stats().cooldownUntil, 701);
  second.t = 1000;
  explicit.onRateLimit(2000);
  assert.equal(explicit.stats().cooldownUntil, 2000);
});

test('resolveRateLimiter accepts the structural contract and rejects malformed values', () => {
  assert.equal(resolveRateLimiter(undefined), null);
  const limiter = { acquire: async () => () => {}, onRateLimit: () => {} };
  assert.equal(resolveRateLimiter(limiter), limiter);
  for (const bad of [null, [], {}, { acquire: 1, onRateLimit: () => {} }, { acquire: async () => () => {} }]) {
    assert.throws(() => resolveRateLimiter(bad), isCode(API_SKILL_ERRORS.INPUT));
  }
});

test('chat, embedding and tool-call clients share a governor across real 429 retries', async () => {
  const hits = { chat: 0, embed: 0, tools: 0 };
  const server = createServer((req, res) => {
    req.resume();
    const path = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    const first = (key: 'chat' | 'embed' | 'tools'): boolean => {
      hits[key] += 1;
      if (hits[key] === 1) {
        res.statusCode = 429;
        res.setHeader('retry-after', '0');
        res.end('{}');
        return true;
      }
      return false;
    };
    if (path === '/chat') {
      if (first('chat')) return;
      res.end(JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    if (path === '/embed') {
      if (first('embed')) return;
      res.end(JSON.stringify({
        data: [{ index: 0, embedding: [1, 2, 3] }],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }));
      return;
    }
    if (path === '/tools') {
      if (first('tools')) return;
      res.end(JSON.stringify({
        choices: [{ message: { content: '{"done":true}' } }],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const clock = { t: 0 };
  const governor = createRequestGovernor({
    maxRequests: 100, windowMs: 1000, maxConcurrent: 4, cooldownMs: 100, maxCooldownMs: 500,
    now: () => clock.t,
    sleep: (ms: number) => { clock.t += ms; },
  });
  try {
    const chat = createChatClient({
      model: 'deepseek-chat', baseUrl, path: '/chat', maxRetries: 1, sleep: () => {}, rateLimiter: governor,
    });
    const chatResult = await chat.chat([{ role: 'user', content: 'hi' }]);
    assert.equal(chatResult.content, '{"ok":true}');
    assert.equal(chat.stats().requests, 2);
    assert.equal(chat.stats().rateLimited, 1);

    const embed = createEmbeddingClient({
      model: 'embedding-3', baseUrl, path: '/embed', maxRetries: 1, sleep: () => {}, rateLimiter: governor,
    });
    const vectors = await embed.embed(['hello']);
    assert.deepEqual([...vectors[0]!], [1, 2, 3]);
    assert.equal(embed.stats().requests, 2);
    assert.equal(embed.stats().rateLimited, 1);

    const tools = createToolCallClient({
      model: 'deepseek-chat', baseUrl, path: '/tools', maxRetries: 1, sleep: () => {}, rateLimiter: governor,
    });
    const call = await tools.call({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    assert.equal(call.content, '{"done":true}');
    assert.equal(tools.stats().requests, 2);
    assert.equal(tools.stats().rateLimited, 1);

    const stats = governor.stats();
    assert.equal(stats.throttled, 3);
    assert.equal(stats.granted, 6);
    assert.equal(stats.active, 0);
    assert.ok(stats.waitedMs > 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
});

test('clients reject malformed rate limiters and release their slot on transport failure', async () => {
  const base = { model: 'm', baseUrl: 'http://127.0.0.1:1' };
  assert.throws(() => createChatClient({ ...base, rateLimiter: {} }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createEmbeddingClient({ ...base, rateLimiter: [] }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createToolCallClient({ ...base, rateLimiter: 'x' }), isCode(API_SKILL_ERRORS.INPUT));

  const failing = (): Promise<never> => Promise.reject(new Error('boom'));
  const chatGovernor = createRequestGovernor({ now: () => 0, sleep: () => {} });
  const chat = createChatClient({ ...base, maxRetries: 0, fetchImpl: failing, rateLimiter: chatGovernor });
  await assert.rejects(chat.chat([{ role: 'user', content: 'hi' }]), isCode(API_SKILL_ERRORS.PLANNER_HTTP));
  assert.equal(chatGovernor.stats().active, 0);

  const embedGovernor = createRequestGovernor({ now: () => 0, sleep: () => {} });
  const embed = createEmbeddingClient({ ...base, maxRetries: 0, fetchImpl: failing, rateLimiter: embedGovernor });
  await assert.rejects(embed.embed(['hello']), isCode(API_SKILL_ERRORS.EMBEDDING_HTTP));
  assert.equal(embedGovernor.stats().active, 0);

  const toolGovernor = createRequestGovernor({ now: () => 0, sleep: () => {} });
  const tools = createToolCallClient({ ...base, maxRetries: 0, fetchImpl: failing, rateLimiter: toolGovernor });
  await assert.rejects(tools.call({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    isCode(API_SKILL_ERRORS.PLANNER_HTTP));
  assert.equal(toolGovernor.stats().active, 0);
});
