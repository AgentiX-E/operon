import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BROWSER_ERRORS, BROWSER_LIMITS, BROWSER_SCREENSHOT_SCHEMA, BROWSER_SNAPSHOT_SCHEMA,
  type BrowserAction, type BrowserObservation, type BrowserOpenOptions, type BrowserProvider,
  type BrowserScreenshot, type BrowserSession,
} from '@agentix-e/operon-specs';
import {
  BrowserError, createBrowserRuntime, browserObservationDigest, verifyBrowserTrace, toBrowserError,
} from '../dist/page-control.js';
import { BROWSER_TRACE_GENESIS } from '../dist/hash.js';

function baseObservation(overrides: Record<string, unknown> = {}): BrowserObservation {
  return {
    schema: BROWSER_SNAPSHOT_SCHEMA,
    url: 'https://example.com/',
    title: 'Example',
    nodes: [
      { ref: 'e1', depth: 0, role: 'link', name: 'Next' },
      { ref: 'e2', depth: 0, role: 'textbox', name: 'Search' },
    ],
    text: 'Example page',
    truncated: false,
    ...overrides,
  } as BrowserObservation;
}

interface FixtureOptions {
  readonly observation?: () => unknown;
  readonly act?: (action: BrowserAction) => unknown;
  readonly open?: (options: BrowserOpenOptions) => unknown;
  readonly close?: () => unknown;
  readonly screenshot?: () => unknown;
}

function createFixture(options: FixtureOptions = {}) {
  const actions: BrowserAction[] = [];
  const opens: BrowserOpenOptions[] = [];
  let closes = 0;
  const current = options.observation ?? (() => baseObservation());
  const session: BrowserSession = {
    async act(action: BrowserAction): Promise<BrowserObservation> {
      actions.push(action);
      const result = options.act === undefined ? current() : options.act(action);
      return await result as BrowserObservation;
    },
    async observe(): Promise<BrowserObservation> {
      return await current() as BrowserObservation;
    },
    ...(options.screenshot === undefined
      ? {}
      : {
        async screenshot(): Promise<BrowserScreenshot> {
          return await options.screenshot?.() as BrowserScreenshot;
        },
      }),
    async close(): Promise<void> {
      closes += 1;
      if (options.close !== undefined) await options.close();
    },
  };
  const provider: BrowserProvider = {
    async open(openOptions: BrowserOpenOptions): Promise<BrowserSession> {
      opens.push(openOptions);
      if (options.open !== undefined) return await options.open(openOptions) as BrowserSession;
      return session;
    },
  };
  return {
    provider,
    actions,
    opens,
    get closes() { return closes; },
  };
}

test('createBrowserRuntime rejects malformed options', () => {
  assert.throws(() => createBrowserRuntime(null as never), /options must be an object/);
  assert.throws(() => createBrowserRuntime({ provider: null as never }), /needs a provider implementing open/);
  assert.throws(() => createBrowserRuntime({ provider: { open: 1 } as never }), /needs a provider implementing open/);
  assert.throws(
    () => createBrowserRuntime({ provider: createFixture().provider, allowedOrigins: 'https://example.com' as never }),
    /allowedOrigins must be an array/,
  );
  assert.throws(
    () => createBrowserRuntime({ provider: createFixture().provider, allowedOrigins: ['ftp://example.com'] }),
    /not an http\(s\) origin/,
  );
  assert.throws(
    () => createBrowserRuntime({ provider: createFixture().provider, secrets: null as never }),
    /secrets must be a plain object/,
  );
  assert.throws(
    () => createBrowserRuntime({ provider: createFixture().provider, secrets: ['x'] as never }),
    /secrets must be a plain object/,
  );
  assert.throws(
    () => createBrowserRuntime({ provider: createFixture().provider, secrets: { '1bad': 'x' } }),
    /secret name "1bad" is invalid/,
  );
  assert.throws(
    () => createBrowserRuntime({ provider: createFixture().provider, secrets: { token: '' } }),
    /secret token must be a non-empty string/,
  );
  assert.throws(
    () => createBrowserRuntime({ provider: createFixture().provider, secrets: { token: 5 as never } }),
    /secret token must be a non-empty string/,
  );
  assert.throws(
    () => createBrowserRuntime({ provider: createFixture().provider, secrets: { token: 'x'.repeat(1001) } }),
    /secret token must be at most 1000 characters/,
  );
  assert.throws(
    () => createBrowserRuntime({ provider: createFixture().provider, healSelectors: 'yes' as never }),
    /browser healSelectors must be a boolean/,
  );
  for (const field of ['maxActions', 'maxNodes', 'maxTextChars', 'actionTimeoutMs'] as const) {
    assert.throws(
      () => createBrowserRuntime({ provider: createFixture().provider, [field]: 0 }),
      new RegExp(`browser ${field} must be an integer`),
    );
    assert.throws(
      () => createBrowserRuntime({ provider: createFixture().provider, [field]: 1.5 }),
      new RegExp(`browser ${field} must be an integer`),
    );
  }
});

