// Skill delegate governance: registration identity (source namespace + digest),
// receipt metadata, OAuth-style step-up refusals and digest-bound approvals.
// Every case runs the real executor against a recording transport; refusals
// never reach the transport.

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
  servers: [{ url: 'https://sandbox.api.example.com' }],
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
  },
};

const CATALOG = ingestApiSkill({ openapi: [ORDER_SPEC], overrides: { prod: 'https://api.example.com/' } });
const SKILL = composeSkill({
  catalog: CATALOG,
  task: 'create an order',
  inputs: { item: { type: 'string' } },
});
const DIGEST = hash({ skill: SKILL, catalog: CATALOG });

function recordingTransport() {
  const seen: Array<Record<string, unknown>> = [];
  return {
    seen,
    transport: {
      invoke: async (request: Record<string, unknown>) => {
        seen.push(request);
        return { status: 201, body: { id: 'ord-1' } };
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

test('construction validates source namespaces, effective ids and the approve gate', () => {
  const transport = recordingTransport().transport;
  for (const source of [42, '', ' pad', 'has/slash', 'has space', 'a'.repeat(129), null]) {
    assert.throws(() => createSkillDelegateExecutor({
      tools: [entry({ source })], transport,
    }), isInput);
  }
  for (const tool of ['orders/create', 'a/b']) {
    assert.throws(() => createSkillDelegateExecutor({ tools: [entry({ tool })], transport }), isInput);
  }
  // The effective id `source/tool` must fit the same 128 character budget.
  assert.throws(() => createSkillDelegateExecutor({
    tools: [entry({ source: 'a'.repeat(100), tool: 'b'.repeat(28) })], transport,
  }), isInput);
  assert.throws(() => createSkillDelegateExecutor({
    tools: [entry({ source: 'src' }), entry({ source: 'src' })], transport,
  }), isInput);
  for (const approve of ['yes', 1, null, {}]) {
    assert.throws(() => createSkillDelegateExecutor({
      tools: [entry()], transport, approve,
    }), isInput);
  }
  assert.throws(() => createSkillDelegateExecutor({
    tools: [entry()], transport, authorize: () => true, approve: () => true, extra: 1,
  }), isInput);

  // A bare registration and a namespaced one may share the bare tool name.
  const boundary = createSkillDelegateExecutor({
    tools: [
      entry(),
      entry({ source: 'a'.repeat(100), tool: 'b'.repeat(27) }),
    ],
    transport,
    approve: () => true,
  });
  assert.deepEqual(boundary.tools, ['orders.create', `${'a'.repeat(100)}/${'b'.repeat(27)}`]);
  const registrations = boundary.registrations;
  assert.equal(Object.isFrozen(registrations), true);
  assert.deepEqual(registrations, [
    { tool: 'orders.create', source: null, digest: DIGEST },
    { tool: `${'a'.repeat(100)}/${'b'.repeat(27)}`, source: 'a'.repeat(100), digest: DIGEST },
  ]);
  assert.equal(Object.isFrozen(registrations[0]), true);
  assert.deepEqual(boundary.registrations, boundary.registrations);

  // The digest covers the canonical skill/catalog pair, so a structural copy
  // with reordered keys keeps it and a changed pair moves it.
  const reordered = {
    catalog: { ...CATALOG },
    skill: { ...SKILL },
  };
  const copy = createSkillDelegateExecutor({
    tools: [entry({ source: 'orders-api', skill: reordered.skill, catalog: reordered.catalog })],
    transport,
  });
  assert.equal(copy.registrations[0]!.digest, DIGEST);
  assert.equal(copy.registrations[0]!.source, 'orders-api');
  assert.equal(copy.registrations[0]!.tool, 'orders-api/orders.create');
  const changed = createSkillDelegateExecutor({
    tools: [entry({ skill: { ...SKILL, task: 'create a different order' } })],
    transport,
  });
  assert.notEqual(changed.registrations[0]!.digest, DIGEST);
});

test('namespaced registrations echo identity in the gate input and the receipt', async () => {
  const { seen, transport } = recordingTransport();
  const calls: Array<Record<string, unknown>> = [];
  const execute = createSkillDelegateExecutor({
    tools: [entry({ source: 'orders-api', inputs: { item: 'widget' } })],
    transport,
    authorize: (input: Record<string, unknown>) => {
      calls.push(input);
      return true;
    },
  });
  assert.deepEqual(execute.tools, ['orders-api/orders.create']);
  assert.deepEqual(await execute({ effect: { type: 'tool', tool: 'orders.create', args: {} } }), {
    ok: false, code: SKILL_DELEGATE_ERRORS.UNKNOWN_TOOL,
  });
  const request = {
    effect: { type: 'tool', tool: 'orders-api/orders.create', args: { amount: '5' } },
  };
  const result = await execute(request, 'sess-ns');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.receipt, {
    tool: 'orders-api/orders.create', source: 'orders-api', digest: DIGEST,
  });
  assert.equal(Object.isFrozen(result.receipt), true);
  assert.deepEqual((result.value as Record<string, unknown>).steps, [
    { stepId: 'create-order', operationId: 'createOrder', status: 201, attempts: 1, ok: true },
  ]);
  assert.deepEqual(calls[0], {
    tool: 'orders-api/orders.create',
    source: 'orders-api',
    digest: DIGEST,
    args: { item: 'widget', amount: '5' },
    effect: request.effect,
    request,
    sessionId: 'sess-ns',
  });
  assert.equal(seen.length, 1);

  // An omitted session is reported as null and a bare registration has no source.
  const bare = createSkillDelegateExecutor({
    tools: [entry()],
    transport,
    authorize: (input: Record<string, unknown>) => {
      calls.push(input);
      return true;
    },
  });
  const bareResult = await bare({ effect: { type: 'tool', tool: 'orders.create', args: { item: 'gadget' } } });
  assert.equal(bareResult.ok, true);
  if (bareResult.ok) {
    assert.deepEqual(bareResult.receipt, { tool: 'orders.create', source: null, digest: DIGEST });
  }
  assert.equal(calls[1]!.sessionId, null);
  assert.equal(calls[1]!.source, null);
  assert.equal(seen.length, 2);
});

test('step-up decisions return machine-readable scopes and the resource indicator', async () => {
  const { seen, transport } = recordingTransport();
  let decision: unknown = true;
  const execute = createSkillDelegateExecutor({
    tools: [entry()],
    transport,
    authorize: () => decision as boolean,
  });
  const request = { effect: { type: 'tool', tool: 'orders.create', args: { item: 'widget' } } };

  decision = { scope: 'orders:write' };
  assert.deepEqual(await execute(request), {
    ok: false,
    code: SKILL_DELEGATE_ERRORS.INSUFFICIENT_SCOPE,
    scope: ['orders:write'],
  });
  decision = { scope: ['orders:write', 'orders:read'], resource: 'https://api.example.com' };
  const stepped = await execute(request);
  assert.deepEqual(stepped, {
    ok: false,
    code: SKILL_DELEGATE_ERRORS.INSUFFICIENT_SCOPE,
    scope: ['orders:write', 'orders:read'],
    resource: 'https://api.example.com',
  });
  if (!stepped.ok) {
    assert.equal(Object.isFrozen(stepped), true);
    assert.equal(Object.isFrozen(stepped.scope), true);
  }

  // Malformed or unknown descriptors fail closed as a plain denial.
  for (const malformed of [
    { scope: [] },
    { scope: 42 },
    { scope: ['orders:write', ''] },
    { scope: ['orders:write', ' pad'] },
    { scope: ['orders:write', 7] },
    { scope: 'a'.repeat(129) },
    { scope: 'orders:write', extra: true },
    { scope: 'orders:write', resource: 7 },
    { scope: 'orders:write', resource: '' },
    { scope: 'orders:write', resource: 'a'.repeat(2049) },
    { approval: false },
    { approval: 'yes' },
    { approval: true, extra: true },
    { approval: true, reason: ' pad' },
    { approval: true, reason: 'a'.repeat(513) },
    { approval: true, reason: 7 },
    { unknown: true },
    false,
    null,
    'yes',
    0,
  ]) {
    decision = malformed;
    assert.deepEqual(await execute(request), {
      ok: false, code: SKILL_DELEGATE_ERRORS.DENIED,
    });
  }
  assert.equal(seen.length, 0);

  decision = true;
  const allowed = await execute(request);
  assert.equal(allowed.ok, true);
  assert.equal(seen.length, 1);
});

test('approval decisions expose digest-bound requests and run only through the approve gate', async () => {
  const { seen, transport } = recordingTransport();
  let decision: unknown = { approval: true };
  const execute = createSkillDelegateExecutor({
    tools: [entry({ source: 'orders-api' })],
    transport,
    authorize: async () => decision as boolean,
  });
  const request = { effect: { type: 'tool', tool: 'orders-api/orders.create', args: { item: 'widget', amount: '5' } } };

  assert.deepEqual(await execute(request, 'sess-a'), {
    ok: false,
    code: SKILL_DELEGATE_ERRORS.APPROVAL_REQUIRED,
    approval: { tool: 'orders-api/orders.create', source: 'orders-api', digest: DIGEST },
  });
  decision = { approval: true, reason: 'manual review' };
  const reasoned = await execute(request, 'sess-a');
  assert.deepEqual(reasoned, {
    ok: false,
    code: SKILL_DELEGATE_ERRORS.APPROVAL_REQUIRED,
    approval: {
      tool: 'orders-api/orders.create', source: 'orders-api', digest: DIGEST, reason: 'manual review',
    },
  });
  if (!reasoned.ok) assert.equal(Object.isFrozen(reasoned.approval), true);
  assert.equal(seen.length, 0);

  // An injected approve gate sees the same identity plus the reason and can
  // release the run asynchronously.
  const approved: Array<Record<string, unknown>> = [];
  const gated = createSkillDelegateExecutor({
    tools: [entry({ source: 'orders-api' })],
    transport,
    authorize: async () => decision as boolean,
    approve: async (input: Record<string, unknown>) => {
      approved.push(input);
      return true;
    },
  });
  const released = await gated(request, 'sess-a');
  assert.equal(released.ok, true);
  if (released.ok) {
    assert.deepEqual(released.receipt, {
      tool: 'orders-api/orders.create', source: 'orders-api', digest: DIGEST,
    });
  }
  assert.deepEqual(approved[0], {
    tool: 'orders-api/orders.create',
    source: 'orders-api',
    digest: DIGEST,
    args: { item: 'widget', amount: '5' },
    effect: request.effect,
    request,
    sessionId: 'sess-a',
    reason: 'manual review',
  });
  assert.equal(seen.length, 1);

  // A refusal, a non-boolean answer and thrown failures all stay closed.
  let answer: unknown = false;
  let thrown: unknown = null;
  const deciding = createSkillDelegateExecutor({
    tools: [entry()],
    transport,
    authorize: () => ({ approval: true }) as unknown as boolean,
    approve: () => {
      if (thrown !== null) throw thrown;
      return answer as boolean;
    },
  });
  const plain = { effect: { type: 'tool', tool: 'orders.create', args: { item: 'widget' } } };
  assert.deepEqual(await deciding(plain), { ok: false, code: SKILL_DELEGATE_ERRORS.DENIED });
  answer = 'yes';
  assert.deepEqual(await deciding(plain), { ok: false, code: SKILL_DELEGATE_ERRORS.DENIED });
  thrown = Object.assign(new Error('policy'), { code: 'E_APPROVAL_POLICY' });
  assert.deepEqual(await deciding(plain), { ok: false, code: 'E_APPROVAL_POLICY' });
  thrown = new Error('boom');
  assert.deepEqual(await deciding(plain), { ok: false, code: SKILL_DELEGATE_ERRORS.FAILED });
  thrown = { code: '' };
  assert.deepEqual(await deciding(plain), { ok: false, code: SKILL_DELEGATE_ERRORS.FAILED });

  // Without a reason the approve gate input omits the reason field entirely.
  let seenInput: Record<string, unknown> | null = null;
  answer = true;
  thrown = null;
  const bare = createSkillDelegateExecutor({
    tools: [entry()],
    transport,
    authorize: () => ({ approval: true }) as unknown as boolean,
    approve: (input: Record<string, unknown>) => {
      seenInput = input;
      return true;
    },
  });
  assert.equal((await bare(plain)).ok, true);
  assert.equal('reason' in (seenInput as unknown as Record<string, unknown>), false);
  assert.equal(seen.length, 2);
});
