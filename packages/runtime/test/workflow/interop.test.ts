import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  compileArazzo, runArazzo, compileDefinition, runProgram, createWorkflowAudit,
  createOpenWorkflowTransport, bindArazzoWorkflow, runOpenWorkflow,
  OPENWORKFLOW_VERSION, OPENWORKFLOW_SCHEMA, INTEROP_DEFAULTS,
  WORKFLOW_ERRORS, WorkflowError,
} from '../../dist/workflow/index.js';
import type {
  ArazzoTransport, ArazzoTransportRequest, ArazzoTransportResponse, CompiledDefinition, FunctionRegistry,
} from '../../dist/workflow/index.js';

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof WorkflowError && error.code === code;

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
  run: (base: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => handler(req, res, body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function petServer(req: IncomingMessage, res: ServerResponse, body: string): void {
  const url = req.url ?? '/';
  if (req.method === 'POST' && url === '/pets') {
    const payload = JSON.parse(body) as { name: string };
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'p-1', name: payload.name }));
    return;
  }
  if (req.method === 'GET' && url === '/pets/p-1') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'p-1', name: 'Rex' }));
    return;
  }
  if (req.method === 'POST' && url === '/echo') {
    const payload = JSON.parse(body) as { name: string };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ echo: payload.name }));
    return;
  }
  res.writeHead(500, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'boom' }));
}

function fetchTransport(base: string): ArazzoTransport {
  return async (request: ArazzoTransportRequest): Promise<ArazzoTransportResponse> => {
    const payload = request.body === null ? undefined : JSON.stringify(request.body.payload);
    const headers: Record<string, string> = {};
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const url = request.target.ref === 'createPet' ? `${base}/pets`
      : request.target.ref === 'echoOp' ? `${base}/echo`
        : `${base}/boom`;
    const response = await fetch(url, {
      method: payload === undefined ? 'GET' : 'POST',
      headers,
      ...(payload === undefined ? {} : { body: payload }),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: { 'content-type': response.headers.get('content-type') ?? '' },
      body: text === '' ? null : JSON.parse(text) as unknown,
    };
  };
}

function requestOf(
  ref: string,
  overrides: Partial<ArazzoTransportRequest> = {},
): ArazzoTransportRequest {
  return {
    runId: 'r-1',
    workflowId: 'w-1',
    stepId: 's-1',
    target: { kind: 'operation', by: 'operationId', ref },
    parameters: [],
    body: null,
    ...overrides,
  };
}

test('arazzo steps dispatch to Open Workflow programs over a real HTTP boundary', async () => {
  await withServer(petServer, async (base) => {
    const harness = createWorkflowAudit();
    const seen: Array<Record<string, unknown>> = [];
    const program = compileDefinition({
      document: { dsl: '1.1.0', namespace: 'acme', name: 'enrich', version: '1.0.0' },
      do: [{
        call: 'formatPet',
        with: {
          id: '$.input.parameters.id',
          name: '$.input.body.name',
          op: '$.input.operationId',
          wf: '$.input.workflowId',
          step: '$.input.stepId',
          kind: '$.input.target.kind',
        },
      }],
    });
    const functions: FunctionRegistry = {
      formatPet: (args) => {
        seen.push(args);
        return { id: args.id, label: `pet:${String(args.name)}`, op: args.op };
      },
    };
    const openTransport = createOpenWorkflowTransport({ enrichPet: program }, { functions, audit: harness });
    const http = fetchTransport(base);
    const transport: ArazzoTransport = async (request) => (
      request.target.ref === 'createPet' ? http(request) : openTransport(request)
    );
    const doc = {
      arazzo: '1.0.1',
      info: { title: 'Order Flow', version: '1.0.0' },
      sourceDescriptions: [{ name: 'pets', url: 'https://example.test/openapi.json', type: 'openapi' }],
      workflows: [{
        workflowId: 'order',
        steps: [
          {
            stepId: 'create',
            operationId: 'createPet',
            requestBody: { contentType: 'application/json', payload: { name: '$inputs.name' } },
            outputs: { id: '$response.body#/id' },
          },
          {
            stepId: 'enrich',
            operationId: 'enrichPet',
            parameters: [{ name: 'id', in: 'path', value: '$steps.create.outputs.id' }],
            requestBody: { contentType: 'application/json', payload: { name: '$inputs.name' } },
            outputs: { label: '$response.body#/label', op: '$response.body#/op' },
          },
        ],
        outputs: {
          id: '$steps.create.outputs.id',
          label: '$steps.enrich.outputs.label',
          op: '$steps.enrich.outputs.op',
        },
      }],
    };
    const result = await runArazzo(compileArazzo(doc), 'order', { name: 'Rex' }, {
      transport, audit: harness, runId: 'order-1',
    });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.output, { id: 'p-1', label: 'pet:Rex', op: 'enrichPet' });
    assert.deepEqual(seen, [{
      id: 'p-1', name: 'Rex', op: 'enrichPet', wf: 'order', step: 'enrich', kind: 'operation',
    }]);
    assert.equal(harness.verify().ok, true);
    const trace = harness.trace('order-1');
    assert.equal(trace.status, 'completed');
    assert.deepEqual(trace.spans.map((span) => span.stepId), ['create', 'enrich']);
    const child = harness.trace('order-1.enrich');
    assert.equal(child.status, 'completed');
    const formatSpan = child.spans.find((span) => span.stepId === 'formatPet');
    assert.equal(formatSpan?.status, 'completed');
    assert.equal(formatSpan?.statusCode, null);
    assert.ok(child.spans.every((span) => span.status === 'completed'));
    assert.ok(harness.all().some((entry) => entry.type === 'workflow.run.completed'));
  });
});

