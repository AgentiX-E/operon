import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  VISION_PROVIDER_ERRORS, VISION_TEXT_CONTRACT,
} from '@agentix-e/operon-specs';
import {
  VisionAdapterError, VISION_ADAPTER_DEFAULTS, createNodeVisionRegistry,
  createOpenAICompatibleVisionProvider,
} from '../dist/index.js';
import type { VisionProvider } from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectAdapter = (fn: () => unknown, code: string, pattern?: RegExp): void => {
  assert.throws(fn, (error: unknown) => {
    if (!(error instanceof VisionAdapterError) || codeOf(error) !== code) return false;
    return pattern === undefined || pattern.test(error.message);
  });
};
const expectAdapterReject = async (
  fn: () => Promise<unknown>, code: string, pattern?: RegExp,
): Promise<void> => {
  await assert.rejects(fn, (error: unknown) => {
    if (!(error instanceof VisionAdapterError) || codeOf(error) !== code) return false;
    return pattern === undefined || pattern.test(error.message);
  });
};

const image: { kind: 'image'; source: { url: string } } = {
  kind: 'image',
  source: { url: 'https://example.test/shot.png' },
};

const jsonResponse = (payload: unknown, status = 200) => ({
  status,
  text: async () => JSON.stringify(payload),
});

const chatReply = (content: string, extras: Record<string, unknown> = {}) => jsonResponse({
  choices: [{ finish_reason: 'stop', message: { content }, ...extras }],
});

test('vision adapter validates options and exposes its contract shape', () => {
  assert.equal(VISION_ADAPTER_DEFAULTS.maxTokens, 512);
  assert.equal(VISION_ADAPTER_DEFAULTS.timeoutMs, 30000);
  for (const [options, pattern] of [
    [null, /options must be an object/],
    [[], /options must be an object/],
    [{ extra: 1, model: 'm', baseUrl: 'https://x.test' }, /unknown field extra/],
    [{ id: '', model: 'm', baseUrl: 'https://x.test' }, /id must be a non-empty string/],
    [{ model: '', baseUrl: 'https://x.test' }, /model must be a non-empty string/],
    [{ model: 'm' }, /baseUrl must be a non-empty string/],
    [{ model: 'm', baseUrl: 'https://x.test', path: 'chat' }, /path must start with/],
    [{ model: 'm', baseUrl: 'https://x.test', path: '/chat?x=1' }, /path must start with/],
    [{ model: 'm', baseUrl: 'https://x.test', apiKey: '' }, /apiKey must not be empty/],
    [{ model: 'm', baseUrl: 'https://x.test', apiKey: 7 }, /apiKey must be a string or a resolver function/],
    [{ model: 'm', baseUrl: 'https://x.test', timeoutMs: 0 }, /timeoutMs must be an integer/],
    [{ model: 'm', baseUrl: 'https://x.test', maxTokens: 4097 }, /maxTokens must be an integer/],
    [{ model: 'm', baseUrl: 'https://x.test', fetchImpl: 7 }, /fetchImpl must be a function/],
    [{ model: 'm', baseUrl: 'https://x.test', headers: [] }, /headers must be an object/],
    [{ model: 'm', baseUrl: 'https://x.test', headers: { a: 1 } }, /header a must be a string/],
  ] as Array<[unknown, RegExp]>) {
    expectAdapter(() => createOpenAICompatibleVisionProvider(options), VISION_PROVIDER_ERRORS.CONFIG, pattern);
  }
  const provider = createOpenAICompatibleVisionProvider({
    baseUrl: 'https://x.test/', model: 'vision-m', headers: { 'x-extra': 'yes' },
  });
  assert.equal(provider.id, 'openai-compatible-vision');
  assert.equal(provider.modelId, 'vision-m');
  assert.equal(provider.contract, VISION_TEXT_CONTRACT);
  assert.equal(provider.kind, 'remote');
  assert.deepEqual([...provider.capabilities], ['caption', 'ocr', 'labels', 'regions', 'grounding']);
  assert.equal(Object.isFrozen(provider), true);
});

