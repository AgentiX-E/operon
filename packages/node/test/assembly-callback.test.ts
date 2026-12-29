import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import {
  createCallbackBus, encodeSseFrame, hlcKey, parseSseCursor, resumeEvents,
} from '../dist/index.js';
import type { SkillMergeEvent } from '../dist/index.js';
import { NodeError, NODE_ERRORS } from '../dist/errors.js';

const SECRET = 'webhook-secret-value';

const ghSignature = (body: string, secret = SECRET): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

const ghHeaders = (body: string, deliveryId = 'delivery-1', event = 'pull_request', secret = SECRET) => ({
  'X-Hub-Signature-256': ghSignature(body, secret),
  'X-GitHub-Delivery': deliveryId,
  'X-GitHub-Event': event,
});

const mergeBody = (overrides: Record<string, unknown> = {}): string => JSON.stringify({
  action: 'closed',
  pull_request: {
    merged: true,
    merge_commit_sha: 'abc123def4567890abc123def4567890abc123de',
    base: { ref: 'main' },
    head: { sha: 'headsha' },
  },
  ...overrides,
});

const gitlabBody = (overrides: Record<string, unknown> = {}): string => JSON.stringify({
  object_kind: 'merge_request',
  object_attributes: {
    state: 'merged',
    target_branch: 'main',
    merge_commit_sha: 'def456abc123def456abc123def456abc123def4',
  },
  ...overrides,
});

const setup = () => {
  let tick = 1000;
  const bus = createCallbackBus({
    config: { provider: 'github', webhookSecretRef: 'ref/secret', nodeId: 'node-a' },
    secretFor: (ref) => { assert.equal(ref, 'ref/secret'); return SECRET; },
    now: () => { tick += 1; return tick; },
  });
  return bus;
};

test('SSE cursor, resume, frame encoding and HLC helpers', () => {
  assert.equal(parseSseCursor(5), 5);
  assert.equal(parseSseCursor('12'), 12);
  assert.equal(parseSseCursor('x'), null);
  assert.equal(parseSseCursor('-1'), null);
  assert.equal(parseSseCursor(1.2), null);
  assert.equal(parseSseCursor(undefined), null);

  assert.match(hlcKey(1000, 3, 'n'), /^0{9}3e8-0003-n$/);
  assert.throws(() => hlcKey(-1, 0), TypeError);
  assert.throws(() => hlcKey(1, 1.5), TypeError);
  assert.throws(() => hlcKey(1, 0, ''), TypeError);

  assert.deepEqual(resumeEvents(null as never, null), []);
  const event = { seq: 1, envelope: { results: [], applied: [], degraded: [], checks: {}, explain: 'x' } } as unknown as SkillMergeEvent;
  assert.deepEqual(resumeEvents([event], null), [event]);
  assert.deepEqual(resumeEvents([event], 1), []);
  const frame = encodeSseFrame(event);
  assert.equal(frame, 'id: 1\nevent: undefined\ndata: {"results":[],"applied":[],"degraded":[],"checks":{},"explain":"x"}\n\n');
  assert.throws(() => encodeSseFrame(null as never), TypeError);
  assert.throws(() => encodeSseFrame({ seq: 0 } as never), TypeError);
});

test('callback bus validates options and provider config', () => {
  const config = { provider: 'github' as const, webhookSecretRef: 'ref/secret' };
  assert.throws(() => createCallbackBus(null as never), NodeError);
  assert.throws(() => createCallbackBus({ config: null as never, secretFor: () => SECRET }), NodeError);
  assert.throws(() => createCallbackBus({ config: { ...config, provider: 'bitbucket' as never }, secretFor: () => SECRET }), NodeError);
  assert.throws(() => createCallbackBus({ config: { ...config, webhookSecretRef: '' }, secretFor: () => SECRET }), NodeError);
  assert.throws(() => createCallbackBus({ config, secretFor: null as never }), NodeError);
});