test('unknown operations return 404 by default and strict transports surface the named error', async () => {
  const harness = createWorkflowAudit();
  const lenient = createOpenWorkflowTransport({}, { audit: harness });
  const tolerant = {
    arazzo: '1.0.1',
    info: { title: 'Tolerant', version: '1.0.0' },
    sourceDescriptions: [{ name: 's', url: 'https://example.test/spec', type: 'openapi' }],
    workflows: [{
      workflowId: 'lenient',
      steps: [{
        stepId: 'lookup',
        operationId: 'missingOp',
        successCriteria: [{ condition: '$statusCode == 404' }],
        outputs: { err: '$response.body#/error', op: '$response.body#/operationId' },
      }],
      outputs: { err: '$steps.lookup.outputs.err', op: '$steps.lookup.outputs.op' },
    }],
  };
  const lenientResult = await runArazzo(compileArazzo(tolerant), 'lenient', {}, {
    transport: lenient, audit: harness, runId: 'lenient-1',
  });
  assert.equal(lenientResult.status, 'completed');
  assert.deepEqual(lenientResult.output, { err: 'unknown_operation', op: 'missingOp' });
  assert.equal(harness.verify().ok, true);

  const strictDoc = structuredClone(tolerant);
  (strictDoc.workflows[0]!.steps[0] as Record<string, unknown>).successCriteria = [];
  const strict = createOpenWorkflowTransport({}, { strict: true });
  const strictResult = await runArazzo(compileArazzo(strictDoc), 'lenient', {}, {
    transport: strict, runId: 'strict-1',
  });
  assert.equal(strictResult.status, 'failed');
  assert.equal(strictResult.fault!.code, WORKFLOW_ERRORS.INTEROP_INVALID);
  assert.equal(strictResult.fault!.statusCode, null);

  const missing = await runArazzo(compileArazzo(strictDoc), 'lenient', {}, {
    transport: lenient, runId: 'missing-1',
  });
  assert.equal(missing.status, 'failed');
  assert.equal(missing.fault!.code, WORKFLOW_ERRORS.ARAZZO_FAILED);
  assert.equal(missing.fault!.statusCode, 404);
});