test('open validates options, passes bounds and rejects malformed sessions', async () => {
  const fixture = createFixture();
  const runtime = createBrowserRuntime({
    provider: fixture.provider, maxNodes: 12, maxTextChars: 34, maxActions: 7, actionTimeoutMs: 100,
    allowedOrigins: ['https://Example.com:443/path'],
  });
  const runner = await runtime.open({ viewport: { width: 800, height: 600 } });
  assert.deepEqual(fixture.opens, [{
    maxNodes: 12, maxTextChars: 34, viewport: { width: 800, height: 600 },
  }]);
  assert.equal(Object.isFrozen(fixture.opens[0]?.viewport), true);
  await runtime.open();
  assert.deepEqual(fixture.opens[1], { maxNodes: 12, maxTextChars: 34 });
  await runner.close();

  await assert.rejects(runtime.open(null as never), /open options must be an object/);
  await assert.rejects(runtime.open({ viewport: null as never }), /viewport must be an object/);
  await assert.rejects(runtime.open({ viewport: ['800', '600'] as never }), /viewport must be an object/);
  await assert.rejects(runtime.open({ viewport: { width: 319, height: 600 } }), /viewport width must be an integer 320..1920/);
  await assert.rejects(runtime.open({ viewport: { width: 800, height: 1201 } }), /viewport height must be an integer 240..1200/);
  await assert.rejects(runtime.open({ viewport: { width: 800.5, height: 600 } }), /viewport width must be an integer/);

  const invalid = createBrowserRuntime({ provider: createFixture({ open: () => null }).provider });
  await assert.rejects(invalid.open(), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.PROVIDER_FAILED);
    assert.match(error.message, /invalid session/);
    return true;
  });
  const partial = createBrowserRuntime({ provider: createFixture({ open: () => ({ act: () => {}, observe: () => {} }) }).provider });
  await assert.rejects(partial.open(), /invalid session/);
  const thrown = createBrowserRuntime({
    provider: { open: () => { throw new Error('boom'); } },
  });
  await assert.rejects(thrown.open(), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.PROVIDER_FAILED);
    assert.match(error.message, /browser open failed: boom/);
    return true;
  });
  const typed = createBrowserRuntime({
    provider: { open: async () => { throw new BrowserError(BROWSER_ERRORS.SESSION_CLOSED, 'closed by host'); } },
  });
  await assert.rejects(typed.open(), (error: BrowserError) => error.code === BROWSER_ERRORS.SESSION_CLOSED);

  const slow = createBrowserRuntime({
    provider: { open: () => new Promise<BrowserSession>(() => {}) }, actionTimeoutMs: 20,
  });
  await assert.rejects(slow.open(), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.TIMEOUT);
    assert.match(error.message, /browser open timed out after 20 ms/);
    return true;
  });
});

test('observe normalizes observations: redaction, bounds, truncation and digest', async () => {
  const fixture = createFixture({
    observation: () => baseObservation({
      url: 'https://example.com/page',
      title: `Title hint hunter2 ${'t'.repeat(200)}`,
      text: `password is hunter2 and then ${'x'.repeat(500)}`,
      nodes: [
        { ref: 'e1', depth: 0, role: 'link', name: 'hunter2 link', value: 'hunter2 value', disabled: false },
        { ref: 'e2', depth: 1, role: 'textbox', name: 'Search', disabled: true },
        { ref: 'e3', depth: 1, role: 'button', name: `long ${'n'.repeat(170)}` },
      ],
    }),
  });
  const runtime = createBrowserRuntime({
    provider: fixture.provider,
    secrets: { password: 'hunter2' },
    maxNodes: 2,
    maxTextChars: 40,
  });
  const runner = await runtime.open();
  const first = await runner.observe();
  assert.equal(first.observation.url, 'https://example.com/page');
  assert.equal(first.observation.title.startsWith('Title hint <secret:password>'), true);
  assert.equal(first.observation.title.includes('hunter2'), false);
  assert.equal(first.observation.text.startsWith('password is <secret:password> and then '), true);
  assert.equal(first.observation.text.length, 40);
  assert.equal(first.observation.nodes.length, 2);
  assert.deepEqual(first.observation.nodes[0], {
    ref: 'e1', depth: 0, role: 'link', name: '<secret:password> link', value: '<secret:password> value', disabled: false,
  });
  assert.deepEqual(first.observation.nodes[1], { ref: 'e2', depth: 1, role: 'textbox', name: 'Search', disabled: true });
  assert.equal(first.observation.truncated, true);
  assert.equal(first.digest, browserObservationDigest(first.observation));
  assert.equal(Object.isFrozen(first.observation), true);
  assert.equal(Object.isFrozen(first.observation.nodes), true);
  assert.equal(Object.isFrozen(first.observation.nodes[0]), true);
  assert.deepEqual(runner.stats(), { actions: 0, observations: 1, failures: 0, secretsTyped: 0, healed: 0 });

  // Without a cap the same provider observation keeps all nodes and value packs.
  const wideFixture = createFixture({
    observation: () => baseObservation({
      title: 'unclipped',
      text: 'short',
      nodes: [{ ref: 'e1', depth: 0, role: 'link', name: 'Next', value: 'v' }, { ref: 'e2', depth: 0, role: 'button', name: 'Go' }],
    }),
  });
  const wide = await createBrowserRuntime({ provider: wideFixture.provider }).open();
  const observed = await wide.observe();
  assert.equal(observed.observation.title, 'unclipped');
  assert.equal(observed.observation.truncated, false);
  assert.deepEqual(observed.observation.nodes[0], { ref: 'e1', depth: 0, role: 'link', name: 'Next', value: 'v' });
  assert.deepEqual(observed.observation.nodes[1], { ref: 'e2', depth: 0, role: 'button', name: 'Go' });
});

test('observe flags truncation caused only by oversized node fields', async () => {
  const cases = [
    { close: 161, node: { ref: 'e1', depth: 0, role: `r${'r'.repeat(160)}`, name: 'ok' }, field: 'role' as const },
    { close: 161, node: { ref: 'e1', depth: 0, role: 'link', name: `n${'n'.repeat(160)}` }, field: 'name' as const },
    { close: 161, node: { ref: 'e1', depth: 0, role: 'link', name: 'ok', value: `v${'v'.repeat(160)}` }, field: 'value' as const },
  ];
  for (const item of cases) {
    const runtime = createBrowserRuntime({
      provider: createFixture({
        observation: () => baseObservation({
          title: 'short', text: 'short', nodes: [item.node],
        }),
      }).provider,
    });
    const observed = await (await runtime.open()).observe();
    assert.equal(observed.observation.truncated, true);
    assert.equal(observed.observation.nodes[0]?.[item.field]?.length, 160);
  }
});