test('GitHub webhooks verify HMAC, deduplicate deliveries and reject payload conflicts', async () => {
  const bus = setup();
  const body = mergeBody();
  const headers = ghHeaders(body);
  assert.equal(headers['X-Hub-Signature-256'], ghSignature(body));

  const published = await bus.receiveWebhook(headers, body);
  assert.equal(published.ok, true);
  assert.equal(published.published, true);
  assert.equal(published.duplicate, false);
  assert.equal(published.event?.seq, 1);
  assert.equal(published.event?.branch, 'main');
  assert.equal(published.event?.sha, 'abc123def4567890abc123def4567890abc123de');
  assert.deepEqual(Object.keys(published.event!.envelope), ['results', 'applied', 'degraded', 'checks', 'explain']);
  assert.equal((published.event!.envelope.checks as Record<string, unknown>).merge, true);
  assert.equal(published.event!.envelope.checks.deliveryId, 'delivery-1');
  assert.match(published.event!.envelope.checks.hlc as string, /-node-a$/);
  assert.equal(JSON.stringify(published.event).includes(SECRET), false);

  const duplicate = await bus.receiveWebhook({ ...headers, 'x-hub-signature-256': ghSignature(body) }, body);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.event?.seq, 1);
  assert.equal(bus.events().length, 1);

  const conflictingBody = mergeBody({ action: 'closed', pull_request: { merged: true, merge_commit_sha: 'other', base: { ref: 'main' } } });
  const conflict = await bus.receiveWebhook({ ...ghHeaders(conflictingBody, 'delivery-1') }, conflictingBody);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, NODE_ERRORS.CALLBACK_CONFLICT);
  assert.equal(bus.events().length, 1);

  const secondBody = mergeBody({ pull_request: { merged: true, merge_commit_sha: 'secondsha', base: { ref: 'main' } } });
  const second = await bus.receiveWebhook(ghHeaders(secondBody, 'delivery-2'), secondBody);
  assert.equal(second.ok, true);
  assert.equal(second.event?.seq, 2);
  assert.equal(bus.events().length, 2);
  const full = bus.sseStream();
  assert.match(full, /id: 1\nevent: skill\.merge\n/);
  const resumed = bus.sseStream('1');
  assert.equal(resumed.includes('id: 1\n'), false);
  assert.equal(resumed.includes('id: 2\n'), true);
  assert.equal(bus.sseStream('bad'), full);
});

test('GitHub webhooks reject bad signatures, malformed bodies and non-main or non-merged events', async () => {
  const bus = setup();
  const body = mergeBody();
  assert.equal((await bus.receiveWebhook(null as never, body)).code, NODE_ERRORS.CALLBACK_INVALID);
  assert.equal((await bus.receiveWebhook({}, 42 as never)).code, NODE_ERRORS.CALLBACK_INVALID);
  assert.equal((await bus.receiveWebhook(ghHeaders(body, 'd', 'pull_request', 'wrong'), body)).code, NODE_ERRORS.CALLBACK_SIGNATURE);
  assert.equal((await bus.receiveWebhook({ ...ghHeaders(body), 'X-Hub-Signature-256': 'md5=abc' }, body)).code, NODE_ERRORS.CALLBACK_SIGNATURE);
  assert.equal((await bus.receiveWebhook({ 'X-Hub-Signature-256': ghSignature(body), 'X-GitHub-Event': 'pull_request' }, body)).code, NODE_ERRORS.CALLBACK_INVALID);

  const ignoredEvent = await bus.receiveWebhook(ghHeaders(body, 'd-ignored', 'push'), body);
  assert.equal(ignoredEvent.ok, true);
  assert.equal(ignoredEvent.published, false);
  assert.equal(ignoredEvent.reason, 'ignored-event');

  const notMergedBody = mergeBody({ action: 'closed', pull_request: { merged: false, base: { ref: 'main' } } });
  const notMerged = await bus.receiveWebhook(ghHeaders(notMergedBody, 'd-not-merged'), notMergedBody);
  assert.equal(notMerged.published, false);
  assert.equal(notMerged.reason, 'not-merged');

  const otherBranchBody = mergeBody({ pull_request: { merged: true, merge_commit_sha: 'sha2', base: { ref: 'dev' } } });
  const otherBranch = await bus.receiveWebhook(ghHeaders(otherBranchBody, 'd-branch'), otherBranchBody);
  assert.equal(otherBranch.published, false);
  assert.equal(otherBranch.reason, 'non-main-branch');

  const noBase = mergeBody({ pull_request: { merged: true, merge_commit_sha: 'sha3', base: {} } });
  assert.equal((await bus.receiveWebhook(ghHeaders(noBase, 'd-nobase'), noBase)).code, NODE_ERRORS.CALLBACK_INVALID);
  const noSha = mergeBody({ pull_request: { merged: true, base: { ref: 'main' } } });
  assert.equal((await bus.receiveWebhook(ghHeaders(noSha, 'd-nosha'), noSha)).code, NODE_ERRORS.CALLBACK_INVALID);
  const invalidJson = '{';
  assert.equal((await bus.receiveWebhook(ghHeaders(invalidJson, 'd-json'), invalidJson)).code, NODE_ERRORS.CALLBACK_INVALID);
  const arrayBody = '[]';
  assert.equal((await bus.receiveWebhook(ghHeaders(arrayBody, 'd-array'), arrayBody)).code, NODE_ERRORS.CALLBACK_INVALID);

  const headFallback = mergeBody({ pull_request: { merged: true, base: { ref: 'main' }, head: { sha: 'headonly' } } });
  const fallback = await bus.receiveWebhook(ghHeaders(headFallback, 'd-head'), headFallback);
  assert.equal(fallback.event?.sha, 'headonly');

  const throwing = createCallbackBus({
    config: { provider: 'github', webhookSecretRef: 'ref/secret' },
    secretFor: () => { throw new Error('vault down'); },
  });
  assert.equal((await throwing.receiveWebhook(ghHeaders(body), body)).code, NODE_ERRORS.CALLBACK_INVALID);
  const emptySecret = createCallbackBus({
    config: { provider: 'github', webhookSecretRef: 'ref/secret' },
    secretFor: () => '',
  });
  assert.equal((await emptySecret.receiveWebhook(ghHeaders(body), body)).code, NODE_ERRORS.CALLBACK_INVALID);
});

