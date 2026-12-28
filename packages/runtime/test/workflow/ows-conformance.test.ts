import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  compileOpenWorkflowDocument, runOpenWorkflowDocument, validateOpenWorkflowDocument,
  WorkflowError, WORKFLOW_ERRORS, OWS_SCHEMA,
} from '../../dist/workflow/index.js';
import type { FunctionRegistry, GlobalFunction, OwsRunOptions, OwsRunResult } from '../../dist/workflow/index.js';

const FIXTURES = new URL('./fixtures/openworkflow/', import.meta.url);
const EXAMPLES = new URL('./fixtures/openworkflow/examples/', import.meta.url);
const CTK = new URL('./fixtures/openworkflow/ctk/', import.meta.url);

interface ProvenanceFile {
  readonly sourcePath: string;
  readonly sourceSha256: string;
  readonly fixtureSha256: string;
}
interface Provenance {
  readonly source: string;
  readonly commit: string;
  readonly files: Record<string, ProvenanceFile>;
}

const readText = (url: URL): string => readFileSync(url, 'utf8');
const readJson = (url: URL): unknown => JSON.parse(readText(url)) as unknown;
const sha256 = (url: URL): string => createHash('sha256').update(readFileSync(url)).digest('hex');
const exampleNames = (): string[] => readdirSync(EXAMPLES).filter((name) => name.endsWith('.json')).sort();
const fixture = (name: string): unknown => readJson(new URL(`${name}.json`, EXAMPLES));

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface CapturedCall {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
  readonly args: Record<string, unknown>;
}
interface Route {
  readonly status?: number;
  readonly body?: unknown;
}

const COMMUNICATION_ERROR = 'https://open-workflow-specification.org/spec/1.0.0/errors/communication';

function httpTool(base: string, captured: CapturedCall[]): GlobalFunction {
  return async (args: Record<string, unknown>, ctx: Record<string, unknown>): Promise<unknown> => {
    const method = String(args.method ?? 'get').toUpperCase();
    const endpoint = isPlain(args.endpoint) ? String(args.endpoint.uri ?? '') : String(args.endpoint ?? '');
    const context = isPlain(ctx.context) ? ctx.context : {};
    const input = { ...context, ...(isPlain(ctx.input) ? ctx.input : {}) };
    const substituted = endpoint.replace(/\{([^}]+)\}/g, (match, key: string) =>
      encodeURIComponent(String(input[key] ?? '')) || match);
    const upstream = new URL(substituted);
    const target = new URL(base);
    target.pathname = upstream.pathname;
    upstream.searchParams.forEach((value, key) => target.searchParams.set(key, value));
    const query: Record<string, string> = {};
    if (isPlain(args.query)) {
      for (const [key, value] of Object.entries(args.query)) {
        target.searchParams.set(key, String(value));
        query[key] = String(value);
      }
    }
    const headers: Record<string, string> = {};
    if (isPlain(args.headers)) {
      for (const [key, value] of Object.entries(args.headers)) headers[key] = String(value);
    }
    if (isPlain(args.endpoint) && isPlain(args.endpoint.authentication) && isPlain(args.endpoint.authentication.bearer)) {
      const token = args.endpoint.authentication.bearer.token;
      if (typeof token === 'string') headers.authorization = `Bearer ${token}`;
    }
    let payload: string | undefined;
    if (args.body !== undefined) {
      payload = JSON.stringify(args.body);
      headers['content-type'] = 'application/json';
    }
    captured.push({ method, path: target.pathname, query, headers, args });
    const response = await fetch(target, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
    });
    const text = await response.text();
    const content: unknown = text === '' ? null : JSON.parse(text);
    if (args.output === 'response') {
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => { responseHeaders[key] = value; });
      return { statusCode: response.status, headers: responseHeaders, content };
    }
    if (!response.ok) {
      const err = new WorkflowError(COMMUNICATION_ERROR, `http ${response.status}`);
      err.status = response.status;
      throw err;
    }
    return content;
  };
}

async function withServer(
  routes: Record<string, Route>,
  body: (captured: CapturedCall[], tools: FunctionRegistry) => Promise<void>,
): Promise<void> {
  const captured: CapturedCall[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = routes[url.pathname] ?? {};
      const echo = {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        authorization: req.headers.authorization ?? null,
        body: chunks.length === 0 ? null : JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
      };
      res.writeHead(route.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(route.body ?? echo));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const { port } = server.address() as AddressInfo;
    await body(captured, { http: httpTool(`http://127.0.0.1:${port}`, captured) });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => { if (err) reject(err); else resolve(); });
    });
  }
}