test('observe rejects malformed observations, wraps provider failures and times out', async () => {
  const runtime = createBrowserRuntime({ provider: createFixture({ observation: () => ({ schema: 'bad' }) }).provider });
  const runner = await runtime.open();
  await assert.rejects(runner.observe(), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.OBSERVATION_INVALID);
    assert.match(error.message, /observation schema/);
    return true;
  });
  assert.equal(runner.stats().failures, 0);

  const failing = createBrowserRuntime({
    provider: createFixture({ observation: () => { throw new Error('page crashed'); } }).provider,
  });
  const runner2 = await (await failing.open()).observe().catch((error: BrowserError) => error);
  assert.equal((runner2 as BrowserError).code, BROWSER_ERRORS.PROVIDER_FAILED);
  assert.match((runner2 as BrowserError).message, /browser observe failed: page crashed/);

  const stringThrow = createBrowserRuntime({
    provider: createFixture({ observation: () => { throw 'plain string failure'; } }).provider,
  });
  await assert.rejects((await stringThrow.open()).observe(), /browser observe failed: plain string failure/);

  const typed = createBrowserRuntime({
    provider: createFixture({
      observation: () => { throw new BrowserError(BROWSER_ERRORS.TIMEOUT, 'from provider'); },
    }).provider,
  });
  await assert.rejects((await typed.open()).observe(), (error: BrowserError) => error.code === BROWSER_ERRORS.TIMEOUT);

  const slow = createBrowserRuntime({
    provider: createFixture({ observation: () => new Promise(() => {}) }).provider, actionTimeoutMs: 20,
  });
  await assert.rejects((await slow.open()).observe(), /browser observe timed out after 20 ms/);
});

test('act validates actions and enforces origin policy before any provider call', async () => {
  const fixture = createFixture();
  const runtime = createBrowserRuntime({
    provider: fixture.provider,
    allowedOrigins: ['https://example.com'],
  });
  const runner = await runtime.open();
  await assert.rejects(runner.act({ kind: 'eval', script: '1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.ACTION_INVALID);
    assert.match(error.message, /unknown action kind/);
    return true;
  });
  await assert.rejects(
    runner.act({ kind: 'navigate', url: 'https://elsewhere.test/' }),
    (error: BrowserError) => error.code === BROWSER_ERRORS.ORIGIN_NOT_ALLOWED,
  );
  await assert.rejects(
    runner.act({ kind: 'tab', op: 'open', url: 'https://elsewhere.test/' }),
    (error: BrowserError) => error.code === BROWSER_ERRORS.ORIGIN_NOT_ALLOWED,
  );
  assert.equal(fixture.actions.length, 0);
  assert.deepEqual(runner.stats(), { actions: 0, observations: 0, failures: 0, secretsTyped: 0, healed: 0 });

  await runner.act({ kind: 'navigate', url: 'https://example.com/start' });
  assert.deepEqual(fixture.actions[0], { kind: 'navigate', url: 'https://example.com/start' });
  const allowedWithoutPolicy = await createBrowserRuntime({ provider: createFixture().provider }).open();
  assert.equal(BROWSER_LIMITS.maxActions > 0, true);
  await allowedWithoutPolicy.act({ kind: 'navigate', url: 'https://anything.test/' });
});

test('act enforces fresh element references and clears them after a failed action', async () => {
  const fixture = createFixture();
  const runner = await createBrowserRuntime({ provider: fixture.provider }).open();
  await assert.rejects(runner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.REF_STALE);
    assert.match(error.message, /observe before acting/);
    return true;
  });
  await runner.observe();
  await runner.act({ kind: 'click', ref: 'e1' });
  assert.deepEqual(fixture.actions[0], { kind: 'click', ref: 'e1' });
  await assert.rejects(runner.act({ kind: 'type', ref: 'e9', text: 'x' }), (error: BrowserError) => error.code === BROWSER_ERRORS.REF_STALE);

  let failOnce = true;
  const failing = createFixture({
    act: () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('detached frame');
      }
      return baseObservation();
    },
  });
  const runner2 = await createBrowserRuntime({ provider: failing.provider }).open();
  await runner2.observe();
  await assert.rejects(runner2.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.PROVIDER_FAILED);
    return true;
  });
  await assert.rejects(runner2.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => error.code === BROWSER_ERRORS.REF_STALE);
  await runner2.observe();
  const ok = await runner2.act({ kind: 'click', ref: 'e1' });
  assert.equal(ok.index, 1);
  assert.deepEqual(runner2.stats(), { actions: 2, observations: 3, failures: 1, secretsTyped: 0, healed: 0 });
  const trace = runner2.trace();
  assert.equal(trace[0]?.ok, false);
  assert.equal(trace[0]?.error, BROWSER_ERRORS.PROVIDER_FAILED);
  assert.equal(trace[1]?.ok, true);
  assert.equal(trace[1]?.url, 'https://example.com/');
  assert.equal(trace[1]?.observationDigest, browserObservationDigest(ok.observation));
});