test('annotate posts an OpenAI-compatible request with auth and parses the annotation', async () => {
  const calls: Array<{ url: string; init: Record<string, unknown> }> = [];
  const provider = createOpenAICompatibleVisionProvider({
    baseUrl: 'https://llm.example.test/v1/',
    path: '/chat/completions',
    apiKey: 'sk-secret',
    model: 'vision-m',
    maxTokens: 256,
    timeoutMs: 1000,
    headers: { 'x-tenant': 'demo' },
    fetchImpl: async (url: string, init: Record<string, unknown>) => {
      calls.push({ url, init });
      return chatReply('Here is the result: {"caption":"A button","labels":["b","a"]}');
    },
  });
  const annotation = await provider.annotate(image, { tasks: ['caption', 'labels'] });
  assert.equal(annotation.providerId, 'openai-compatible-vision');
  assert.equal(annotation.caption, 'A button');
  assert.deepEqual(annotation.labels, ['b', 'a']);
  assert.equal(Object.isFrozen(annotation), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://llm.example.test/v1/chat/completions');
  assert.equal(calls[0]!.init.method, 'POST');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer sk-secret');
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['x-tenant'], 'demo');
  const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
  assert.equal(body.model, 'vision-m');
  assert.equal(body.temperature, 0);
  assert.equal(body.max_tokens, 256);
  assert.ok(calls[0]!.init.signal instanceof AbortSignal);
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  assert.equal(messages[0]!.role, 'system');
  const content = messages[1]!.content as Array<Record<string, unknown>>;
  assert.equal(content[0]!.type, 'text');
  assert.deepEqual(content[1], { type: 'image_url', image_url: { url: 'https://example.test/shot.png' } });
});

test('apiKey resolvers work and secrets never leak into errors', async () => {
  let key = 'sk-resolver-secret';
  let seenAuth = '';
  const provider = createOpenAICompatibleVisionProvider({
    baseUrl: 'https://llm.example.test',
    apiKey: () => key,
    model: 'vision-m',
    fetchImpl: async (_url: string, init: Record<string, unknown>) => {
      seenAuth = String((init.headers as Record<string, string>).authorization);
      return chatReply('{"caption":"ok"}');
    },
  });
  await provider.annotate(image);
  assert.equal(seenAuth, 'Bearer sk-resolver-secret');
  key = '';
  await expectAdapterReject(
    () => provider.annotate(image),
    VISION_PROVIDER_ERRORS.CONFIG,
    /resolver returned no key/,
  );
  const failing = createOpenAICompatibleVisionProvider({
    baseUrl: 'https://llm.example.test',
    apiKey: 'sk-leak-me',
    model: 'vision-m',
    fetchImpl: async () => { throw new Error('boom sk-leak-me rejected'); },
  });
  await expectAdapterReject(
    () => failing.annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /vision request failed: boom \*\*\* rejected/,
  );
  const noSecret = createOpenAICompatibleVisionProvider({
    baseUrl: 'https://llm.example.test',
    model: 'vision-m',
    fetchImpl: async () => { throw new Error('plain failure'); },
  });
  await expectAdapterReject(
    () => noSecret.annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /vision request failed: plain failure/,
  );
});