const runFixture = async (
  name: string,
  input: unknown,
  tools: FunctionRegistry,
  options: Omit<OwsRunOptions, 'functions'> = {},
): Promise<OwsRunResult> =>
  runOpenWorkflowDocument(compileOpenWorkflowDocument(fixture(name)), input, { functions: tools, ...options });

test('official Open Workflow fixtures and CTK features match their provenance digests', () => {
  const prov = readJson(new URL('PROVENANCE.json', FIXTURES)) as Provenance;
  assert.equal(prov.source, 'https://github.com/open-workflow-specification/specification');
  assert.equal(prov.commit, '65df6bbc0ce656ab843fa7146f9705ac81f28016');
  const entries = Object.entries(prov.files);
  assert.equal(entries.length, 87);
  const names = exampleNames();
  assert.equal(names.length, 75);
  const features = readdirSync(CTK).filter((name) => name.endsWith('.feature')).sort();
  assert.equal(features.length, 12);
  for (const [relative, meta] of entries) {
    assert.match(meta.sourceSha256, /^[0-9a-f]{64}$/);
    assert.equal(sha256(new URL(relative, FIXTURES)), meta.fixtureSha256, relative);
  }
  for (const name of names) assert.ok(`examples/${name}` in prov.files, name);
  for (const name of features) assert.ok(`ctk/${name}` in prov.files, name);
});

test('CTK inventory is pinned with exact scenario counts per feature', () => {
  const counts: Record<string, number> = {};
  const titles: string[] = [];
  for (const name of readdirSync(CTK).filter((entry) => entry.endsWith('.feature')).sort()) {
    const text = readText(new URL(name, CTK));
    const scenarios = [...text.matchAll(/^\s*Scenario:\s*(.+)$/gm)].map((match) => match[1]!.trim());
    counts[name] = scenarios.length;
    titles.push(...scenarios);
  }
  assert.deepEqual(counts, {
    'branch.feature': 1,
    'call.feature': 6,
    'data-flow.feature': 3,
    'do.feature': 1,
    'emit.feature': 1,
    'expression.feature': 5,
    'flow.feature': 2,
    'for.feature': 1,
    'raise.feature': 1,
    'set.feature': 1,
    'switch.feature': 3,
    'try.feature': 2,
  });
  assert.equal(titles.length, 27);
  assert.ok(titles.includes('Input Filtering'));
  assert.ok(titles.includes('Expression emitting a single value is returned as-is'));
});