test('act resolves secrets, passes resolved text and never records secret values', async () => {
  const fixture = createFixture({
    observation: () => baseObservation({ text: 'echo hunter2 back', nodes: [{ ref: 'e1', depth: 0, role: 'textbox', name: 'Password' }] }),
  });
  const runner = await createBrowserRuntime({
    provider: fixture.provider,
    secrets: { password: 'hunter2' },
  }).open();
  await runner.observe();
  const acted = await runner.act({ kind: 'type', ref: 'e1', secret: 'password' });
  assert.deepEqual(fixture.actions[0], { kind: 'type', ref: 'e1', text: 'hunter2' });
  assert.equal(acted.observation.text, 'echo <secret:password> back');
  assert.equal(runner.trace()[0]?.action, 'type e1 secret:password(7)');
  assert.equal(JSON.stringify(runner.trace()).includes('hunter2'), false);
  assert.equal(runner.stats().secretsTyped, 1);

  await assert.rejects(
    runner.act({ kind: 'type', ref: 'e1', secret: 'missing' }),
    (error: BrowserError) => error.code === BROWSER_ERRORS.SECRET_UNKNOWN,
  );
  await assert.rejects(
    runner.act({ kind: 'type', ref: 'e1', secret: 'constructor' }),
    (error: BrowserError) => error.code === BROWSER_ERRORS.SECRET_UNKNOWN,
  );

  const plain = await createBrowserRuntime({ provider: fixture.provider }).open();
  await plain.observe();
  await plain.act({ kind: 'type', ref: 'e1', text: 'hello' });
  assert.equal(plain.trace()[0]?.action, 'type e1 text(5)');
});

test('act maps every closed action to the provider and summarizes it in the trace', async () => {
  const fixture = createFixture({
    observation: () => baseObservation({
      nodes: [{ ref: 'e1', depth: 0, role: 'link', name: 'Next' }],
      url: 'https://example.com/',
    }),
  });
  const runner = await createBrowserRuntime({ provider: fixture.provider }).open();
  await runner.observe();
  await runner.act({ kind: 'navigate', url: 'https://example.com/a' });
  await runner.act({ kind: 'click', ref: 'e1' });
  await runner.act({ kind: 'type', ref: 'e1', text: 'hi' });
  await runner.act({ kind: 'press', key: 'Enter' });
  await runner.act({ kind: 'scroll', direction: 'down' });
  await runner.act({ kind: 'scroll', direction: 'up', amount: 120 });
  await runner.act({ kind: 'back' });
  await runner.act({ kind: 'tab', op: 'open', url: 'https://example.com/b' });
  await runner.act({ kind: 'tab', op: 'switch', index: 0 });
  await runner.act({ kind: 'tab', op: 'close', index: 1 });
  assert.deepEqual(fixture.actions, [
    { kind: 'navigate', url: 'https://example.com/a' },
    { kind: 'click', ref: 'e1' },
    { kind: 'type', ref: 'e1', text: 'hi' },
    { kind: 'press', key: 'Enter' },
    { kind: 'scroll', direction: 'down', amount: 600 },
    { kind: 'scroll', direction: 'up', amount: 120 },
    { kind: 'back' },
    { kind: 'tab', op: 'open', url: 'https://example.com/b' },
    { kind: 'tab', op: 'switch', index: 0 },
    { kind: 'tab', op: 'close', index: 1 },
  ]);
  assert.deepEqual(runner.trace().map((entry) => entry.action), [
    'navigate https://example.com/a',
    'click e1',
    'type e1 text(2)',
    'press Enter',
    'scroll down 600',
    'scroll up 120',
    'back',
    'tab open https://example.com/b',
    'tab switch 0',
    'tab close 1',
  ]);
  assert.deepEqual(runner.trace().map((entry) => entry.index), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('act enforces the action budget and blocks observations that leave allowed origins', async () => {
  const fixture = createFixture();
  const runner = await createBrowserRuntime({ provider: fixture.provider, maxActions: 2 }).open();
  await runner.observe();
  await runner.act({ kind: 'click', ref: 'e1' });
  await runner.act({ kind: 'click', ref: 'e1' });
  await assert.rejects(runner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.ACTION_LIMIT);
    assert.match(error.message, /action limit/);
    return true;
  });
  assert.equal(fixture.actions.length, 2);

  let url = 'https://example.com/';
  const navigates = createFixture({ observation: () => baseObservation({ url }) });
  const confined = await createBrowserRuntime({
    provider: navigates.provider,
    allowedOrigins: ['https://example.com'],
  }).open();
  const start = await confined.observe();
  assert.equal(start.observation.url, 'https://example.com/');
  url = 'https://tracker.test/landing';
  await assert.rejects(confined.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.NAVIGATION_BLOCKED);
    assert.match(error.message, /navigation left allowed origins/);
    return true;
  });
  const failed = confined.trace()[0];
  assert.equal(failed?.ok, false);
  assert.equal(failed?.error, BROWSER_ERRORS.NAVIGATION_BLOCKED);
  await assert.rejects(confined.observe(), (error: BrowserError) => error.code === BROWSER_ERRORS.NAVIGATION_BLOCKED);

  const blank = createFixture({ observation: () => baseObservation({ url: 'about:blank', nodes: [] }) });
  const blankRunner = await createBrowserRuntime({
    provider: blank.provider, allowedOrigins: ['https://example.com'],
  }).open();
  const initial = await blankRunner.observe();
  assert.equal(initial.observation.url, 'about:blank');
});