test('GitLab webhooks verify the token header and accept merge requests', async () => {
  const bus = createCallbackBus({
    config: { provider: 'gitlab', webhookSecretRef: 'ref/secret', mainBranch: 'main' },
    secretFor: () => SECRET,
    now: () => 5000,
  });
  const body = gitlabBody();
  const headers = (token = SECRET, event = 'Merge Request Hook', delivery = 'gl-delivery-1') => ({
    'X-Gitlab-Token': token,
    'X-Gitlab-Event': event,
    'X-Gitlab-Event-UUID': delivery,
  });
  const published = await bus.receiveWebhook(headers(), body);
  assert.equal(published.ok, true);
  assert.equal(published.published, true);
  assert.equal(published.event?.provider, 'gitlab');
  assert.equal(published.event?.deliveryId, 'gl-delivery-1');

  assert.equal((await bus.receiveWebhook(headers('wrong'), body)).code, NODE_ERRORS.CALLBACK_SIGNATURE);
  assert.equal((await bus.receiveWebhook({}, body)).code, NODE_ERRORS.CALLBACK_SIGNATURE);

  const ignored = await bus.receiveWebhook(headers(SECRET, 'Push Hook', 'gl-delivery-2'), body);
  assert.equal(ignored.published, false);
  assert.equal(ignored.reason, 'ignored-event');

  const notMerged = gitlabBody({ object_attributes: { state: 'opened', target_branch: 'main', merge_commit_sha: 'x' } });
  const notMergedResult = await bus.receiveWebhook({ 'X-Gitlab-Token': SECRET, 'X-Gitlab-Event': 'Merge Request Hook' }, notMerged);
  assert.equal(notMergedResult.published, false);
  assert.equal(notMergedResult.reason, 'not-merged');

  const otherTarget = gitlabBody({ object_attributes: { state: 'merged', target_branch: 'release', merge_commit_sha: 'y' } });
  assert.equal((await bus.receiveWebhook({ 'X-Gitlab-Token': SECRET }, otherTarget)).reason, 'non-main-branch');

  const fallbackSha = gitlabBody({
    object_attributes: { state: 'merged', target_branch: 'main' },
    last_commit: { id: 'lastcommit' },
  });
  const fallbackResult = await bus.receiveWebhook({ 'X-Gitlab-Token': SECRET }, fallbackSha);
  assert.equal(fallbackResult.event?.sha, 'lastcommit');
  assert.match(fallbackResult.event?.deliveryId ?? '', /^gitlab:/);

  const noTarget = gitlabBody({ object_attributes: { state: 'merged', merge_commit_sha: 'z' } });
  assert.equal((await bus.receiveWebhook({ 'X-Gitlab-Token': SECRET }, noTarget)).code, NODE_ERRORS.CALLBACK_INVALID);
  const noSha = gitlabBody({ object_attributes: { state: 'merged', target_branch: 'main' } });
  assert.equal((await bus.receiveWebhook({ 'X-Gitlab-Token': SECRET }, noSha)).code, NODE_ERRORS.CALLBACK_INVALID);
});