test('official example suite classifies into adapted, unsupported and invalid buckets', () => {
  const adapted: string[] = [];
  const buckets: Record<string, string[]> = {};
  const tagHits: Record<string, number> = {};
  for (const name of exampleNames()) {
    const raw = fixture(name.slice(0, -5));
    const validation = validateOpenWorkflowDocument(raw);
    if (validation.ok) {
      adapted.push(name);
      const plan = compileOpenWorkflowDocument(raw);
      assert.equal(plan.schema, OWS_SCHEMA);
      assert.equal(plan.digest, compileOpenWorkflowDocument(raw).digest);
      assert.deepEqual(validation.unsupported, []);
      continue;
    }
    const bucket = validation.unsupported.length === 0 ? 'invalid' : validation.unsupported.join('+');
    (buckets[bucket] ??= []).push(name);
    for (const tag of validation.unsupported) tagHits[tag] = (tagHits[tag] ?? 0) + 1;
    assert.throws(
      () => compileOpenWorkflowDocument(raw),
      (err: unknown) => err instanceof WorkflowError && err.code === validation.issues[0]!.code,
    );
  }
  assert.equal(adapted.length, 72);
  assert.deepEqual(
    Object.fromEntries(Object.entries(buckets).map(([key, list]) => [key, list.length])),
    {
      invalid: 3,
    },
  );
  assert.deepEqual(tagHits, {});
  assert.deepEqual(buckets.invalid, [
    'invalid__extra-property-in-call.json',
    'invalid__listen-any-until-any-until.json',
    'invalid__two-tasks-in-one-item.json',
  ]);
  for (const name of [
    'call-http-query-parameters.json',
    'conditional-task.json',
    'switch-then-string.json',
    'try-catch-then-directive.json',
    'call-http-endpoint-interpolation.json',
    'do-multiple.json',
    'for-inline-array.json',
    'for-inline-primitive-array.json',
    'raise-inline.json',
    'star-wars-homeworld.json',
    'try-catch-then.json',
    'try-catch-retry-inline.json',
    'call-asyncapi-subscribe-consume-until.json',
    'call-asyncapi-subscribe-consume-while.json',
    'authentication-oauth2-secret.json',
    'authentication-oidc-secret.json',
    'authentication-reusable.json',
    'call-custom-function-inline.json',
    'raise-reusable.json',
    'try-catch-retry-reusable.json',
    'fork.json',
    'wait-duration-inline.json',
    'wait-duration-iso8601.json',
    'run-container-cleanup-always.json',
    'run-container-cleanup-eventually.json',
    'run-container-stdin-and-arguments.json',
    'run-container-with-name.json',
    'run-container-with-pull-policy.json',
    'run-container.json',
    'run-return-all.json',
    'run-return-code.json',
    'run-return-none.json',
    'run-return-stderr.json',
    'run-script-with-arguments.json',
    'run-script-with-stdin-and-arguments.json',
    'run-shell-external-script.json',
    'run-shell-stdin-and-arguments.json',
    'run-subflow.json',
    'accumulate-room-readings.json',
    'for.json',
    'listen-to-all.json',
    'listen-to-all_read-envelope.json',
    'listen-to-any-filter.json',
    'listen-to-any-forever-foreach.json',
    'listen-to-any-until-condition.json',
    'listen-to-any-until-consumed.json',
    'listen-to-any.json',
    'listen-to-one.json',
    'mock-service-extension.json',
    'schedule-cron.json',
    'schedule-event-driven.json',
    'set.json',
    'set-expression.json',
  ]) {
    assert.ok(adapted.includes(name), name);
  }
});

test('adapted official HTTP examples execute against a real loopback server', async () => {
  await withServer({
    '/v2/pet/404': { status: 404, body: { error: 'not found' } },
    '/api': { status: 503, body: { error: 'unavailable' } },
  }, async (captured, tools) => {
    const query = await runFixture('call-http-query-parameters', { searchQuery: 'Luke' }, tools);
    assert.equal(query.status, 'completed');
    assert.deepEqual((query.output as Record<string, unknown>).query, { search: 'Luke' });
    assert.equal(captured.at(-1)!.path, '/api/people/');
    assert.equal(captured.at(-1)!.method, 'GET');

    const headers = await runFixture('call-http-query-headers-expressions', { searchQuery: 'Leia' }, tools);
    assert.equal(headers.status, 'completed');
    assert.deepEqual((headers.output as Record<string, unknown>).query, { search: 'Leia' });
    assert.deepEqual(
      Object.entries(captured.at(-1)!.headers).filter(([key]) => key.toLowerCase() === 'accept'),
      [['Accept', 'application/json']],
    );

    const outputHeaders = await runFixture('call-http-output-headers', { petId: 1 }, tools);
    assert.equal(outputHeaders.status, 'completed');
    const filtered = outputHeaders.output as Record<string, unknown>;
    assert.equal(filtered.statusCode, 200);
    assert.deepEqual((filtered.pet as Record<string, unknown>).path, '/v2/pet/1');
    assert.ok(isPlain(filtered.headers));

    const bearer = await runFixture('authentication-bearer-uri-format', { token: 'tkn-1' }, tools);
    assert.equal(bearer.status, 'completed');
    assert.equal((bearer.output as Record<string, unknown>).authorization, 'Bearer tkn-1');

    const redirect = await runFixture('call-http-redirect', { searchQuery: 'R2' }, tools);
    assert.equal(redirect.status, 'completed');
    assert.equal(captured.at(-1)!.args.redirect, true);
    assert.deepEqual((redirect.output as Record<string, unknown>).query, { search: 'R2' });

    const single = await runFixture('do-single', { petId: 7 }, tools);
    assert.equal(single.status, 'completed');
    assert.equal((single.output as Record<string, unknown>).path, '/v2/pet/7');

    const underage = await runFixture('conditional-task', { customer: { age: 17 }, bet: { amount: 5 } }, tools);
    assert.equal(underage.status, 'failed');
    assert.deepEqual(underage.fault, {
      type: 'https://superbet-casinos.com/customer/access-forbidden',
      title: 'Access Forbidden',
      status: 400,
      instance: '/do/0/raiseErrorIfUnderage',
      detail: null,
    });
    const adult = await runFixture('conditional-task', { customer: { age: 21 }, bet: { amount: 5 } }, tools);
    assert.equal(adult.status, 'completed');
    assert.deepEqual((adult.output as Record<string, unknown>).body, {
      customer: { age: 21 },
      bet: { amount: 5 },
    });
    assert.equal(adult.trace.some((entry) => entry.task === 'raiseErrorIfUnderage' && entry.status === 'skipped'), true);

    const electronic = await runFixture('switch-then-string', { orderType: 'electronic' }, tools);
    assert.equal(electronic.status, 'completed');
    assert.deepEqual(electronic.output, { validate: true, status: 'fulfilled' });
    const unknownOrder = await runFixture('switch-then-string', { orderType: 'other' }, tools);
    assert.deepEqual(unknownOrder.output, { log: 'warn', message: "something's wrong" });

    const emitted = await runFixture('emit', {}, tools);
    assert.equal(emitted.status, 'completed');
    assert.equal(emitted.events.length, 1);
    assert.equal(emitted.events[0]!.type, 'com.petstore.order.placed.v1');
    assert.equal(emitted.events[0]!.source, 'https://petstore.com');
    assert.equal((emitted.events[0]!.data as Record<string, unknown>).items !== undefined, true);

    const caught = await runFixture('try-catch', { petId: 404 }, tools);
    assert.equal(caught.status, 'completed');
    assert.deepEqual(caught.output, { petId: 404 });
    const error = caught.context.error as Record<string, unknown>;
    assert.equal(error.type, COMMUNICATION_ERROR);
    assert.equal(error.status, 404);

    const directive = await runFixture('try-catch-then-directive', {}, tools);
    assert.equal(directive.status, 'completed');
    assert.deepEqual(directive.output, { status: 'failed' });
    assert.equal(directive.trace.some((entry) => entry.task === 'continueProcessing'), false);
    assert.equal(directive.trace.some((entry) => entry.task === 'recordFailure' && entry.status === 'completed'), true);
  });
});