test('open workflow faults map to HTTP statuses and waits map to 202', async () => {
  const harness = createWorkflowAudit();
  const failing = compileDefinition({
    document: { dsl: '1.1.0', namespace: 'acme', name: 'failing', version: '1.0.0' },
    do: [{ raise: { type: 'UpstreamDown', status: 503, title: 'upstream unavailable' } }],
  });
  const badStatus = compileDefinition({
    document: { dsl: '1.1.0', namespace: 'acme', name: 'bad-status', version: '1.0.0' },
    do: [{ raise: { type: 'BadStatus', status: 42 } }],
  });
  const pending = compileDefinition({
    document: { dsl: '1.1.0', namespace: 'acme', name: 'pending', version: '1.0.0' },
    do: [{ wait: { for: 'approval' } }],
  });
  const empty = compileDefinition({
    document: { dsl: '1.1.0', namespace: 'acme', name: 'empty', version: '1.0.0' },
    do: [{ call: 'nothing', with: {} }],
  });
  const transport = createOpenWorkflowTransport({
    failing, badStatus, pending, empty,
  }, { audit: harness, functions: { nothing: () => undefined } });

  const probe = {
    arazzo: '1.0.1',
    info: { title: 'Probe', version: '1.0.0' },
    sourceDescriptions: [{ name: 's', url: 'https://example.test/spec', type: 'openapi' }],
    workflows: [{
      workflowId: 'probe',
      steps: [{
        stepId: 'call',
        operationId: 'failing',
        successCriteria: [{ condition: '$statusCode == 503' }],
        outputs: {
          kind: '$response.body#/status',
          type: '$response.body#/fault/type',
          title: '$response.body#/fault/title',
          retryable: '$response.body#/fault/retryable',
        },
      }],
      outputs: {
        kind: '$steps.call.outputs.kind',
        type: '$steps.call.outputs.type',
        title: '$steps.call.outputs.title',
        retryable: '$steps.call.outputs.retryable',
      },
    }],
  };
  const probeResult = await runArazzo(compileArazzo(probe), 'probe', {}, {
    transport, audit: harness, runId: 'probe-1',
  });
  assert.equal(probeResult.status, 'completed');
  assert.deepEqual(probeResult.output, {
    kind: 'failed', type: 'UpstreamDown', title: 'upstream unavailable', retryable: false,
  });

  const failingDoc = structuredClone(probe);
  (failingDoc.workflows[0]!.steps[0] as Record<string, unknown>).successCriteria = [];
  const failingDefault = await runArazzo(compileArazzo(failingDoc), 'probe', {}, {
    transport, runId: 'probe-default',
  });
  assert.equal(failingDefault.status, 'failed');
  assert.equal(failingDefault.fault!.statusCode, 503);

  const badStatusDoc = {
    arazzo: '1.0.1',
    info: { title: 'BadStatus', version: '1.0.0' },
    sourceDescriptions: [{ name: 's', url: 'https://example.test/spec', type: 'openapi' }],
    workflows: [{
      workflowId: 'bad',
      steps: [{ stepId: 'call', operationId: 'badStatus' }],
    }],
  };
  const badResult = await runArazzo(compileArazzo(badStatusDoc), 'bad', {}, {
    transport, runId: 'bad-1',
  });
  assert.equal(badResult.status, 'failed');
  assert.equal(badResult.fault!.statusCode, 500);

  const waitingDoc = {
    arazzo: '1.0.1',
    info: { title: 'Waiting', version: '1.0.0' },
    sourceDescriptions: [{ name: 's', url: 'https://example.test/spec', type: 'openapi' }],
    workflows: [{
      workflowId: 'waiting',
      steps: [{
        stepId: 'call',
        operationId: 'pending',
        outputs: { status: '$response.body#/status', key: '$response.body#/waiting/key' },
      }],
      outputs: { status: '$steps.call.outputs.status', key: '$steps.call.outputs.key' },
    }],
  };
  const waitingResult = await runArazzo(compileArazzo(waitingDoc), 'waiting', {}, {
    transport, audit: harness, runId: 'waiting-1',
  });
  assert.equal(waitingResult.status, 'completed');
  assert.deepEqual(waitingResult.output, { status: 'waiting', key: 'approval' });
  assert.equal(harness.trace('waiting-1.call').status, 'running');
  assert.ok(harness.all().some((entry) => entry.type === 'workflow.run.waiting'));

  const emptyResponse = await transport(requestOf('empty'));
  assert.equal(emptyResponse.status, 200);
  assert.equal(emptyResponse.body, null);
  assert.equal(harness.verify().ok, true);

  const longResponse = await transport(requestOf('empty', { stepId: 's'.repeat(200) }));
  assert.equal(longResponse.status, 200);
});

