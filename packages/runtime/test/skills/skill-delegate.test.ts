// Host-neutral skill delegate executor: a closed allow-list of registered
// skills behind the same shape as the node, cluster and federation delegate
// executors. Refusals carry named codes before any transport runs; a valid
// call executes the real API-skill runtime through the injected transport and
// returns a JSON value.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS, SKILL_DELEGATE_ERRORS, createSkillDelegateExecutor,
  ingestApiSkill, composeSkill, hash,
} from '../../dist/skills/index.js';

const isInput = (err: unknown): boolean =>
  err instanceof Error && (err as { code?: unknown }).code === API_SKILL_ERRORS.INPUT;

const ORDER_SPEC = {
  openapi: '3.0.3',
  info: { title: 'Orders API' },
  servers: [{ url: 'https://sandbox.api.example.com', description: 'sandbox' }],
  paths: {
    '/orders': {
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        requestBody: {
          content: {
            'application/json': {
              schema: { type: 'object', required: ['item'], properties: { item: { type: 'string' } } },
              example: { item: 'widget' },
            },
          },
        },
        responses: { 201: { description: 'created', content: { 'application/json': { example: { id: 'ord-1' } } } } },
      },
    },
    '/orders/{orderId}/pay': {
      post: {
        operationId: 'payOrder',
        summary: 'Pay an order',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { content: { 'application/json': { example: { amount: 5 } } } },
        responses: { 200: { description: 'paid', content: { 'application/json': { example: { id: 'pay-1' } } } } },
      },
    },
  },
};

const CATALOG = ingestApiSkill({ openapi: [ORDER_SPEC], overrides: { prod: 'https://api.example.com/' } });
const SKILL = composeSkill({
  catalog: CATALOG,
  task: 'create an order and then pay the order',
  inputs: { item: { type: 'string' }, amount: { type: 'string' } },
});
const CREATE_ONLY = composeSkill({
  catalog: CATALOG,
  task: 'create an order',
  inputs: { item: { type: 'string' } },
});

interface Seen {
  stepId?: unknown;
  method?: unknown;
  path?: unknown;
  body?: unknown;
}

function recordingTransport(status: (stepId: unknown) => unknown = (stepId) => (stepId === 'create-order' ? 201 : 200)) {
  const seen: Seen[] = [];
  return {
    seen,
    transport: {
      invoke: async (request: Seen) => {
        seen.push(request);
        const stepId = request.stepId;
        return { status: status(stepId), body: stepId === 'create-order' ? { id: 'ord-1' } : { id: 'pay-1' } };
      },
    },
  };
}

const entry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  tool: 'orders.create',
  skill: SKILL,
  catalog: CATALOG,
  ...overrides,
});

test('construction validates the closed options and tool registry', () => {
  for (const value of [null, [], 'x', 42]) {
    assert.throws(() => createSkillDelegateExecutor(value), isInput);
  }
  const transport = recordingTransport().transport;
  assert.throws(() => createSkillDelegateExecutor({ tools: [entry()], transport, extra: true }), isInput);
  assert.throws(() => createSkillDelegateExecutor({ tools: [entry()], transport, authorize: 'yes' }), isInput);
  for (const maxTransitions of [0, -1, 1.5, '2', null]) {
    assert.throws(() => createSkillDelegateExecutor({ tools: [entry()], transport, maxTransitions }), isInput);
  }
  assert.throws(() => createSkillDelegateExecutor({ tools: [entry()], transport: {} }), isInput);
  for (const tools of [undefined, null, {}, [], 'x']) {
    assert.throws(() => createSkillDelegateExecutor({ tools, transport }), isInput);
  }
  assert.throws(() => createSkillDelegateExecutor({ tools: [null], transport }), isInput);
  assert.throws(() => createSkillDelegateExecutor({ tools: [entry({ unknown: 1 })], transport }), isInput);
  for (const tool of [undefined, '', ' pad', 'a'.repeat(129), 42]) {
    assert.throws(() => createSkillDelegateExecutor({ tools: [entry({ tool })], transport }), isInput);
  }
  assert.throws(() => createSkillDelegateExecutor({
    tools: [entry(), entry({ tool: 'orders.create' })], transport,
  }), isInput);
  assert.throws(() => createSkillDelegateExecutor({ tools: [entry({ skill: null })], transport }), isInput);
  assert.throws(() => createSkillDelegateExecutor({ tools: [entry({ catalog: [] })], transport }), isInput);
  assert.throws(() => createSkillDelegateExecutor({ tools: [entry({ inputs: null })], transport }), isInput);
  assert.throws(() => createSkillDelegateExecutor({ tools: [entry()] }), isInput);
  assert.throws(() => createSkillDelegateExecutor({ tools: [entry({ transport: { invoke: 1 } })] }), isInput);
  assert.throws(() => createSkillDelegateExecutor({
    tools: [entry({ maxTransitions: 0 })], transport,
  }), isInput);

  const executor = createSkillDelegateExecutor({
    tools: [entry({ inputs: { item: 'widget' }, maxTransitions: 3 })],
    transport,
    maxTransitions: 5,
  });
  assert.equal(Object.isFrozen(executor), true);
  assert.deepEqual(executor.tools, ['orders.create']);
  assert.equal(Object.isFrozen(executor.tools), true);

  // A per-tool transport is enough on its own; a shared transport is used
  // when the tool entry does not override it.
  const own = createSkillDelegateExecutor({ tools: [entry({ transport })] });
  assert.deepEqual(own.tools, ['orders.create']);
  const shared = createSkillDelegateExecutor({
    tools: [entry({ tool: 'orders.a' }), entry({ tool: 'orders.b', transport })],
    transport,
  });
  assert.deepEqual(shared.tools, ['orders.a', 'orders.b']);
});