test('act maps provider timeouts and preserves provider refusal codes', async () => {
  const slow = createBrowserRuntime({
    provider: createFixture({ act: () => new Promise(() => {}) }).provider,
    actionTimeoutMs: 20,
  });
  const slowRunner = await slow.open();
  await slowRunner.observe();
  await assert.rejects(slowRunner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.TIMEOUT);
    assert.match(error.message, /browser act timed out after 20 ms/);
    return true;
  });
  assert.equal(slowRunner.trace()[0]?.error, BROWSER_ERRORS.TIMEOUT);

  const typed = createBrowserRuntime({
    provider: createFixture({
      act: () => { throw new BrowserError(BROWSER_ERRORS.NOT_INTERACTABLE, 'covered'); },
    }).provider,
  });
  const typedRunner = await typed.open();
  await typedRunner.observe();
  await assert.rejects(typedRunner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.NOT_INTERACTABLE);
    return true;
  });

  const invalid = createBrowserRuntime({
    provider: createFixture({ act: () => ({ schema: 'nope' }) }).provider,
  });
  const invalidRunner = await invalid.open();
  await invalidRunner.observe();
  await assert.rejects(invalidRunner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.OBSERVATION_INVALID);
    return true;
  });
});

test('trace is a frozen copy with a verifiable digest chain', async () => {
  const fixture = createFixture();
  const runner = await createBrowserRuntime({ provider: fixture.provider }).open();
  const empty = runner.verifyTrace();
  assert.deepEqual(empty, { ok: true, brokenIndex: null, head: BROWSER_TRACE_GENESIS });
  await runner.observe();
  await runner.act({ kind: 'click', ref: 'e1' });
  await runner.act({ kind: 'click', ref: 'e1' });
  const trace = runner.trace();
  assert.equal(trace.length, 2);
  assert.equal(Object.isFrozen(trace), true);
  assert.equal(Object.isFrozen(trace[0]), true);
  assert.equal(trace[0]?.prevDigest, BROWSER_TRACE_GENESIS);
  assert.equal(trace[1]?.prevDigest, trace[0]?.digest);
  const report = runner.verifyTrace();
  assert.deepEqual(report, { ok: true, brokenIndex: null, head: trace[1]?.digest });
  assert.deepEqual(verifyBrowserTrace(trace), report);

  const tamperedAction = [{ ...trace[0], action: 'click e2' }, trace[1] as never];
  assert.deepEqual(verifyBrowserTrace(tamperedAction), { ok: false, brokenIndex: 0, head: BROWSER_TRACE_GENESIS });
  const tamperedLink = [trace[0] as never, { ...trace[1], prevDigest: '0'.repeat(64) }];
  assert.deepEqual(verifyBrowserTrace(tamperedLink), { ok: false, brokenIndex: 1, head: trace[0]?.digest });
  const tamperedIndex = [{ ...trace[0], index: 5 }];
  assert.equal(verifyBrowserTrace(tamperedIndex).brokenIndex, 0);
  const tamperedDigest = [{ ...trace[0], digest: 'f'.repeat(64) }];
  assert.equal(verifyBrowserTrace(tamperedDigest).brokenIndex, 0);
});

test('close is idempotent, refuses later calls and surfaces close failures', async () => {
  const fixture = createFixture();
  const runner = await createBrowserRuntime({ provider: fixture.provider }).open();
  await runner.observe();
  assert.equal(runner.stats().observations, 1);
  await runner.close();
  await runner.close();
  assert.equal(fixture.closes, 1);
  await assert.rejects(runner.observe(), (error: BrowserError) => error.code === BROWSER_ERRORS.SESSION_CLOSED);
  await assert.rejects(runner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => error.code === BROWSER_ERRORS.SESSION_CLOSED);

  const failing = createBrowserRuntime({
    provider: createFixture({ close: () => { throw new Error('close refused'); } }).provider,
  });
  const failingRunner = await failing.open();
  await assert.rejects(failingRunner.close(), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.PROVIDER_FAILED);
    assert.match(error.message, /browser close failed: close refused/);
    return true;
  });
  const typedClose = createBrowserRuntime({
    provider: createFixture({ close: () => { throw new BrowserError(BROWSER_ERRORS.TIMEOUT, 'slow close'); } }).provider,
  });
  const typedRunner = await typedClose.open();
  await assert.rejects(typedRunner.close(), (error: BrowserError) => error.code === BROWSER_ERRORS.TIMEOUT);
});

test('toBrowserError keeps typed refusals and wraps other thrown values', () => {
  const original = new BrowserError(BROWSER_ERRORS.ACTION_LIMIT, 'limit');
  assert.equal(toBrowserError(original, BROWSER_ERRORS.PROVIDER_FAILED, 'x'), original);
  const wrapped = toBrowserError(new Error('inner'), BROWSER_ERRORS.PROVIDER_FAILED, 'outer');
  assert.equal(wrapped.code, BROWSER_ERRORS.PROVIDER_FAILED);
  assert.match(wrapped.message, /outer: inner/);
  const stringWrapped = toBrowserError('raw', BROWSER_ERRORS.PROVIDER_FAILED, 'outer');
  assert.match(stringWrapped.message, /outer: raw/);
  assert.equal(BROWSER_TRACE_GENESIS.length, 64);
});

interface ScriptedSessionScript {
  readonly observes: ReadonlyArray<() => unknown>;
  readonly acts: ReadonlyArray<(action: BrowserAction) => unknown>;
}

function scriptedSession(script: ScriptedSessionScript) {
  const seenActions: BrowserAction[] = [];
  let observes = 0;
  let acts = 0;
  const session: BrowserSession = {
    async observe(): Promise<BrowserObservation> {
      const handler = script.observes[Math.min(observes, script.observes.length - 1)] as () => unknown;
      observes += 1;
      return await handler() as BrowserObservation;
    },
    async act(action: BrowserAction): Promise<BrowserObservation> {
      seenActions.push(action);
      const handler = script.acts[Math.min(acts, script.acts.length - 1)] as (entry: BrowserAction) => unknown;
      acts += 1;
      return await handler(action) as BrowserObservation;
    },
    async close(): Promise<void> {},
  };
  const provider: BrowserProvider = { open: async () => session };
  return { provider, seenActions, counts: () => ({ observes, acts }) };
}