test('newly adapted expression, export and control-flow examples execute', async () => {
  await withServer({
    '/api/people/1': { body: { homeworld: 'https://example.test/planets/1' } },
    '/planets/1': { body: { name: 'Tatooine' } },
    '/v2/pet/9': { status: 503, body: { error: 'unavailable' } },
    '/v2/pet/404': { status: 404, body: { error: 'not found' } },
  }, async (captured, tools) => {
    const interpolated = await runFixture('call-http-endpoint-interpolation', { petId: 5 }, tools);
    assert.equal(interpolated.status, 'completed');
    assert.equal(captured.at(-1)!.path, '/v2/pet/5');

    const multi = await runFixture('do-multiple', { petId: 3 }, tools);
    assert.equal(multi.status, 'completed');
    assert.equal(captured.at(-1)!.path, '/v2/pet/3');
    assert.equal(captured.at(-1)!.method, 'PUT');
    assert.equal((captured.at(-1)!.args.body as Record<string, unknown>).status, 'sold');

    const colors = await runFixture('for-inline-array', {}, tools);
    assert.equal(colors.status, 'completed');
    assert.equal((colors.output as { processed: unknown[] }).processed.length, 3);

    const numbers = await runFixture('for-inline-primitive-array', {}, tools);
    assert.equal(numbers.status, 'completed');
    assert.deepEqual(numbers.output, { sum: 6 });

    const starWars = await runFixture('star-wars-homeworld', { id: 1 }, tools);
    assert.equal(starWars.status, 'completed');
    assert.equal(captured.at(-2)!.path, '/api/people/1');
    assert.equal(captured.at(-1)!.path, '/planets/1');
    assert.deepEqual(starWars.output, { name: 'Tatooine' });
    assert.equal(starWars.context.homeworld, 'https://example.test/planets/1');

    const tryCatchThen = await runFixture('try-catch-then', { petId: 404 }, tools);
    assert.equal(tryCatchThen.status, 'completed');
    assert.equal(tryCatchThen.events.length, 1);
    assert.equal(tryCatchThen.events[0]!.type, 'io.swagger.petstore.events.pets.not-found.v1');
    assert.equal((tryCatchThen.context.error as Record<string, unknown>).type, COMMUNICATION_ERROR);
    assert.equal((tryCatchThen.context.error as Record<string, unknown>).instance, '/do/0/tryGetPet/try/0/getPet');
    assert.equal(tryCatchThen.trace.some((entry) => entry.task === 'buyPet' && entry.status === 'skipped'), true);

    const sleeps: number[] = [];
    let ticks = 0;
    const retried = await runFixture('try-catch-retry-inline', { petId: 9 }, tools, {
      sleep: async (milliseconds) => { sleeps.push(milliseconds); },
      now: () => new Date(1_700_000_000_000 + (ticks += 1) * 1000),
    });
    assert.equal(retried.status, 'completed');
    assert.deepEqual(retried.output, { petId: 9 });
    assert.deepEqual(sleeps, [3000, 6000, 12000, 24000]);
    assert.equal(captured.filter((call) => call.path === '/v2/pet/9').length, 5);
    assert.equal(retried.trace.filter((entry) => entry.task === 'tryGetPet' && entry.status === 'retried').length, 4);
    assert.equal(retried.trace.filter((entry) => entry.task === 'getPet' && entry.status === 'failed').length, 5);

    const raised = await runFixture('raise-inline', {}, tools);
    assert.equal(raised.status, 'failed');
    assert.deepEqual(raised.fault, {
      type: 'https://open-workflow-specification.org/errors/not-implemented',
      title: 'Not Implemented',
      status: 500,
      instance: '/do/0/notImplemented',
      detail: "The workflow 'raise-not-implemented:0.1.0' is a work in progress and cannot be run yet",
    });

    const matchInput = {
      correlationId: 'c1',
      userId: 'c1',
      contact: { firstName: 'Ada', lastName: 'Lovelace' },
      payload: { from: { firstName: 'Ada', lastName: 'Lovelace' } },
    };
    const until = await runFixture('call-asyncapi-subscribe-consume-until', matchInput, {
      asyncapi: (args) => args,
    });
    assert.equal(until.status, 'completed');
    const untilArgs = until.output as { subscription: { filter: boolean; consume: { until: boolean } } };
    assert.equal(untilArgs.subscription.filter, true);
    assert.equal(untilArgs.subscription.consume.until, false);

    const whileRun = await runFixture('call-asyncapi-subscribe-consume-while', matchInput, {
      asyncapi: (args) => args,
    });
    assert.equal(whileRun.status, 'completed');
    const whileArgs = whileRun.output as { subscription: { consume: { while: boolean } } };
    assert.equal(whileArgs.subscription.consume.while, true);
  });
});