test('delegated envelopes are validated and unknown tools are refused before any transport call', async () => {
  const { seen, transport } = recordingTransport();
  const execute = createSkillDelegateExecutor({ tools: [entry()], transport });
  for (const request of [null, [], 'x', {}, { effect: null }, { effect: [] }]) {
    assert.deepEqual(await execute(request), { ok: false, code: SKILL_DELEGATE_ERRORS.INPUT });
  }
  assert.deepEqual(await execute({ effect: { type: 'run' } }), {
    ok: false, code: SKILL_DELEGATE_ERRORS.INPUT,
  });
  for (const tool of [undefined, '', ' pad', 42, 'a'.repeat(129)]) {
    assert.deepEqual(await execute({ effect: { type: 'tool', tool, args: {} } }), {
      ok: false, code: SKILL_DELEGATE_ERRORS.INPUT,
    });
  }
  assert.deepEqual(await execute({ effect: { type: 'tool', tool: 'orders.unknown', args: {} } }), {
    ok: false, code: SKILL_DELEGATE_ERRORS.UNKNOWN_TOOL,
  });
  for (const args of [null, [], 'x', 7]) {
    assert.deepEqual(await execute({ effect: { type: 'tool', tool: 'orders.create', args } }), {
      ok: false, code: SKILL_DELEGATE_ERRORS.INPUT,
    });
  }
  assert.equal(seen.length, 0);
});

test('the authorization gate sees merged args and session, and its refusals are named', async () => {
  const { seen, transport } = recordingTransport();
  const calls: Array<Record<string, unknown>> = [];
  const gate = (input: Record<string, unknown>): boolean => {
    calls.push(input);
    if (input.sessionId === 'throw-code') {
      throw Object.assign(new Error('denied by policy'), { code: 'E_HOST_POLICY' });
    }
    if (input.sessionId === 'throw-plain') throw new Error('boom');
    if (input.sessionId === 'throw-empty') throw { code: '' };
    return input.sessionId === 'allow';
  };
  const execute = createSkillDelegateExecutor({
    tools: [entry({ inputs: { item: 'widget' } })], transport, authorize: gate,
  });
  const request = { effect: { type: 'tool', tool: 'orders.create', args: { amount: '5' } } };
  assert.deepEqual(await execute(request, 'deny'), {
    ok: false, code: SKILL_DELEGATE_ERRORS.DENIED,
  });
  assert.deepEqual(await execute(request, 'throw-code'), { ok: false, code: 'E_HOST_POLICY' });
  assert.deepEqual(await execute(request, 'throw-plain'), {
    ok: false, code: SKILL_DELEGATE_ERRORS.FAILED,
  });
  assert.deepEqual(await execute(request, 'throw-empty'), {
    ok: false, code: SKILL_DELEGATE_ERRORS.FAILED,
  });
  assert.equal(seen.length, 0);
  assert.deepEqual(calls[0], {
    tool: 'orders.create',
    source: null,
    digest: hash({ skill: SKILL, catalog: CATALOG }),
    args: { item: 'widget', amount: '5' },
    effect: request.effect,
    request,
    sessionId: 'deny',
  });

  // A gate that returns a truthy non-boolean is still a refusal, and an
  // omitted session is reported as null.
  const truthy = createSkillDelegateExecutor({
    tools: [entry()], transport, authorize: () => 'yes' as unknown as boolean,
  });
  assert.deepEqual(await truthy(request), { ok: false, code: SKILL_DELEGATE_ERRORS.DENIED });
  assert.equal(calls.length, 4);
  const passGate = createSkillDelegateExecutor({
    tools: [entry({ inputs: { item: 'widget' } })], transport,
    authorize: (input: { sessionId: string | null }) => input.sessionId === null,
  });
  const passed = await passGate(request);
  assert.equal(passed.ok, true);
  assert.equal(seen.length, 2);
});