test('image sources support bytes, local files and media type inference', async () => {
  const bodies: string[] = [];
  const provider = createOpenAICompatibleVisionProvider({
    baseUrl: 'https://llm.example.test',
    model: 'vision-m',
    fetchImpl: async (_url: string, init: Record<string, unknown>) => {
      bodies.push(String(init.body));
      return chatReply('{"caption":"ok"}');
    },
  });
  await provider.annotate({
    kind: 'image',
    source: { bytes: new Uint8Array([1, 2, 3]) },
  });
  const parsedBytes = JSON.parse(bodies[0]!) as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> };
  assert.equal(
    parsedBytes.messages[1]!.content[1]!.image_url!.url,
    `data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}`,
  );
  await provider.annotate({
    kind: 'image',
    source: { bytes: new Uint8Array([4, 5]) },
    mediaType: 'image/webp',
  });
  assert.match(bodies[1]!, /data:image\/webp;base64,/);

  const dir = mkdtempSync(join(tmpdir(), 'operon-vision-'));
  try {
    const png = join(dir, 'frame.png');
    writeFileSync(png, Buffer.from([9, 8, 7]));
    await provider.annotate({ kind: 'image', source: { path: png } });
    assert.match(bodies[2]!, /data:image\/png;base64,/);
    const odd = join(dir, 'frame.bin');
    writeFileSync(odd, Buffer.from([6]));
    await provider.annotate({ kind: 'image', source: { path: odd }, mediaType: 'image/gif' });
    assert.match(bodies[3]!, /data:image\/gif;base64,/);
    const unknown = join(dir, 'frame.raw');
    writeFileSync(unknown, Buffer.from([5]));
    await provider.annotate({ kind: 'image', source: { path: unknown } });
    assert.match(bodies[4]!, /data:image\/png;base64,/);
    await expectAdapterReject(
      () => provider.annotate({ kind: 'image', source: { path: join(dir, 'missing.png') } }),
      VISION_PROVIDER_ERRORS.FAILED,
      /vision image could not be read/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('frames are sent as one image part per frame', async () => {
  let body: { messages: Array<{ content: unknown[] }> } | null = null;
  const provider = createOpenAICompatibleVisionProvider({
    baseUrl: 'https://llm.example.test',
    model: 'vision-m',
    fetchImpl: async (_url: string, init: Record<string, unknown>) => {
      body = JSON.parse(String(init.body)) as { messages: Array<{ content: unknown[] }> };
      return chatReply('{"caption":"both frames"}');
    },
  });
  const annotation = await provider.annotate({
    kind: 'frames',
    frames: [
      { kind: 'image', source: { url: 'https://example.test/1.png' } },
      { kind: 'image', source: { url: 'https://example.test/2.png' } },
    ],
    timestamps: [0, 500],
  });
  assert.equal(annotation.caption, 'both frames');
  const content = body!.messages[1]!.content;
  assert.equal(content.length, 3);
  assert.deepEqual(content[2], { type: 'image_url', image_url: { url: 'https://example.test/2.png' } });
});

test('responses reject truncation, malformed envelopes and invalid annotations', async () => {
  const make = (response: unknown) => createOpenAICompatibleVisionProvider({
    baseUrl: 'https://llm.example.test',
    model: 'vision-m',
    fetchImpl: async () => response as { status: number; text(): Promise<string> },
  });
  await expectAdapterReject(
    () => make(jsonResponse({}, 500)).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /returned HTTP 500/,
  );
  await expectAdapterReject(
    () => make({ status: 200, text: async () => 'not-json' }).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /returned invalid JSON/,
  );
  await expectAdapterReject(
    () => make(jsonResponse({ choices: [] })).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /has no choices/,
  );
  await expectAdapterReject(
    () => make(jsonResponse({ choices: [7] })).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /has no choices/,
  );
  await expectAdapterReject(
    () => make(jsonResponse({
      choices: [{ finish_reason: 'length', message: { content: '{"caption":"cut' } }],
    })).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /was truncated/,
  );
  await expectAdapterReject(
    () => make(jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: 7 } }] })).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /has no text content/,
  );
  await expectAdapterReject(
    () => make(chatReply('no braces here')).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /not a JSON object/,
  );
  await expectAdapterReject(
    () => make(chatReply('{ bad json }')).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /not valid JSON/,
  );
  await expectAdapterReject(
    () => make(chatReply('[1,2]')).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /not a JSON object/,
  );
  await expectAdapterReject(
    () => make(chatReply('{"caption":7}')).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /invalid-annotation:/,
  );
  await expectAdapterReject(
    () => make({ status: 200, text: async () => 'x'.repeat(1048577) }).annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /too large/,
  );
});

test('invalid inputs and timed-out calls fail closed with config and failed codes', async () => {
  const provider = createOpenAICompatibleVisionProvider({
    baseUrl: 'https://llm.example.test',
    model: 'vision-m',
    timeoutMs: 10,
    fetchImpl: async () => new Promise(() => {}),
  });
  await expectAdapterReject(() => provider.annotate(null), VISION_PROVIDER_ERRORS.CONFIG, /invalid vision input/);
  await expectAdapterReject(
    () => provider.annotate(image, { tasks: ['thermal'] }),
    VISION_PROVIDER_ERRORS.CONFIG,
    /invalid vision input/,
  );
  await expectAdapterReject(
    () => provider.annotate(image),
    VISION_PROVIDER_ERRORS.FAILED,
    /timed out after 10ms/,
  );
});

test('node vision registry registers custom providers and routes annotations', async () => {
  const provider: VisionProvider = {
    id: 'custom-vision',
    capabilities: ['caption'],
    annotate: () => ({
      schema: 'operon.vision.annotation/1',
      providerId: 'custom-vision',
      capabilities: ['caption'],
      caption: 'custom result',
    }),
  };
  const registry = createNodeVisionRegistry([provider]);
  assert.equal(registry.list().length, 1);
  assert.equal(registry.resolve()?.id, 'custom-vision');
  const outcome = await registry.annotate(image as never);
  assert.equal(outcome.status, 'ready');
  assert.equal(outcome.annotation?.caption, 'custom result');
  assert.throws(
    () => createNodeVisionRegistry('nope' as never),
    (error: unknown) => codeOf(error) === VISION_PROVIDER_ERRORS.CONFIG
      && /providers must be an array/.test((error as Error).message),
  );
});