test('newly adapted fork and wait examples execute through injected seams', async () => {
  await withServer({
    '/api/v3/alert/nurses': { body: { alerted: 'nurse' } },
    '/api/v3/alert/doctor': { body: { alerted: 'doctor' } },
  }, async (captured, tools) => {
    const alarm = await runFixture('fork', {
      patient: { fullName: 'Ada' }, room: { number: 7 },
    }, tools);
    assert.equal(alarm.status, 'completed');
    const alarmOutput = alarm.output as Record<string, unknown>;
    assert.ok(alarmOutput.alerted === 'nurse' || alarmOutput.alerted === 'doctor');
    assert.ok(captured.length >= 1);
    assert.deepEqual(
      (captured[0]!.args.body as Record<string, unknown>),
      { patientId: 'Ada', room: 7 },
    );
    assert.equal(captured[0]!.method, 'PUT');

    const sleeps: number[] = [];
    const options = { sleep: async (milliseconds: number) => { sleeps.push(milliseconds); } };
    const inline = await runFixture('wait-duration-inline', {}, tools, options);
    assert.equal(inline.status, 'completed');
    const iso = await runFixture('wait-duration-iso8601', {}, tools, options);
    assert.equal(iso.status, 'completed');
    assert.deepEqual(sleeps, [30000, 30000]);
  });
});