test('Open Workflow programs await bound Arazzo workflows over real HTTP', async () => {
  await withServer(petServer, async (base) => {
    const harness = createWorkflowAudit();
    const doc = {
      arazzo: '1.0.1',
      info: { title: 'Pet Flow', version: '1.0.0' },
      sourceDescriptions: [{ name: 's', url: 'https://example.test/spec', type: 'openapi' }],
      workflows: [{
        workflowId: 'flow',
        steps: [{
          stepId: 'echo',
          operationId: 'echoOp',
          requestBody: { contentType: 'application/json', payload: { name: '$inputs.name' } },
          outputs: { echo: '$response.body#/echo' },
        }],
        outputs: { echo: '$steps.echo.outputs.echo' },
      }],
    };
    const binding = bindArazzoWorkflow(compileArazzo(doc), {
      transport: fetchTransport(base), audit: harness, runId: 'arazzo-sub',
    });
    assert.equal(binding.key, 'run:arazzo/pet-flow@1.0.0');
    assert.equal(binding.workflowId, 'flow');
    const program = compileDefinition({
      document: { dsl: '1.1.0', namespace: 'acme', name: 'host-flow', version: '1.0.0' },
      do: [
        {
          name: 'delegate',
          run: { workflow: { namespace: 'arazzo', name: 'pet-flow', version: '1.0.0' } },
          with: { name: '$.input.name' },
          output: 'result',
          timeout: { after: 'PT5S' },
        },
        { set: { seen: '$.vars.result.echo' } },
      ],
    });
    const functions: FunctionRegistry = { [binding.key]: binding.handler };
    const result = await runOpenWorkflow(program, { name: 'Rex' }, {
      functions, audit: harness, runId: 'flow-1',
    });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.state.vars.result, { echo: 'Rex' });
    assert.equal(result.state.vars.seen, 'Rex');
    assert.deepEqual(result.state.output, { echo: 'Rex' });
    assert.equal(typeof result.auditDigest, 'string');
    assert.equal(harness.verify().ok, true);
    const flowTrace = harness.trace('flow-1');
    assert.equal(flowTrace.status, 'completed');
    const delegateSpan = flowTrace.spans.find((span) => span.stepId === 'delegate');
    assert.equal(delegateSpan?.status, 'completed');
    const subTrace = harness.trace('arazzo-sub');
    assert.equal(subTrace.status, 'completed');
    assert.deepEqual(subTrace.spans.map((span) => span.stepId), ['echo']);

    const badDoc = {
      arazzo: '1.0.1',
      info: { title: 'Bad Flow', version: '2.0.0' },
      sourceDescriptions: [{ name: 's', url: 'https://example.test/spec', type: 'openapi' }],
      workflows: [{
        workflowId: 'bad',
        steps: [{ stepId: 'boom', operationId: 'boomOp' }],
      }],
    };
    const badBinding = bindArazzoWorkflow(compileArazzo(badDoc), {
      transport: fetchTransport(base), namespace: 'team', name: 'bad', version: '2.0.0',
      runId: 'arazzo-bad', audit: harness,
    });
    assert.equal(badBinding.key, 'run:team/bad@2.0.0');
    const badProgram = compileDefinition({
      document: { dsl: '1.1.0', namespace: 'acme', name: 'host-bad', version: '1.0.0' },
      do: [{
        name: 'delegate',
        run: { workflow: { namespace: 'team', name: 'bad', version: '2.0.0' } },
        with: {},
        output: 'result',
      }],
    });
    const failed = await runOpenWorkflow(badProgram, null, {
      functions: { [badBinding.key]: badBinding.handler }, audit: harness, runId: 'flow-bad',
    });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.fault!.type, WORKFLOW_ERRORS.CHILD_FAILED);
    assert.equal(failed.fault!.status, 502);
    assert.equal(harness.trace('flow-bad').status, 'failed');
    assert.equal(harness.trace('arazzo-bad').status, 'failed');

    const sync = runProgram(program, { name: 'Rex' }, {
      [binding.key]: (async () => ({ status: 'completed', output: { echo: 'Rex' } })) as never,
    });
    assert.equal(sync.status, 'failed');
    assert.equal(sync.fault!.type, WORKFLOW_ERRORS.ASYNC_UNSUPPORTED);

    const fallbackOk: ArazzoTransport = async () => ({ status: 200, body: { ok: true } });
    const fallback = bindArazzoWorkflow(compileArazzo({
      arazzo: '1.0.1',
      info: { title: '---', version: '!' },
      sourceDescriptions: [{ name: 's', url: 'https://example.test/spec', type: 'openapi' }],
      workflows: [{ workflowId: 'only', steps: [{ stepId: 'echo', operationId: 'echoOp' }] }],
    }), { transport: fallbackOk });
    assert.equal(fallback.key, 'run:arazzo/arazzo@1.0.1');
    const direct = await fallback.handler(null as never, {});
    assert.deepEqual(direct, { status: 'completed', output: {} });
  });
});