test('heals a missing click once by role and name and traces the fresh reference', async () => {
  const shifted = () => baseObservation({
    url: 'https://example.com/next',
    text: 'continued',
    nodes: [
      { ref: 'e1', depth: 0, role: 'link', name: 'Home' },
      { ref: 'e2', depth: 0, role: 'link', name: 'Docs' },
      { ref: 'e3', depth: 0, role: 'button', name: 'Continue' },
    ],
  });
  const fixture = scriptedSession({
    observes: [
      () => baseObservation({
        nodes: [
          { ref: 'e1', depth: 0, role: 'link', name: 'Docs' },
          { ref: 'e2', depth: 0, role: 'button', name: 'Continue' },
        ],
      }),
      shifted,
    ],
    acts: [
      () => { throw new BrowserError(BROWSER_ERRORS.ELEMENT_MISSING, 'detached from document'); },
      shifted,
    ],
  });
  const runner = await createBrowserRuntime({ provider: fixture.provider }).open();
  await runner.observe();
  const acted = await runner.act({ kind: 'click', ref: 'e2' });
  assert.equal(acted.index, 0);
  assert.equal(acted.observation.url, 'https://example.com/next');
  assert.deepEqual(fixture.seenActions, [
    { kind: 'click', ref: 'e2' },
    { kind: 'click', ref: 'e3' },
  ]);
  assert.deepEqual(fixture.counts(), { observes: 2, acts: 2 });
  assert.deepEqual(runner.stats(), { actions: 1, observations: 2, failures: 0, secretsTyped: 0, healed: 1 });
  const trace = runner.trace();
  assert.equal(trace.length, 1);
  assert.equal(trace[0]?.ok, true);
  assert.equal(trace[0]?.action, 'click e2');
  assert.equal(trace[0]?.healed, 'e3');
  assert.equal(trace[0]?.observationDigest, acted.digest);
  assert.deepEqual(runner.verifyTrace(), { ok: true, brokenIndex: null, head: trace[0]?.digest });
  const tamperedHealed = trace.map((entry) => ({ ...entry, healed: 'e1' }));
  assert.deepEqual(verifyBrowserTrace(tamperedHealed), { ok: false, brokenIndex: 0, head: BROWSER_TRACE_GENESIS });
  const tamperedNull = trace.map((entry) => ({ ...entry, healed: null }));
  assert.deepEqual(verifyBrowserTrace(tamperedNull), { ok: false, brokenIndex: 0, head: BROWSER_TRACE_GENESIS });
  await runner.close();
});

test('heals a non-interactable type action and preserves secret redaction accounting', async () => {
  const fixture = scriptedSession({
    observes: [
      () => baseObservation({ nodes: [{ ref: 'e1', depth: 0, role: 'textbox', name: 'Password' }] }),
      () => baseObservation({
        nodes: [
          { ref: 'e1', depth: 0, role: 'link', name: 'Help' },
          { ref: 'e2', depth: 0, role: 'textbox', name: 'Password' },
        ],
      }),
    ],
    acts: [
      () => { throw new BrowserError(BROWSER_ERRORS.NOT_INTERACTABLE, 'no layout box'); },
      () => baseObservation({
        text: 'echo hunter2 back',
        nodes: [{ ref: 'e1', depth: 0, role: 'textbox', name: 'Password' }],
      }),
    ],
  });
  const runner = await createBrowserRuntime({
    provider: fixture.provider,
    secrets: { password: 'hunter2' },
  }).open();
  await runner.observe();
  const acted = await runner.act({ kind: 'type', ref: 'e1', secret: 'password' });
  assert.deepEqual(fixture.seenActions, [
    { kind: 'type', ref: 'e1', text: 'hunter2' },
    { kind: 'type', ref: 'e2', text: 'hunter2' },
  ]);
  assert.equal(acted.observation.text, 'echo <secret:password> back');
  assert.deepEqual(runner.stats(), { actions: 1, observations: 2, failures: 0, secretsTyped: 1, healed: 1 });
  const trace = runner.trace();
  assert.equal(trace[0]?.action, 'type e1 secret:password(7)');
  assert.equal(trace[0]?.healed, 'e2');
  assert.equal(JSON.stringify(trace).includes('hunter2'), false);
  await runner.close();
});

test('disabling healSelectors keeps the strict single-attempt behaviour', async () => {
  const fixture = scriptedSession({
    observes: [() => baseObservation()],
    acts: [() => { throw new BrowserError(BROWSER_ERRORS.ELEMENT_MISSING, 'detached'); }],
  });
  const runner = await createBrowserRuntime({ provider: fixture.provider, healSelectors: false }).open();
  await runner.observe();
  await assert.rejects(runner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.ELEMENT_MISSING);
    return true;
  });
  assert.deepEqual(fixture.counts(), { observes: 1, acts: 1 });
  assert.deepEqual(runner.stats(), { actions: 1, observations: 1, failures: 1, secretsTyped: 0, healed: 0 });
  const entry = runner.trace()[0];
  assert.equal(entry?.ok, false);
  assert.equal(entry?.healed, null);
  assert.equal(entry?.error, BROWSER_ERRORS.ELEMENT_MISSING);
  await assert.rejects(runner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.REF_STALE);
    return true;
  });
  await runner.close();
});