test('node callbacks converge idempotently across three nodes and fail closed when unwired', async () => {
  const unwired = setup();
  const only = mergeBody({ pull_request: { merged: true, merge_commit_sha: 'sha-unwired', base: { ref: 'main' } } });
  const event = (await unwired.receiveWebhook(ghHeaders(only, 'd-unwired'), only)).event as SkillMergeEvent;
  const unwiredResult = await unwired.onNodeCallback('node-a', event);
  assert.equal(unwiredResult.ok, false);
  assert.equal(unwiredResult.code, NODE_ERRORS.CALLBACK_UNWIRED);

  const applied: string[] = [];
  const bus = createCallbackBus({
    config: { provider: 'github', webhookSecretRef: 'ref/secret' },
    secretFor: () => SECRET,
    converge: (nodeId, evt) => {
      applied.push(nodeId);
      return { headDigest: `head-${evt.sha}` };
    },
  });
  assert.equal((await bus.onNodeCallback('', event)).code, NODE_ERRORS.CALLBACK_INVALID);
  assert.equal((await bus.onNodeCallback('n', null as never)).code, NODE_ERRORS.CALLBACK_INVALID);

  const results = [];
  for (const node of ['operon-node-A', 'operon-cluster-B', 'operon-federation-C']) {
    results.push(await bus.onNodeCallback(node, event));
  }
  assert.deepEqual(results.map((r) => r.ok), [true, true, true]);
  assert.deepEqual(results.map((r) => r.applied), [true, true, true]);
  assert.deepEqual(results.map((r) => r.headDigest), ['head-sha-unwired', 'head-sha-unwired', 'head-sha-unwired']);
  const repeated = await bus.onNodeCallback('operon-node-A', event);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.applied, false);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.headDigest, 'head-sha-unwired');
  assert.equal(applied.length, 3);

  const older = await bus.onNodeCallback('operon-node-A', { ...event, seq: 0 } as never);
  assert.equal(older.code, NODE_ERRORS.CALLBACK_INVALID);

  const broken = createCallbackBus({
    config: { provider: 'github', webhookSecretRef: 'ref/secret' },
    secretFor: () => SECRET,
    converge: () => { throw new Error('fetch failed'); },
  });
  const brokenResult = await broken.onNodeCallback('node-a', event);
  assert.equal(brokenResult.ok, false);
  assert.equal(brokenResult.code, NODE_ERRORS.CALLBACK_INVALID);
  assert.match(brokenResult.message ?? '', /fetch failed/);

  const malformed = createCallbackBus({
    config: { provider: 'github', webhookSecretRef: 'ref/secret' },
    secretFor: () => SECRET,
    converge: () => ({ headDigest: '' }),
  });
  const malformedResult = await malformed.onNodeCallback('node-a', event);
  assert.equal(malformedResult.ok, false);
  assert.match(malformedResult.message ?? '', /headDigest/);
});

test('webhook reception works over a real HTTP hop', async () => {
  const bus = setup();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      void bus.receiveWebhook(req.headers as Record<string, string | undefined>, body).then((result) => {
        res.statusCode = result.ok ? 200 : 400;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: result.ok, published: result.published, duplicate: result.duplicate, seq: result.event?.seq ?? null }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  try {
    const body = mergeBody();
    const response = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST', body, headers: ghHeaders(body, 'http-delivery'),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, published: true, duplicate: false, seq: 1 });
    const duplicateResponse = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST', body, headers: ghHeaders(body, 'http-delivery'),
    });
    assert.deepEqual(await duplicateResponse.json(), { ok: true, published: false, duplicate: true, seq: 1 });
    const badResponse = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST', body, headers: { ...ghHeaders(body, 'x'), 'X-Hub-Signature-256': 'sha256=deadbeef' },
    });
    assert.equal(badResponse.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