test('a registered skill runs through executeSkill with merged inputs and returns a JSON value', async () => {
  const { seen, transport } = recordingTransport();
  const execute = createSkillDelegateExecutor({
    tools: [entry({ inputs: { item: 'widget' }, maxTransitions: 7 })],
    transport,
    maxTransitions: 9,
  });
  const result = await execute({
    opId: 'a'.repeat(64),
    effect: { type: 'tool', tool: 'orders.create', args: { item: 'gadget', amount: '5' } },
  }, 'sess-1');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const value = result.value as Record<string, unknown>;
  assert.equal(value.schema, 'operon.apiskill.runtime/v1');
  assert.equal(value.ok, true);
  assert.deepEqual(value.steps, [
    { stepId: 'create-order', operationId: 'createOrder', status: 201, attempts: 1, ok: true },
    { stepId: 'pay-order', operationId: 'payOrder', status: 200, attempts: 1, ok: true },
  ]);
  assert.equal(value.calls, 2);
  assert.deepEqual(seen.map((request) => request.stepId), ['create-order', 'pay-order']);
  assert.deepEqual(seen[0]!.body, { item: 'gadget' });
  assert.deepEqual(seen[1]!.body, { amount: '5' });
  assert.deepEqual(JSON.parse(JSON.stringify(result.value)), result.value);

  // The active create-only skill accepts an omitted args object and applies
  // the entry defaults; the shared transport serves tools without overrides.
  const defaulted = createSkillDelegateExecutor({
    tools: [entry({ tool: 'orders.default', skill: CREATE_ONLY, inputs: { item: 'widget' } })],
    transport,
  });
  const first = await defaulted({ effect: { type: 'tool', tool: 'orders.default' } });
  assert.equal(first.ok, true);
  if (first.ok) assert.equal((first.value as Record<string, unknown>).ok, true);
  assert.deepEqual(seen[2]!.body, { item: 'widget' });

  // A per-tool transport overrides the shared one.
  const own = recordingTransport(() => 201);
  const split = createSkillDelegateExecutor({
    tools: [entry({ tool: 'orders.own', skill: CREATE_ONLY, transport: own.transport, inputs: { item: 'widget' } })],
    transport,
  });
  const viaOwn = await split({ effect: { type: 'tool', tool: 'orders.own', args: {} } });
  assert.equal(viaOwn.ok, true);
  assert.equal(own.seen.length, 1);
  assert.equal(seen.length, 3);
});

test('skill failures, thrown runtime errors and non-JSON outcomes map to closed results', async () => {
  const failing = recordingTransport(() => 500);
  const execute = createSkillDelegateExecutor({
    tools: [entry({ skill: CREATE_ONLY, transport: failing.transport })],
  });
  const outcome = await execute({ effect: { type: 'tool', tool: 'orders.create', args: { item: 'widget' } } });
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal((outcome.value as Record<string, unknown>).ok, false);

  // A malformed skill fails inside executeSkill and keeps its API-skill code.
  const malformed = createSkillDelegateExecutor({
    tools: [entry({ tool: 'orders.bad', skill: { schema: 'wrong' } })],
    transport: failing.transport,
  });
  assert.deepEqual(
    await malformed({ effect: { type: 'tool', tool: 'orders.bad', args: {} } }),
    { ok: false, code: API_SKILL_ERRORS.INPUT },
  );

  // A transport value that cannot be serialized is refused as FAILED rather
  // than leaking a non-JSON value through the delegate receipt.
  const bigint = {
    invoke: async () => ({ status: 201n, body: { id: 'ord-1' } }),
  };
  const nonJson = createSkillDelegateExecutor({
    tools: [entry({ skill: CREATE_ONLY, transport: bigint })],
  });
  assert.deepEqual(
    await nonJson({ effect: { type: 'tool', tool: 'orders.create', args: { item: 'widget' } } }),
    { ok: false, code: SKILL_DELEGATE_ERRORS.FAILED },
  );

  // A projection that cannot serialize is a thrown runtime error mapped to
  // the same FAILED code.
  const badBody = {
    invoke: async () => ({ status: 201, body: { id: 1n } }),
  };
  const badProjection = createSkillDelegateExecutor({
    tools: [entry({ skill: CREATE_ONLY, transport: badBody })],
  });
  assert.deepEqual(
    await badProjection({ effect: { type: 'tool', tool: 'orders.create', args: { item: 'widget' } } }),
    { ok: false, code: SKILL_DELEGATE_ERRORS.FAILED },
  );
});
