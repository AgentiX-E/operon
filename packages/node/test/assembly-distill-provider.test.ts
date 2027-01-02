import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RESOURCE2SKILL_ERRORS, SKILL_DISTILL_SCHEMA,
} from '@agentix-e/operon-specs';
import {
  DISTILL_ADAPTER_DEFAULTS, DistillAdapterError, createOpenAICompatibleDistillProvider,
} from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

const expectAdapter = (fn: () => unknown, code: string, pattern?: RegExp): void => {
  assert.throws(fn, (error: unknown) => {
    if (!(error instanceof DistillAdapterError) || codeOf(error) !== code) return false;
    return pattern === undefined || pattern.test(error.message);
  });
};

const expectAdapterReject = async (
  fn: () => Promise<unknown>, code: string, pattern?: RegExp,
): Promise<void> => {
  await assert.rejects(fn, (error: unknown) => {
    if (!(error instanceof DistillAdapterError) || codeOf(error) !== code) return false;
    return pattern === undefined || pattern.test(error.message);
  });
};

const EVIDENCE = {
  kind: 'article',
  source: 'https://example.test/orders',
  title: 'Order guide',
  digest: 'abc123',
  text: 'Fetch orders from the API and report them.',
  segments: [{ locator: 'paragraph:0', kind: 'paragraph', text: 'Fetch orders from the API and report them.' }],
  files: [],
  frames: [],
  annotations: [],
  operations: [],
  catalogDigest: null,
};

const request = (overrides: Record<string, unknown> = {}) => ({
  resourceKind: 'article',
  evidence: EVIDENCE,
  domainTree: ['docs', 'orders'],
  constraints: { maxChars: 1200, maxSteps: 4 },
  ...overrides,
});

const envelope = (content: unknown, finish = 'stop') => JSON.stringify({
  choices: [{ finish_reason: finish, message: { content } }],
});

const okFetch = (content: unknown = JSON.stringify({ schema: SKILL_DISTILL_SCHEMA, name: 'order-guide' })) =>
  async (): Promise<{ status: number; text(): Promise<string> }> => ({
    status: 200,
    text: async () => envelope(content),
  });

const CANDIDATE = {
  schema: SKILL_DISTILL_SCHEMA,
  name: 'order-guide',
  description: 'Fetch and report orders.',
  whenToUse: 'Use for order questions.',
  kind: 'reference',
  steps: [{ description: 'Read the orders', evidence: ['paragraph:0'] }],
};

test('distill adapter validates options and exposes its contract shape', async () => {
  assert.equal(DISTILL_ADAPTER_DEFAULTS.id, 'openai-compatible-distill');
  assert.equal(DISTILL_ADAPTER_DEFAULTS.path, '/chat/completions');
  assert.equal(DISTILL_ADAPTER_DEFAULTS.timeoutMs, 30000);
  assert.equal(DISTILL_ADAPTER_DEFAULTS.maxTokens, 4096);
  for (const [options, pattern] of [
    [null, /options must be an object/],
    [[], /options must be an object/],
    [{ baseUrl: 'https://x.test', model: 'm', extra: 1 }, /unknown field extra/],
    [{ id: '', baseUrl: 'https://x.test', model: 'm' }, /id must be a non-empty string/],
    [{ baseUrl: 'https://x.test', model: '' }, /model must be a non-empty string/],
    [{ model: 'm' }, /baseUrl must be a non-empty string/],
    [{ baseUrl: 'https://x.test', model: 'm', path: 'chat' }, /path must start with/],
    [{ baseUrl: 'https://x.test', model: 'm', path: '/chat#x' }, /path must start with/],
    [{ baseUrl: 'https://x.test', model: 'm', apiKey: '' }, /apiKey must not be empty/],
    [{ baseUrl: 'https://x.test', model: 'm', apiKey: 7 }, /apiKey must be a string or a resolver function/],
    [{ baseUrl: 'https://x.test', model: 'm', timeoutMs: 0 }, /timeoutMs must be an integer/],
    [{ baseUrl: 'https://x.test', model: 'm', maxTokens: 32769 }, /maxTokens must be an integer/],
    [{ baseUrl: 'https://x.test', model: 'm', fetchImpl: 7 }, /fetchImpl must be a function/],
  ] as Array<[unknown, RegExp]>) {
    expectAdapter(() => createOpenAICompatibleDistillProvider(options), RESOURCE2SKILL_ERRORS.PROVIDER, pattern);
  }
  const provider = createOpenAICompatibleDistillProvider({ baseUrl: 'https://x.test/', model: 'distill-m' });
  assert.equal(provider.id, 'openai-compatible-distill');
  assert.equal(provider.modelId, 'distill-m');
  assert.equal(provider.contract, SKILL_DISTILL_SCHEMA);
  assert.equal(provider.kind, 'remote');
  assert.deepEqual([...provider.capabilities], ['text', 'image']);
  assert.equal(Object.isFrozen(provider), true);
  const custom = createOpenAICompatibleDistillProvider({
    id: 'custom-distill', baseUrl: 'https://x.test', model: 'm', apiKey: 'k',
  });
  assert.equal(custom.id, 'custom-distill');
  const emptyResolver = createOpenAICompatibleDistillProvider({
    baseUrl: 'https://x.test', model: 'm', apiKey: () => '',
  });
  await expectAdapterReject(
    () => emptyResolver.distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /apiKey resolver returned no key/,
  );
  const nullResolver = createOpenAICompatibleDistillProvider({
    baseUrl: 'https://x.test', model: 'm', apiKey: () => null,
  });
  assert.equal(nullResolver.id, 'openai-compatible-distill');
  await expectAdapterReject(
    () => nullResolver.distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /apiKey resolver returned no key/,
  );
});