test('interop options, inputs and call budgets are validated with named errors', async () => {
  assert.equal(OPENWORKFLOW_VERSION, '1.1.0');
  assert.equal(OPENWORKFLOW_SCHEMA, 'operon.workflow.openworkflow/v1');
  assert.deepEqual({ ...INTEROP_DEFAULTS }, { maxSteps: 10000, maxCalls: 1000 });

  const invalid = isCode(WORKFLOW_ERRORS.INTEROP_INVALID);
  assert.throws(() => createOpenWorkflowTransport(null as never), invalid);
  assert.throws(() => createOpenWorkflowTransport({ bad: {} } as never), invalid);
  const program = compileDefinition({
    document: { dsl: '1.1.0', namespace: 'acme', name: 'identity', version: '1.0.0' },
    do: [{ call: 'passthrough', with: { value: '$.input.body' } }],
  });
  const functions: FunctionRegistry = { passthrough: (args) => args.value };
  for (const badOptions of [
    null, { extra: 1 }, { audit: {} }, { functions: 'fn' }, { maxSteps: 0 }, { maxSteps: 100001 },
    { maxCalls: 1.5 }, { strict: 'yes' },
  ]) {
    assert.throws(() => createOpenWorkflowTransport({}, badOptions as never), invalid);
  }
  const transport = createOpenWorkflowTransport({ identity: program }, { functions });
  await assert.rejects(async () => transport(null as never), invalid);
  await assert.rejects(async () => transport({ runId: 'r', stepId: 's', target: {} } as never), invalid);
  const echoed = await transport(requestOf('identity', { body: { contentType: 'application/json', payload: { hi: 1 } } }));
  assert.deepEqual(echoed.body, { hi: 1 });
  assert.equal(echoed.status, 200);

  const budgeted = createOpenWorkflowTransport({ identity: program }, { functions, maxCalls: 1 });
  assert.equal((await budgeted(requestOf('identity', { body: null }))).status, 200);
  await assert.rejects(async () => budgeted(requestOf('identity')), isCode(WORKFLOW_ERRORS.INTEROP_LIMIT));

  const single = compileArazzo({
    arazzo: '1.0.1',
    info: { title: 'Single', version: '1.0.0' },
    sourceDescriptions: [{ name: 's', url: 'https://example.test/spec', type: 'openapi' }],
    workflows: [{ workflowId: 'one', steps: [{ stepId: 's', operationId: 'op' }] }],
  });
  const multi = compileArazzo({
    arazzo: '1.0.1',
    info: { title: 'Multi', version: '1.0.0' },
    sourceDescriptions: [{ name: 's', url: 'https://example.test/spec', type: 'openapi' }],
    workflows: [
      { workflowId: 'one', steps: [{ stepId: 's', operationId: 'op' }] },
      { workflowId: 'two', steps: [{ stepId: 's', operationId: 'op' }] },
    ],
  });
  const transportFn: ArazzoTransport = async () => ({ status: 200, body: null });
  assert.throws(() => bindArazzoWorkflow(null as never, { transport: transportFn }), invalid);
  assert.throws(() => bindArazzoWorkflow({ schema: 'x', workflows: {}, info: {}, digest: 'd' } as never, { transport: transportFn }), invalid);
  for (const badOptions of [
    null, {}, { transport: 'no' }, { transport: transportFn, extra: 1 },
    { transport: transportFn, workflowId: '' }, { transport: transportFn, workflowId: 'missing' },
    { transport: transportFn, workflowId: 'one', namespace: 'bad space' },
    { transport: transportFn, workflowId: 'one', name: 'bad/name' },
    { transport: transportFn, workflowId: 'one', version: '' },
    { transport: transportFn, workflowId: 'one', audit: {} },
    { transport: transportFn, workflowId: 'one', maxSteps: 0 },
    { transport: transportFn, workflowId: 'one', maxCalls: 0 },
    { transport: transportFn, workflowId: 'one', runId: 'bad run' },
  ]) {
    assert.throws(() => bindArazzoWorkflow(single, badOptions as never), invalid);
  }
  assert.throws(() => bindArazzoWorkflow(multi, { transport: transportFn }), invalid);
  const okBinding = bindArazzoWorkflow(single, { transport: transportFn });
  assert.equal(okBinding.key, 'run:arazzo/single@1.0.0');
  assert.deepEqual(await okBinding.handler({}, {}), { status: 'completed', output: {} });
  const longTitle = bindArazzoWorkflow({
    ...single,
    info: { ...single.info, title: 'a'.repeat(70) },
  } as never, { transport: transportFn });
  assert.equal(longTitle.key, `run:arazzo/${'a'.repeat(64)}@1.0.0`);
  const weirdInfo = bindArazzoWorkflow({
    ...single,
    info: { title: 7, version: 'v1' },
  } as never, { transport: transportFn });
  assert.equal(weirdInfo.key, 'run:arazzo/arazzo@v1');
  const trimmedInfo = bindArazzoWorkflow({
    ...single,
    info: { ...single.info, title: '--Hello--World--' },
  } as never, { transport: transportFn });
  assert.equal(trimmedInfo.key, 'run:arazzo/hello--world@1.0.0');
  const budgetBinding = bindArazzoWorkflow(single, { transport: transportFn, maxCalls: 1 });
  await budgetBinding.handler({}, {});
  await assert.rejects(
    async () => budgetBinding.handler({}, {}),
    isCode(WORKFLOW_ERRORS.INTEROP_LIMIT),
  );

  assert.equal((await runOpenWorkflow(program, { body: null }, { functions })).status, 'completed');
  for (const badCompiled of [null, { program: { code: [] } }, { program: { code: 'x' }, document: {} }, single]) {
    await assert.rejects(runOpenWorkflow(badCompiled as never, null), invalid);
  }
  for (const badOptions of [
    null, { extra: 1 }, { functions: [] }, { maxSteps: 0 }, { audit: {} }, { runId: 'bad run' },
  ]) {
    await assert.rejects(runOpenWorkflow(program, null, badOptions as never), invalid);
  }

  const noName = {
    document: { name: '' },
    program: { code: [], labels: {} },
    digest: 'd',
    requirements: [],
    contracts: [],
    bytes: 0,
  } as unknown as CompiledDefinition;
  const noNameAudit = createWorkflowAudit();
  const emptyRun = await runOpenWorkflow(noName, {}, { audit: noNameAudit, runId: 'empty-1' });
  assert.equal(emptyRun.status, 'completed');
  assert.equal(emptyRun.steps, 1);
  assert.equal(noNameAudit.all()[0]!.data.workflow, 'workflow');
  assert.equal(noNameAudit.trace('empty-1').spans[0]!.stepId, 'end#0');

  const limitedAudit = createWorkflowAudit();
  const limited = await runOpenWorkflow(program, { body: 1 }, {
    functions, maxSteps: 1, audit: limitedAudit, runId: 'limited-1',
  });
  assert.equal(limited.status, 'failed');
  assert.equal(limited.fault!.type, WORKFLOW_ERRORS.STEP_LIMIT);
  assert.equal(limited.steps, 1);
  assert.equal(limitedAudit.trace('limited-1').status, 'failed');
  assert.ok(limitedAudit.all().some((entry) => (
    entry.type === 'workflow.run.failed' && entry.data.faultType === WORKFLOW_ERRORS.STEP_LIMIT
  )));

  const noAudit = await runOpenWorkflow(noName, {});
  assert.equal(noAudit.auditDigest, null);
});
