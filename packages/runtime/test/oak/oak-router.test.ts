import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OakError, OAK_ROUTES, createOakRouter, signApproval,
} from '../../dist/oak/index.js';
import type { OakKernelProvider, OakRequest } from '../../dist/oak/index.js';
import { STAY_SCHEMA, STAY_RECORDS, stayQuery } from './fixtures.ts';
import { createOakProvider } from './fixtures/provider.ts';

const COMPILE_BODY = { schema: STAY_SCHEMA, records: STAY_RECORDS };
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const call = (
  router: ReturnType<typeof createOakRouter>, method: string, path: string,
  body?: unknown, headers?: OakRequest['headers'],
) => router.handle({ method, path, ...(body === undefined ? {} : { body }), ...(headers === undefined ? {} : { headers }) });

const compile = (router: ReturnType<typeof createOakRouter>, body: unknown = COMPILE_BODY) => {
  const response = call(router, 'POST', '/oak/kernels', body);
  assert.equal(response.status, 200);
  return response.body.kernelId as string;
};

const realProvider = (): OakKernelProvider => createOakProvider();

test('every refusal maps to a named status and unknown errors are contained', () => {
  const router = createOakRouter(realProvider());
  assert.deepEqual([...router.routes], OAK_ROUTES);
  assert.equal(router.routes.length, 7);

  assert.equal(call(router, 'GET', '/nope').status, 404);
  assert.equal((call(router, 'GET', '/nope').body as { code: string }).code, OAK_ERRORS.ROUTE_UNKNOWN);
  assert.equal(call(router, 'GET', '/oak').status, 404);
  assert.equal(call(router, 'GET', '/oak/unknown').status, 404);
  assert.equal(call(router, 'GET', '/oak/kernels/k1/query').status, 405);
  assert.equal(call(router, 'GET', '/oak/kernels/k1/extra').status, 404);
  assert.equal(call(router, 'GET', '/oak/kernels').status, 405);
  assert.equal(call(router, 'POST', '/oak/kernels/k1').status, 405);
  assert.equal(call(router, 'GET', '/oak/patches').status, 405);
  assert.equal(call(router, 'GET', '/oak/patches/p1/approve').status, 405);
  assert.equal(call(router, 'GET', '/oak/patches/p1/extra').status, 404);
  assert.equal(call(router, 'POST', '/oak/audit/head').status, 405);
  assert.equal(call(router, 'GET', '/oak/audit/bundle').status, 405);
  assert.equal(call(router, 'GET', '/oak/audit/other').status, 404);
  assert.equal(call(router, 'GET', '/oak/audit/head/extra').status, 404);
  assert.equal(call(router, 'GET', '/oak/%E0%A4%A/head').status, 404);

  assert.throws(() => createOakRouter(realProvider(), { idempotencyCapacity: 0 }), (err: unknown) =>
    err instanceof OakError && err.code === OAK_ERRORS.CONFIG);
  assert.throws(() => createOakRouter(realProvider(), { idempotencyCapacity: 1.5 }), (err: unknown) =>
    err instanceof OakError && err.code === OAK_ERRORS.CONFIG);

  const throwing = (error: unknown) => createOakRouter({
    contract: 'operon.oak.provider/1',
    name: 'throwing',
    compile: () => { throw error; },
  } as unknown as OakKernelProvider);
  const boom = call(throwing(new Error('boom')), 'POST', '/oak/kernels', COMPILE_BODY);
  assert.equal(boom.status, 500);
  assert.deepEqual(boom.body, { ok: false, code: OAK_ERRORS.CONFIG, message: 'boom' });
  const raw = call(throwing('oops'), 'POST', '/oak/kernels', COMPILE_BODY);
  assert.deepEqual(raw, { status: 500, body: { ok: false, code: OAK_ERRORS.CONFIG, message: 'internal error' } });
  const custom = call(throwing(new OakError('E_CUSTOM_CODE', 'custom', { a: 1 })), 'POST', '/oak/kernels', COMPILE_BODY);
  assert.equal(custom.status, 500);
  assert.equal((custom.body as { code: string }).code, 'E_CUSTOM_CODE');
  assert.deepEqual((custom.body as { details: unknown }).details, { a: 1 });
  const invalid = call(throwing(new OakError(OAK_ERRORS.REQUEST_INVALID, 'bad', { field: 'x' })), 'POST', '/oak/kernels', COMPILE_BODY);
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.body, {
    ok: false, code: OAK_ERRORS.REQUEST_INVALID, message: 'E_OAK_REQUEST_INVALID: bad', details: { field: 'x' },
  });
  const unshaped = call(throwing(new OakError(OAK_ERRORS.REQUEST_INVALID, 'bad')), 'POST', '/oak/kernels', COMPILE_BODY);
  assert.deepEqual(unshaped.body, { ok: false, code: OAK_ERRORS.REQUEST_INVALID, message: 'E_OAK_REQUEST_INVALID: bad', details: {} });
});