test('distill posts an OpenAI-compatible request with auth and returns parsed candidate JSON', async () => {
  const calls: Array<{ url: string; init: Record<string, unknown> }> = [];
  const provider = createOpenAICompatibleDistillProvider({
    baseUrl: 'https://llm.example.test/v1/',
    apiKey: () => 'sk-secret-value',
    model: 'distill-m',
    maxTokens: 2048,
    timeoutMs: 5000,
    fetchImpl: async (url: string, init: Record<string, unknown>) => {
      calls.push({ url, init });
      return okFetch(`Here is the candidate: ${JSON.stringify(CANDIDATE)}`)();
    },
  });
  const result = await provider.distill(request({ images: [{ locator: 'frame@0', annotation: 'whiteboard' }] }));
  assert.deepEqual(result, CANDIDATE);
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.url, 'https://llm.example.test/v1/chat/completions');
  assert.equal(call.init.method, 'POST');
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers.authorization, 'Bearer sk-secret-value');
  const body = JSON.parse(call.init.body as string) as Record<string, unknown>;
  assert.equal(body.model, 'distill-m');
  assert.equal(body.temperature, 0);
  assert.equal(body.max_tokens, 2048);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.role, 'system');
  assert.match(messages[0]!.content as string, /operon\.skill\.distill\/1/);
  assert.equal(messages[1]!.role, 'user');
  assert.equal(typeof messages[1]!.content, 'string');
  const payload = JSON.parse(messages[1]!.content as string) as Record<string, unknown>;
  assert.equal(payload.resourceKind, 'article');
  assert.deepEqual(payload.domainTree, ['docs', 'orders']);
  assert.deepEqual(payload.constraints, { maxChars: 1200, maxSteps: 4 });
  assert.deepEqual(payload.images, [{ locator: 'frame@0', annotation: 'whiteboard' }]);
  assert.equal((payload.evidence as { title: string }).title, 'Order guide');

  const anonymous = createOpenAICompatibleDistillProvider({
    baseUrl: 'https://llm.example.test', model: 'm', fetchImpl: async (_url: string, init: Record<string, unknown>) => {
      assert.equal('authorization' in (init.headers as Record<string, string>), false);
      return okFetch(JSON.stringify(CANDIDATE))();
    },
  });
  await anonymous.distill({ resourceKind: 'article', evidence: EVIDENCE });
});