test('reusable use components resolve retries, errors, functions, secrets and authentications', async () => {
  await withServer({
    '/v2/pet/1': { body: { id: 1, name: 'doggie', status: 'available' } },
    '/v2/pet/69': { body: { id: 69, name: 'rex', status: 'sold' } },
    '/v2/pet/9': { status: 503, body: { error: 'unavailable' } },
  }, async (captured, tools) => {
    const bearer = await runFixture('authentication-reusable', { petId: 1, token: 'tkn-shared' }, tools);
    assert.equal(bearer.status, 'completed');
    assert.equal(captured.at(-1)!.headers.authorization, 'Bearer tkn-shared');
    assert.deepEqual(bearer.output, { id: 1, name: 'doggie', status: 'available' });

    const secret = {
      authority: 'https://auth.example.test',
      grant: 'client_credentials',
      client: { id: 'c', secret: 's' },
    };
    const oauth2 = await runFixture('authentication-oauth2-secret', { petId: 1 }, tools, { secrets: { mySecret: secret } });
    assert.equal(oauth2.status, 'completed');
    const oauthAuth = (captured.at(-1)!.args.endpoint as { authentication: Record<string, unknown> }).authentication;
    assert.deepEqual(oauthAuth, { oauth2: secret });

    const oidc = await runFixture('authentication-oidc-secret', { petId: 1 }, tools, { secrets: { mySecret: secret } });
    assert.equal(oidc.status, 'completed');
    const oidcAuth = (captured.at(-1)!.args.endpoint as { authentication: Record<string, unknown> }).authentication;
    assert.deepEqual(oidcAuth, { oidc: secret });

    const custom = await runFixture('call-custom-function-inline', {}, tools);
    assert.equal(custom.status, 'completed');
    assert.equal(captured.at(-1)!.path, '/v2/pet/69');

    const raised = await runFixture('raise-reusable', {}, tools);
    assert.equal(raised.status, 'failed');
    assert.deepEqual(raised.fault, {
      type: 'https://open-workflow-specification.org/errors/not-implemented',
      title: 'Not Implemented',
      status: 500,
      instance: '/do/0/notImplemented',
      detail: "The workflow 'raise-not-implemented:0.1.0' is a work in progress and cannot be run yet",
    });
    assert.deepEqual(Object.keys(raised.context), []);
    assert.equal(JSON.stringify(raised).includes('mySecret'), false);

    const sleeps: number[] = [];
    let ticks = 0;
    const retried = await runFixture('try-catch-retry-reusable', { petId: 9 }, tools, {
      sleep: async (milliseconds) => { sleeps.push(milliseconds); },
      now: () => new Date(1_700_000_000_000 + (ticks += 1) * 1000),
    });
    assert.equal(retried.status, 'completed');
    assert.deepEqual(retried.output, { petId: 9 });
    assert.deepEqual(sleeps, [3000, 6000, 12000, 24000]);
    assert.equal(captured.filter((call) => call.path === '/v2/pet/9').length, 5);
    assert.equal(JSON.stringify(retried).includes('tkn'), false);
  });
});

test('adapted official function examples execute when hosts inject their tools', async () => {
  const grpc = await runFixture('call-grpc', { user: { preferredDisplayName: 'Ada' } }, {
    grpc: (args, ctx) => ({ args, input: ctx.input }),
  });
  assert.equal(grpc.status, 'completed');
  const grpcArgs = (grpc.output as Record<string, unknown>).args as Record<string, unknown>;
  assert.deepEqual(grpcArgs.arguments, { name: 'Ada' });

  const asyncapi = await runFixture('call-asyncapi-publish', { pet: { id: 9 }, token: 't' }, {
    asyncapi: (args) => ({ ok: args }),
  });
  assert.equal(asyncapi.status, 'completed');
  const published = (asyncapi.output as Record<string, unknown>).ok as Record<string, unknown>;
  assert.deepEqual(published.message, { payload: { petId: 9 } });
  assert.deepEqual(published.authentication, { bearer: { token: 't' } });

  const catalogUrl = 'https://raw.githubusercontent.com/open-workflow-specification/catalog/main/functions/log/1.0.0/function.yaml';
  const catalog = await runFixture('call-custom-function-cataloged', {}, {
    [catalogUrl]: (args) => ({ logged: args }),
  });
  assert.equal(catalog.status, 'completed');
  assert.deepEqual((catalog.output as { logged: Record<string, unknown> }).logged.message, 'Hello, world!');

  const missing = await runFixture('call-openapi', {}, {});
  assert.equal(missing.status, 'failed');
  assert.equal(missing.fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);
});
