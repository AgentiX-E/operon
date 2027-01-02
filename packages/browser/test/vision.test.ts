import test from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_ERRORS, VISION_PROVIDER_ERRORS } from '@agentix-e/operon-specs';
import {
  BrowserError, VISION_DEFAULTS, VISION_ENV_NAME, VisionProviderError,
  createBrowserAgentRuntime, createBrowserVision,
  createVisionProviderRegistry, resolveVisionSwitch,
} from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectBrowserCode = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof BrowserError && codeOf(error) === code);
};
const expectProviderCode = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof VisionProviderError && codeOf(error) === code);
};

const image = (): Record<string, unknown> => ({
  kind: 'image',
  source: { url: 'https://example.test/shot.png' },
});

const annotation = (providerId = 'demo', capabilities = ['caption']): Record<string, unknown> => ({
  schema: 'operon.vision.annotation/1',
  providerId,
  capabilities,
  caption: 'A demo page',
});

const delegate = () => ({ ok: true, value: { answer: 1 } });

test('vision switch resolves booleans, 0/1 and yes/no/on/off strings', () => {
  assert.equal(VISION_ENV_NAME, 'OPERON_VISION');
  assert.equal(VISION_DEFAULTS.loadTimeoutMs, 30000);
  assert.equal(resolveVisionSwitch(true), true);
  assert.equal(resolveVisionSwitch(false), false);
  assert.equal(resolveVisionSwitch(1), true);
  assert.equal(resolveVisionSwitch(0), false);
  for (const truthy of ['1', 'true', 'YES', ' On ', 'yes']) assert.equal(resolveVisionSwitch(truthy), true);
  for (const falsy of ['0', 'false', 'NO', ' Off ', 'no']) assert.equal(resolveVisionSwitch(falsy), false);
  for (const bad of [null, undefined, 2, '', 'maybe', {}]) {
    expectBrowserCode(() => resolveVisionSwitch(bad), BROWSER_ERRORS.VISION_CONFIG);
  }
});

test('createBrowserVision validates options, switches and provider wiring', () => {
  for (const bad of [
    null, [], 'x', { extra: 1 }, { enabled: 'maybe' }, { providerId: '  ' }, { providerId: 7 },
    { providers: 'not-array' }, { registry: {} },
    { registry: createVisionProviderRegistry([]), providers: [] },
    { registry: createVisionProviderRegistry([]), model: 'm', annotate: () => annotation() },
    { registry: createVisionProviderRegistry([]), loadTimeoutMs: 10 },
    { annotate: () => annotation() },
    { loader: () => undefined },
    { capabilities: ['caption'] },
    { model: 7, annotate: () => annotation() },
    { model: 'm' },
    { model: 'm', annotate: () => annotation(), loader: 'no' },
  ]) {
    expectBrowserCode(() => createBrowserVision(bad), BROWSER_ERRORS.VISION_CONFIG);
  }
  expectProviderCode(() => createBrowserVision({ provider: { id: 'p' } }), VISION_PROVIDER_ERRORS.SHAPE);
  const disabled = createBrowserVision({});
  assert.equal(disabled.status(), false);
  assert.equal(disabled.setEnabled(true), true);
  assert.equal(disabled.status(), true);
  assert.equal(disabled.setEnabled('off'), false);
  expectBrowserCode(() => disabled.setEnabled('maybe'), BROWSER_ERRORS.VISION_CONFIG);
  assert.equal(disabled.status(), false);
  const enabled = createBrowserVision({ enabled: 'yes' });
  assert.equal(enabled.status(), true);
});

test('a disabled vision controller performs zero loader and provider calls', async () => {
  let loads = 0;
  let annotations = 0;
  const vision = createBrowserVision({
    enabled: false,
    model: 'florence-2-base-ft',
    loader: () => { loads += 1; return {}; },
    annotate: () => { annotations += 1; return annotation('florence-2-base-ft'); },
  });
  const disabled = await vision.annotate(image());
  assert.deepEqual({ ...disabled }, { status: 'disabled', providerId: null, reason: 'switch-off', annotation: null });
  assert.equal(Object.isFrozen(disabled), true);
  assert.equal(loads, 0);
  assert.equal(annotations, 0);
  assert.deepEqual({ ...vision.census() }, { disabled: 1, absent: 0, ready: 0, degraded: 0, total: 1 });
  vision.setEnabled(true);
  const ready = await vision.annotate(image());
  assert.equal(ready.status, 'ready');
  assert.equal(ready.providerId, 'florence-2-base-ft');
  assert.equal(ready.annotation?.caption, 'A demo page');
  assert.equal(loads, 1);
  assert.equal(annotations, 1);
  assert.deepEqual({ ...vision.census() }, { disabled: 1, absent: 0, ready: 1, degraded: 0, total: 2 });
});