test('healing refuses to guess when the descriptor is ambiguous or absent', async () => {
  const ambiguous = scriptedSession({
    observes: [
      () => baseObservation({ nodes: [{ ref: 'e1', depth: 0, role: 'link', name: 'Next' }] }),
      () => baseObservation({
        nodes: [
          { ref: 'e1', depth: 0, role: 'link', name: 'Next' },
          { ref: 'e2', depth: 0, role: 'link', name: 'Next' },
        ],
      }),
    ],
    acts: [() => { throw new BrowserError(BROWSER_ERRORS.ELEMENT_MISSING, 'detached'); }],
  });
  const ambiguousRunner = await createBrowserRuntime({ provider: ambiguous.provider }).open();
  await ambiguousRunner.observe();
  await assert.rejects(ambiguousRunner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.ELEMENT_MISSING);
    return true;
  });
  assert.deepEqual(ambiguous.counts(), { observes: 2, acts: 1 });
  assert.deepEqual(ambiguousRunner.stats(), { actions: 1, observations: 1, failures: 1, secretsTyped: 0, healed: 0 });
  assert.equal(ambiguousRunner.trace()[0]?.healed, null);

  const absent = scriptedSession({
    observes: [
      () => baseObservation({ nodes: [{ ref: 'e1', depth: 0, role: 'link', name: 'Next' }] }),
      () => baseObservation({ nodes: [{ ref: 'e1', depth: 0, role: 'link', name: 'Docs' }] }),
    ],
    acts: [() => { throw new BrowserError(BROWSER_ERRORS.NOT_INTERACTABLE, 'no box'); }],
  });
  const absentRunner = await createBrowserRuntime({ provider: absent.provider }).open();
  await absentRunner.observe();
  await assert.rejects(absentRunner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.NOT_INTERACTABLE);
    return true;
  });
  assert.deepEqual(absent.counts(), { observes: 2, acts: 1 });
  assert.equal(absentRunner.stats().healed, 0);
});

test('healing gives up without masking the original failure when the probe is unusable', async () => {
  const probes: ReadonlyArray<{ readonly label: string; readonly probe: () => unknown; readonly origin?: readonly string[] }> = [
    { label: 'probe threw', probe: () => { throw new Error('page crashed'); } },
    { label: 'probe invalid', probe: () => ({ schema: 'bad' }) },
    {
      label: 'probe left origin',
      probe: () => baseObservation({ url: 'https://tracker.test/landing' }),
      origin: ['https://example.com'],
    },
  ];
  for (const item of probes) {
    const fixture = scriptedSession({
      observes: [() => baseObservation({ url: 'https://example.com/' }), item.probe],
      acts: [() => { throw new BrowserError(BROWSER_ERRORS.ELEMENT_MISSING, item.label); }],
    });
    const runner = await createBrowserRuntime({
      provider: fixture.provider,
      ...(item.origin === undefined ? {} : { allowedOrigins: item.origin }),
    }).open();
    await runner.observe();
    await assert.rejects(runner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.ELEMENT_MISSING);
      assert.equal(error.message, item.label);
      return true;
    });
    assert.deepEqual(fixture.counts(), { observes: 2, acts: 1 });
    assert.deepEqual(runner.stats(), { actions: 1, observations: 1, failures: 1, secretsTyped: 0, healed: 0 });
    assert.equal(runner.trace()[0]?.healed, null);
  }
});

test('a failed retry after healing is reported once and clears element references', async () => {
  const fixture = scriptedSession({
    observes: [
      () => baseObservation({ nodes: [{ ref: 'e1', depth: 0, role: 'button', name: 'Continue' }] }),
      () => baseObservation({
        nodes: [
          { ref: 'e1', depth: 0, role: 'link', name: 'Home' },
          { ref: 'e2', depth: 0, role: 'button', name: 'Continue' },
        ],
      }),
    ],
    acts: [
      () => { throw new BrowserError(BROWSER_ERRORS.ELEMENT_MISSING, 'detached'); },
      () => { throw new BrowserError(BROWSER_ERRORS.NOT_INTERACTABLE, 'still detached'); },
    ],
  });
  const runner = await createBrowserRuntime({ provider: fixture.provider }).open();
  await runner.observe();
  await assert.rejects(runner.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.NOT_INTERACTABLE);
    assert.equal(error.message, 'still detached');
    return true;
  });
  assert.deepEqual(fixture.seenActions, [{ kind: 'click', ref: 'e1' }, { kind: 'click', ref: 'e2' }]);
  assert.deepEqual(runner.stats(), { actions: 1, observations: 1, failures: 1, secretsTyped: 0, healed: 0 });
  const entry = runner.trace()[0];
  assert.equal(entry?.ok, false);
  assert.equal(entry?.error, BROWSER_ERRORS.NOT_INTERACTABLE);
  assert.equal(entry?.healed, null);
  await assert.rejects(runner.act({ kind: 'click', ref: 'e2' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.REF_STALE);
    return true;
  });
});


function shot(overrides: Partial<BrowserScreenshot> = {}): BrowserScreenshot {
  return {
    schema: BROWSER_SCREENSHOT_SCHEMA,
    mime: 'image/png',
    width: 2,
    height: 2,
    bytes: 3,
    data: 'AAAA',
    ...overrides,
  } as BrowserScreenshot;
}