test('distill request validation and image handling reject bad shapes and redact secrets', async () => {
  const provider = createOpenAICompatibleDistillProvider({
    baseUrl: 'https://x.test', model: 'm', apiKey: 'sk-secret-token', fetchImpl: okFetch(),
  });
  await expectAdapterReject(() => provider.distill(null), RESOURCE2SKILL_ERRORS.PROVIDER, /request must be an object/);
  await expectAdapterReject(() => provider.distill({}), RESOURCE2SKILL_ERRORS.PROVIDER, /needs evidence segments/);
  await expectAdapterReject(
    () => provider.distill(request({ images: 'nope' })),
    RESOURCE2SKILL_ERRORS.PROVIDER, /images must be an array/,
  );
  await expectAdapterReject(
    () => provider.distill(request({ images: [5] })),
    RESOURCE2SKILL_ERRORS.PROVIDER, /image entry must be an object/,
  );
  await expectAdapterReject(
    () => provider.distill(request({ images: [{ locator: 'x', path: '' }] })),
    RESOURCE2SKILL_ERRORS.PROVIDER, /image path must not be empty/,
  );
  await expectAdapterReject(
    () => provider.distill(request({ images: [{ locator: 'x', url: '' }] })),
    RESOURCE2SKILL_ERRORS.PROVIDER, /image url must not be empty/,
  );

  const root = mkdtempSync(join(tmpdir(), 'operon-distill-test-'));
  try {
    const imagePath = join(root, 'frame.png');
    const bytes = Buffer.from('png-bytes');
    writeFileSync(imagePath, bytes);
    let content: unknown;
    const mediaProvider = createOpenAICompatibleDistillProvider({
      baseUrl: 'https://x.test', model: 'm', fetchImpl: async (_url: string, init: Record<string, unknown>) => {
        const body = JSON.parse(init.body as string) as { messages: Array<{ content: unknown }> };
        content = body.messages[1]!.content;
        return okFetch(JSON.stringify(CANDIDATE))();
      },
    });
    await mediaProvider.distill(request({
      images: [
        { locator: 'frame@0', annotation: 'frame one', path: imagePath },
        { locator: 'frame@1', annotation: 'frame two', url: 'https://img.test/two.webp' },
        { locator: 'frame@2', annotation: 'frame three' },
      ],
    }));
    const parts = content as Array<Record<string, unknown>>;
    assert.equal(Array.isArray(parts), true);
    assert.equal(parts[0]!.type, 'text');
    assert.equal('image_url' in parts[0]!, false);
    assert.deepEqual(parts[1], {
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` },
    });
    assert.deepEqual(parts[2], {
      type: 'image_url', image_url: { url: 'https://img.test/two.webp' },
    });
    assert.equal(parts.length, 3);
    const payload = JSON.parse(parts[0]!.text as string) as { images: Array<Record<string, unknown>> };
    assert.equal(payload.images.length, 3);
    assert.equal(payload.images[0]!.annotation, 'frame one');

    const explicitMedia = createOpenAICompatibleDistillProvider({
      baseUrl: 'https://x.test', model: 'm', fetchImpl: async (_url: string, init: Record<string, unknown>) => {
        const body = JSON.parse(init.body as string) as { messages: Array<{ content: unknown }> };
        content = body.messages[1]!.content;
        return okFetch(JSON.stringify(CANDIDATE))();
      },
    });
    await expectAdapterReject(
      () => explicitMedia.distill(request({ images: [{ locator: 'x', path: join(root, 'missing.bin') }] })),
      RESOURCE2SKILL_ERRORS.PROVIDER, /could not be read/,
    );
    const redacted = createOpenAICompatibleDistillProvider({
      baseUrl: 'https://x.test', model: 'm', apiKey: 'sk-secret-token',
      fetchImpl: async () => { throw new Error('socket closed for sk-secret-token'); },
    });
    await expectAdapterReject(
      () => redacted.distill(request()),
      RESOURCE2SKILL_ERRORS.PROVIDER, /socket closed for \*\*\*/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('distill rejects truncated, malformed, empty and oversized responses', async () => {
  const make = (status: number, text: string) => createOpenAICompatibleDistillProvider({
    baseUrl: 'https://x.test', model: 'm',
    fetchImpl: async () => ({ status, text: async () => text }),
  });
  await expectAdapterReject(
    () => make(200, envelope(JSON.stringify(CANDIDATE), 'length')).distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /truncated/,
  );
  await expectAdapterReject(
    () => make(200, envelope('not json at all')).distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /not a JSON object/,
  );
  await expectAdapterReject(
    () => make(200, envelope('{bad json}')).distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /not valid JSON/,
  );
  await expectAdapterReject(
    () => make(200, envelope(JSON.stringify([1, 2]))).distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /not a JSON object/,
  );
  await expectAdapterReject(
    () => make(200, JSON.stringify({ choices: [] })).distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /no choices/,
  );
  await expectAdapterReject(
    () => make(200, JSON.stringify({ choices: [5] })).distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /no choices/,
  );
  await expectAdapterReject(
    () => make(200, envelope(5)).distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /no text content/,
  );
  await expectAdapterReject(
    () => make(200, 'not an envelope').distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /invalid JSON/,
  );
  await expectAdapterReject(
    () => make(502, envelope(JSON.stringify(CANDIDATE))).distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /HTTP 502/,
  );
  await expectAdapterReject(
    () => make(200, 'x'.repeat(DISTILL_ADAPTER_DEFAULTS.maxResponseBytes + 1)).distill(request()),
    RESOURCE2SKILL_ERRORS.PROVIDER, /too large/,
  );
});

test('distill enforces one timeout bound and reports E_RESOURCE2SKILL_TIMEOUT', async () => {
  let aborted = false;
  const provider = createOpenAICompatibleDistillProvider({
    baseUrl: 'https://x.test', model: 'm', timeoutMs: 10,
    fetchImpl: async (_url: string, init: Record<string, unknown>) => await new Promise((_, reject) => {
      (init.signal as AbortSignal).addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    }),
  });
  await expectAdapterReject(
    () => provider.distill(request()),
    RESOURCE2SKILL_ERRORS.TIMEOUT, /timed out after 10ms/,
  );
  assert.equal(aborted, true);
});

test('distill errors keep adapter identity and preserve code when surfaced directly', async () => {
  const provider = createOpenAICompatibleDistillProvider({ baseUrl: 'https://x.test', model: 'm', fetchImpl: okFetch() });
  await assert.rejects(provider.distill({}), (error: unknown) => {
    assert.equal(error instanceof DistillAdapterError, true);
    assert.equal(error instanceof Error, true);
    assert.equal((error as Error).name, 'DistillAdapterError');
    assert.equal(codeOf(error), RESOURCE2SKILL_ERRORS.PROVIDER);
    return true;
  });
});

test('distill skips absent image metadata, defaults resourceKind and redacts non-Error failures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'operon-distill-meta-'));
  try {
    const imagePath = join(root, 'frame.bin');
    const bytes = Buffer.from('raw-bytes');
    writeFileSync(imagePath, bytes);
    const payloads: Array<Record<string, unknown>> = [];
    let lastContent: unknown;
    const provider = createOpenAICompatibleDistillProvider({
      baseUrl: 'https://x.test', model: 'm',
      fetchImpl: async (_url: string, init: Record<string, unknown>) => {
        const body = JSON.parse(init.body as string) as { messages: Array<{ content: unknown }> };
        lastContent = body.messages[1]!.content;
        const text = typeof lastContent === 'string'
          ? lastContent
          : (lastContent as Array<{ text: string }>)[0]!.text;
        payloads.push(JSON.parse(text) as Record<string, unknown>);
        return okFetch(JSON.stringify(CANDIDATE))();
      },
    });
    await provider.distill({
      evidence: { segments: [{ locator: 'p:0', kind: 'paragraph', text: 'x' }], kind: 'video' },
      images: [{ path: imagePath, mediaType: 'image/webp' }],
    });
    assert.equal(payloads[0]!.resourceKind, 'video');
    assert.deepEqual(payloads[0]!.images, [{}]);
    const parts = lastContent as Array<Record<string, unknown>>;
    assert.deepEqual(parts[1], {
      type: 'image_url', image_url: { url: `data:image/webp;base64,${bytes.toString('base64')}` },
    });
    await provider.distill({ resourceKind: 42, evidence: { segments: [] } });
    assert.equal(payloads[1]!.resourceKind, null);

    const redactedLiteral = createOpenAICompatibleDistillProvider({
      baseUrl: 'https://x.test', model: 'm', apiKey: 'sk-secret-token',
      fetchImpl: () => Promise.reject('socket dropped for sk-secret-token'),
    });
    await expectAdapterReject(
      () => redactedLiteral.distill(request()),
      RESOURCE2SKILL_ERRORS.PROVIDER, /socket dropped for \*\*\*/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