test('vision reports absent and degraded outcomes without throwing', async () => {
  const empty = createBrowserVision({ enabled: true });
  const absent = await empty.annotate(image());
  assert.equal(absent.status, 'absent');
  assert.equal(absent.reason, 'no-provider');
  assert.equal(absent.annotation, null);

  const noLoader = createBrowserVision({
    enabled: true,
    model: 'local-model',
    annotate: () => annotation('local-model'),
  });
  const missing = await noLoader.annotate(image());
  assert.equal(missing.status, 'absent');
  assert.equal(missing.reason, 'no-loader');

  const failingLoader = createBrowserVision({
    enabled: true,
    model: 'local-model',
    loader: () => { throw new Error('weights missing'); },
    annotate: () => annotation('local-model'),
  });
  const loadFailed = await failingLoader.annotate(image());
  assert.equal(loadFailed.status, 'absent');
  assert.equal(loadFailed.reason, 'load-failed:weights missing');

  const slowLoader = createBrowserVision({
    enabled: true,
    model: 'local-model',
    loader: () => new Promise(() => {}),
    loadTimeoutMs: 10,
    annotate: () => annotation('local-model'),
  });
  const timedOut = await slowLoader.annotate(image());
  assert.equal(timedOut.status, 'absent');
  assert.match(timedOut.reason ?? '', /^load-failed:.*timed out/);

  const throwing = createBrowserVision({
    enabled: true,
    provider: { id: 'p', kind: 'custom', capabilities: ['caption'], annotate: () => { throw new Error('boom'); } },
  });
  const taskFailed = await throwing.annotate(image());
  assert.equal(taskFailed.status, 'degraded');
  assert.equal(taskFailed.reason, 'task-failed:boom');

  const invalid = createBrowserVision({
    enabled: true,
    provider: { id: 'p', kind: 'custom', capabilities: ['caption'], annotate: () => ({ caption: 7 }) },
  });
  const degraded = await invalid.annotate(image());
  assert.equal(degraded.status, 'degraded');
  assert.match(degraded.reason ?? '', /^invalid-annotation:/);
  assert.deepEqual({ ...invalid.census() }, { disabled: 0, absent: 0, ready: 0, degraded: 1, total: 1 });
});

test('vision selects a configured provider by id and can wrap Florence-2', async () => {
  let requested = 0;
  const runner = {
    run: (input: { task: string; prompt: string }) => {
      requested += 1;
      if (input.task === 'caption') return 'A dashboard';
      return 'row';
    },
  };
  const vision = createBrowserVision({
    enabled: true,
    providerId: 'florence-2-base-ft',
    florence: { runner },
    providers: [{
      id: 'other', kind: 'custom', capabilities: ['caption'],
      annotate: () => annotation('other'),
    }],
  });
  const outcome = await vision.annotate(image(), { tasks: ['caption'] });
  assert.equal(outcome.status, 'ready');
  assert.equal(outcome.providerId, 'florence-2-base-ft');
  assert.equal(outcome.annotation?.caption, 'A dashboard');
  assert.equal(requested, 1);
  const missing = await vision.annotate(image(), { tasks: ['caption'] });
  assert.equal(missing.status, 'ready');
  const custom = createBrowserVision({
    enabled: true,
    registry: createVisionProviderRegistry([
      { id: 'only', kind: 'remote', capabilities: ['caption'], annotate: () => annotation('only') },
    ]),
  });
  const remote = await custom.annotate(image());
  assert.equal(remote.status, 'ready');
  assert.equal(remote.providerId, 'only');
});

test('browser agent exposes vision only when configured and annotateImage is null otherwise', async () => {
  const runtime = createBrowserAgentRuntime({ runId: 'vision-run', delegate });
  assert.equal(runtime.vision, null);
  assert.equal(await runtime.annotateImage(image()), null);

  const enabled = createBrowserAgentRuntime({
    runId: 'vision-run-2',
    delegate,
    vision: true,
  });
  assert.ok(enabled.vision !== null);
  const absent = await enabled.annotateImage(image());
  assert.equal(absent?.status, 'absent');
  assert.equal(absent?.reason, 'no-provider');

  const provider = {
    id: 'acme', kind: 'custom', capabilities: ['caption'],
    annotate: () => annotation('acme'),
  };
  const custom = createBrowserAgentRuntime({ runId: 'vision-run-3', delegate, vision: { enabled: true, provider } });
  const ready = await custom.annotateImage(image());
  assert.equal(ready?.status, 'ready');
  assert.equal(ready?.annotation?.caption, 'A demo page');

  const forcedOff = createBrowserAgentRuntime({ runId: 'vision-run-4', delegate, vision: 'off' });
  assert.equal(forcedOff.vision, null);
  const forcedOn = createBrowserAgentRuntime({
    runId: 'vision-run-5',
    delegate,
    vision: { enabled: false, provider },
  });
  assert.ok(forcedOn.vision !== null);
  assert.equal((await forcedOn.annotateImage(image()))?.status, 'disabled');

  const booleanFalse = createBrowserAgentRuntime({ runId: 'vision-run-6', delegate, vision: false });
  assert.equal(booleanFalse.vision, null);
  assert.equal(createBrowserAgentRuntime({ runId: 'r', delegate, vision: 'yes' }).vision !== null, true);
  assert.equal(createBrowserAgentRuntime({ runId: 'r', delegate, vision: 0 }).vision, null);
  for (const bad of [
    { runId: 'r', delegate, vision: 'maybe' },
    { runId: 'r', delegate, vision: 7 },
    { runId: 'r', delegate, vision: { extra: 1 } },
    { runId: 'r', delegate, vision: { model: 'm' } },
  ]) {
    expectBrowserCode(() => createBrowserAgentRuntime(bad), BROWSER_ERRORS.AGENT_CONFIG);
  }
  const florence = createBrowserAgentRuntime({
    runId: 'vision-run-7',
    delegate,
    vision: { enabled: true, florence: { runner: { run: () => 'frame text' } } },
  });
  const frame = await florence.annotateImage(image());
  assert.equal(frame?.status, 'ready');
  assert.equal(frame?.annotation?.caption, 'frame text');
});