test('screenshot returns a bounded frozen image with a fresh observation and a trace summary', async () => {
  const fixture = createFixture({
    observation: () => baseObservation({ url: 'https://example.com/visual' }),
    screenshot: () => shot(),
  });
  const runner = await createBrowserRuntime({ provider: fixture.provider }).open();
  const applied = await runner.act({ kind: 'screenshot' });
  assert.deepEqual(applied.screenshot, shot());
  assert.equal(Object.isFrozen(applied.screenshot), true);
  assert.equal(applied.observation.url, 'https://example.com/visual');
  assert.equal(applied.digest, browserObservationDigest(applied.observation));
  assert.equal(applied.index, 0);
  assert.deepEqual(runner.stats(), { actions: 1, observations: 1, failures: 0, secretsTyped: 0, healed: 0 });
  const entry = runner.trace()[0];
  assert.equal(entry?.action, 'screenshot 2x2 image/png 3b');
  assert.equal(entry?.ok, true);
  assert.equal(entry?.observationDigest, applied.digest);
  assert.equal(runner.verifyTrace().ok, true);
  assert.equal(JSON.stringify(runner.trace()).includes('AAAA'), false);
  await runner.close();
});

test('screenshot needs provider support and rejects malformed or oversized captures', async () => {
  const unsupported = createBrowserRuntime({ provider: createFixture().provider });
  const unsupportedRunner = await unsupported.open();
  await assert.rejects(unsupportedRunner.act({ kind: 'screenshot' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.SCREENSHOT_UNSUPPORTED);
    assert.match(error.message, /does not implement screenshot/);
    return true;
  });
  assert.deepEqual(unsupportedRunner.stats(), { actions: 0, observations: 0, failures: 0, secretsTyped: 0, healed: 0 });
  assert.deepEqual(unsupportedRunner.trace(), []);

  const cases: unknown[] = [
    null,
    shot({ schema: 'other' as never }),
    shot({ mime: 'image/webp' as never }),
    shot({ bytes: 2 }),
    shot({ bytes: BROWSER_LIMITS.maxScreenshotBytes + 1 }),
    { ...shot(), data: 'not base64!' },
  ];
  for (const payload of cases) {
    const fixture = createFixture({ screenshot: () => payload });
    const runner = await createBrowserRuntime({ provider: fixture.provider }).open();
    await assert.rejects(runner.act({ kind: 'screenshot' }), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.PROVIDER_FAILED);
      assert.match(error.message, /browser screenshot invalid/);
      return true;
    });
    assert.deepEqual(runner.stats(), { actions: 1, observations: 0, failures: 1, secretsTyped: 0, healed: 0 });
    const entry = runner.trace()[0];
    assert.equal(entry?.action, 'screenshot');
    assert.equal(entry?.ok, false);
    assert.equal(entry?.error, BROWSER_ERRORS.PROVIDER_FAILED);
    assert.equal(runner.verifyTrace().ok, true);
    await runner.close();
  }

  const broken = createFixture({ screenshot: () => { throw new Error('grab failed'); } });
  const brokenRunner = await createBrowserRuntime({ provider: broken.provider }).open();
  await assert.rejects(brokenRunner.act({ kind: 'screenshot' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.PROVIDER_FAILED);
    assert.match(error.message, /browser screenshot failed: grab failed/);
    return true;
  });

  const typed = createFixture({
    screenshot: () => { throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'capture broke'); },
  });
  const typedRunner = await createBrowserRuntime({ provider: typed.provider }).open();
  await assert.rejects(typedRunner.act({ kind: 'screenshot' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.CDP_ERROR);
    return true;
  });

  // A capture whose follow-up observation fails still counts as a failed action.
  const unobservable = createFixture({
    observation: () => { throw new Error('observe boom'); },
    screenshot: () => shot(),
  });
  const unobservableRunner = await createBrowserRuntime({ provider: unobservable.provider }).open();
  await assert.rejects(unobservableRunner.act({ kind: 'screenshot' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.PROVIDER_FAILED);
    return true;
  });
  assert.deepEqual(unobservableRunner.stats(), { actions: 1, observations: 0, failures: 1, secretsTyped: 0, healed: 0 });
});

test('screenshot respects the action budget, staleness and a closed session', async () => {
  const fixture = createFixture({ screenshot: () => shot() });
  const runner = await createBrowserRuntime({ provider: fixture.provider, maxActions: 1 }).open();
  await runner.act({ kind: 'screenshot' });
  await assert.rejects(runner.act({ kind: 'screenshot' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.ACTION_LIMIT);
    assert.match(error.message, /1-action limit/);
    return true;
  });
  assert.equal(runner.stats().actions, 1);
  assert.equal(runner.trace().length, 1);

  const slow = createFixture({ screenshot: () => new Promise<never>(() => {}) });
  const slowRunner = await createBrowserRuntime({ provider: slow.provider, actionTimeoutMs: 20 }).open();
  await assert.rejects(slowRunner.act({ kind: 'screenshot' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.TIMEOUT);
    assert.match(error.message, /browser screenshot timed out after 20 ms/);
    return true;
  });
  assert.equal(slowRunner.stats().failures, 1);

  const closing = createFixture({ screenshot: () => shot() });
  const closingRunner = await createBrowserRuntime({ provider: closing.provider }).open();
  await closingRunner.close();
  await assert.rejects(closingRunner.act({ kind: 'screenshot' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.SESSION_CLOSED);
    return true;
  });
});


test('the browser runner searches the last observation and rejects malformed queries', async () => {
  const fixture = createFixture();
  const runtime = createBrowserRuntime({ provider: fixture.provider });
  const runner = await runtime.open();
  assert.deepEqual(runner.find('next'), []);
  const observed = await runner.observe();
  assert.equal(observed.observation.nodes.length, 2);
  const matches = runner.find('search');
  assert.equal(matches.length, 1);
  assert.equal(matches[0]!.node.ref, 'e2');
  assert.equal(Object.isFrozen(matches), true);
  assert.equal(Object.isFrozen(matches[0]), true);
  assert.equal(runner.find('next', 1).length, 1);
  assert.throws(() => runner.find(''), TypeError);
  assert.throws(() => runner.find('next', 0), TypeError);
  await runner.close();
});