test('compile validates the request shape and exposes compile + freeze', () => {
  const router = createOakRouter(realProvider());
  const invalidBodies: unknown[] = [
    null, [], 'x', 1, {}, { schema: {} }, { schema: {}, records: 'x' },
    { schema: STAY_SCHEMA, records: [], functions: 'x' },
    { schema: STAY_SCHEMA, records: [], policy: 'x' },
    { schema: STAY_SCHEMA, records: [], evaluator: 'x' },
    { schema: STAY_SCHEMA, records: [], deriveRules: 'x' },
    { schema: STAY_SCHEMA, records: [], chunkSize: 'x' },
    { schema: STAY_SCHEMA, records: [], toolchain: 5 },
    { schema: STAY_SCHEMA, records: [], generation: 'x' },
    { schema: STAY_SCHEMA, records: [], parentRef: 5 },
  ];
  for (const body of invalidBodies) {
    const response = call(router, 'POST', '/oak/kernels', body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal((response.body as { code: string }).code, OAK_ERRORS.REQUEST_INVALID);
  }
  assert.equal((call(router, 'GET', '/oak/audit/head').body as { length: number }).length, 0);

  const full = call(router, 'POST', '/oak/kernels?trace=1', {
    schema: STAY_SCHEMA,
    records: STAY_RECORDS,
    functions: [],
    policy: {},
    evaluator: { id: 'e', digest: 'd', rules: ['r'] },
    deriveRules: [],
    chunkSize: 2,
    toolchain: 'node:oak/router',
    generation: 0,
    parentRef: null,
    ows:{ custom: true },
  });
  assert.equal(full.status, 200);
  assert.equal((full.body as { ok: boolean }).ok, true);
  const head = call(router, 'GET', '/oak/audit/head?x=1').body as { ok: boolean; length: number; head: string };
  assert.equal(head.ok, true);
  assert.equal(head.length, 2);
  assert.equal(head.head.length, 64);

  const view = call(router, 'GET', '/oak/kernels/%20missing');
  assert.equal(view.status, 404);
  assert.equal((view.body as { code: string }).code, OAK_ERRORS.KERNEL_NOT_FOUND);
  const found = call(router, 'GET', `/oak/kernels/${(full.body as { kernelId: string }).kernelId}`);
  assert.equal(found.status, 200);
  assert.equal(((found.body as { kernel: { toolchain: string } }).kernel).toolchain, 'node:oak/router');
  assert.equal(call(router, 'GET', `/oak/kernels/${(full.body as { kernelId: string }).kernelId}/extra`).status, 404);
});

test('query accepts read-only requests and returns structured refusals in 200', () => {
  const router = createOakRouter(realProvider());
  const kernelId = compile(router);
  const query = stayQuery({
    select: ['name', 'nightlyRate'],
    filters: [{ kind: 'numeric', property: 'nightlyRate', op: 'lte', value: 150 }],
  });
  const ok = call(router, 'POST', `/oak/kernels/${kernelId}/query`, { query, slots: { nights: 1, k: 1 } });
  assert.equal(ok.status, 200);
  assert.equal((ok.body as { ok: boolean }).ok, true);
  assert.deepEqual((ok.body as { verdict: { ids: string[] } }).verdict.ids, ['s2']);

  const plain = call(router, 'POST', `/oak/kernels/${kernelId}/query`, { query });
  assert.equal((plain.body as { verdict: { ok: boolean } }).verdict.ok, true);
  const naive = call(router, 'POST', `/oak/kernels/${kernelId}/query`, { query, applyFinalizer: false });
  assert.equal((naive.body as { verdict: { finalizer: { changes: unknown[] } } }).verdict.finalizer.changes.length, 0);
  const nullFinalizer = call(router, 'POST', `/oak/kernels/${kernelId}/query`, { query, applyFinalizer: null });
  assert.equal((nullFinalizer.body as { verdict: { ok: boolean } }).verdict.ok, true);

  const malformed: unknown[] = [
    null, [], {}, { query: 'x' }, { query, slots: 'x' }, { query, applyFinalizer: 'x' },
  ];
  for (const body of malformed) {
    const response = call(router, 'POST', `/oak/kernels/${kernelId}/query`, body);
    assert.equal(response.status, 400);
  }
  const missing = call(router, 'POST', '/oak/kernels/missing/query', { query });
  assert.equal(missing.status, 404);
  assert.equal((missing.body as { code: string }).code, OAK_ERRORS.KERNEL_NOT_FOUND);
  const refused = call(router, 'POST', `/oak/kernels/${kernelId}/query`, { query: { target: 'Ghost' } });
  assert.equal(refused.status, 200);
  assert.equal((refused.body as { verdict: { refused: boolean } }).verdict.refused, true);
  assert.equal((call(router, 'GET', '/oak/audit/head').body as { length: number }).length, 2);
});

test('patches propose and approve through the router with full input validation', () => {
  const router = createOakRouter(realProvider());
  const kernelId = compile(router);
  const badBodies: unknown[] = [
    null, [], {}, { kernelId: '', sigmas: [], round: 1 },
    { kernelId, sigmas: 'x', round: 1 },
    { kernelId, sigmas: [], round: '1' },
    { kernelId, sigmas: [], round: 1, sampleKeys: 'x' },
    { kernelId, sigmas: [], round: 1, sampleKeys: [1] },
    { kernelId, sigmas: [], round: 1, judge: 1 },
  ];
  for (const body of badBodies) {
    assert.equal(call(router, 'POST', '/oak/patches', body).status, 400);
  }
  const invalidPatch = call(router, 'POST', '/oak/patches', { kernelId, sigmas: [], round: 1 });
  assert.equal(invalidPatch.status, 400);
  assert.equal((invalidPatch.body as { code: string }).code, OAK_ERRORS.QUERY_INVALID);

  const proposed = call(router, 'POST', '/oak/patches', {
    kernelId, sigmas: [{
      u: 'S', a: 'relax', delta: { op: 'setProperty', property: 'nightlyRate', field: 'maxCount', value: 5 }, rho: 0.5,
    }], round: 1, sampleKeys: ['Stay:s1'], judge: 'judge:router',
  });
  assert.equal(proposed.status, 200);
  const patch = (proposed.body as { patch: { patchId: string; provenance: { judge: string } } }).patch;
  assert.equal((proposed.body as { patchId: string }).patchId, patch.patchId);
  assert.equal(patch.provenance.judge, 'judge:router');

  const minimal = call(router, 'POST', '/oak/patches', {
    kernelId, sigmas: [{ u: 'Q', a: 'inject', delta: { op: 'injectSlotFilter', property: 'name', slot: 'wanted' }, rho: 0.2 }],
    round: 2,
  });
  assert.equal(minimal.status, 200);

  const badApprove: unknown[] = [
    null, [], {}, { approvals: 'x' }, { approvals: [], anchor: 'x' }, { approvals: [], trial: 5 }, { approvals: [], actor: 1 },
  ];
  for (const body of badApprove) {
    assert.equal(call(router, 'POST', `/oak/patches/${patch.patchId}/approve`, body).status, 400);
  }
  const unsigned = call(router, 'POST', `/oak/patches/${patch.patchId}/approve`, { approvals: [] });
  assert.equal(unsigned.status, 403);
  assert.equal((unsigned.body as { code: string }).code, OAK_ERRORS.PATCH_NOT_SIGNED);

  const approval = signApproval(patch as never, { actor: 'reviewer' });
  const approved = call(router, 'POST', `/oak/patches/${patch.patchId}/approve`, {
    approvals: [approval],
    anchor: null,
    trial: null,
    actor: 'operator',
  });
  assert.equal(approved.status, 200);
  assert.equal((approved.body as { generation: number }).generation, 1);
  assert.equal((approved.body as { parentRef: string }).parentRef, kernelId);
  const missingPatch = call(router, 'POST', '/oak/patches/missing/approve', { approvals: [] });
  assert.equal(missingPatch.status, 404);
  assert.equal((missingPatch.body as { code: string }).code, OAK_ERRORS.PATCH_NOT_FOUND);
  const missingKernel = call(router, 'POST', '/oak/patches', {
    kernelId: 'missing', sigmas: [{ u: 'S', a: 'add', delta: { op: 'setProperty', property: 'nightlyRate', field: 'maxCount', value: 5 }, rho: 0.5 }], round: 1,
  });
  assert.equal(missingKernel.status, 404);

  const defaultApprove = call(router, 'POST', `/oak/patches/${(minimal.body as { patchId: string }).patchId}/approve`, {
    approvals: [signApproval(minimal.body as never, { actor: 'reviewer' })],
  });
  assert.equal(defaultApprove.status, 200);

  const bundle = call(router, 'POST', '/oak/audit/bundle');
  assert.equal(bundle.status, 200);
  assert.equal((bundle.body as { ok: boolean }).ok, true);
  assert.ok((bundle.body as { bundle: { length: number } }).bundle.length > 0);
});

test('idempotency replays, conflicts and evicts at capacity', () => {
  const provider = realProvider();
  const router = createOakRouter(provider, { idempotencyCapacity: 2 });
  const body = json(COMPILE_BODY) as Record<string, unknown>;
  const headers = { 'Idempotency-Key': 'k1' };
  const first = call(router, 'POST', '/oak/kernels', body, headers);
  assert.equal(first.status, 200);
  const auditAfterFirst = (call(router, 'GET', '/oak/audit/head').body as { length: number }).length;
  assert.equal(auditAfterFirst, 2);
  const replay = call(router, 'POST', '/oak/kernels', body, headers);
  assert.deepEqual(replay, first);
  assert.equal((call(router, 'GET', '/oak/audit/head').body as { length: number }).length, 2);

  const lower = call(router, 'POST', '/oak/kernels', body, { 'idempotency-key': 'k1' });
  assert.deepEqual(lower, first);

  const conflictBody = call(router, 'POST', '/oak/kernels', { schema: STAY_SCHEMA, records: [] }, { 'Idempotency-Key': 'k1' });
  assert.equal(conflictBody.status, 409);
  assert.equal((conflictBody.body as { code: string }).code, OAK_ERRORS.IDEMPOTENCY_CONFLICT);
  const crossRoute = call(router, 'POST', '/oak/patches', {
    kernelId: (first.body as { kernelId: string }).kernelId, sigmas: [], round: 1,
  }, headers);
  assert.equal(crossRoute.status, 409);
  assert.equal((crossRoute.body as { code: string }).code, OAK_ERRORS.IDEMPOTENCY_CONFLICT);

  // Array headers take the first value; empty keys are ignored.
  const arrayKey = call(router, 'POST', '/oak/kernels', body, { 'idempotency-key': ['k1', 'other'] });
  assert.deepEqual(arrayKey, first);
  const noKey = call(router, 'POST', '/oak/kernels', { schema: STAY_SCHEMA, records: [] }, { 'Idempotency-Key': '' });
  assert.equal(noKey.status, 200);
  const malformedHeader = call(router, 'POST', '/oak/kernels', { schema: STAY_SCHEMA, records: [] }, {
    'idempotency-key': [5 as unknown as string],
  });
  assert.equal(malformedHeader.status, 200);

  // A 4xx failure is not cached, so the same key can be retried with a valid body.
  const retryKey = { 'Idempotency-Key': 'retry' };
  const failed = call(router, 'POST', '/oak/kernels', { schema: {}, records: [] }, retryKey);
  assert.equal(failed.status, 400);
  const retried = call(router, 'POST', '/oak/kernels', body, retryKey);
  assert.equal(retried.status, 200);
  const replayedRetry = call(router, 'POST', '/oak/kernels', body, retryKey);
  assert.deepEqual(replayedRetry, retried);

  // Capacity 2: k1 and retry are stored; inserting another evicts the oldest.
  const before = (call(router, 'GET', '/oak/audit/head').body as { length: number }).length;
  const third = call(router, 'POST', '/oak/kernels', body, { 'Idempotency-Key': 'k3' });
  assert.equal(third.status, 200);
  const after = (call(router, 'GET', '/oak/audit/head').body as { length: number }).length;
  assert.equal(after, before + 2);
  // retry is still cached: replay does not append audit events.
  const stillCached = call(router, 'POST', '/oak/kernels', body, retryKey);
  assert.deepEqual(stillCached, retried);
  assert.equal((call(router, 'GET', '/oak/audit/head').body as { length: number }).length, after);
  // k1 was evicted: the same key compiles again and appends two events.
  const evicted = call(router, 'POST', '/oak/kernels', body, headers);
  assert.equal(evicted.status, 200);
  assert.equal((call(router, 'GET', '/oak/audit/head').body as { length: number }).length, after + 2);
});
