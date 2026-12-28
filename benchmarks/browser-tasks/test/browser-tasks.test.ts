import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BROWSER_SCREENSHOT_SCHEMA, BROWSER_SNAPSHOT_SCHEMA, type BrowserObservation, type BrowserScreenshot,
} from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS } = __skills;
import {
  BROWSER_TASKS,
  BROWSER_TASK_CANVAS_CODE,
  BROWSER_TASK_HOME_PATH,
  BROWSER_TASK_MAX_STEPS,
  BROWSER_TASK_SCHEMA,
  BROWSER_TASK_SITE_PASSWORD,
  judgeBrowserTask,
  renderTaskSite,
  startTaskSite,
  type BrowserTask,
  type TaskSiteInput,
} from '../dist/browser-tasks.js';
import {
  createBrowserRuntime,
  createCdpBrowserProvider,
  findBrowserExecutable,
  launchBrowserProcess,
} from '@agentix-e/operon-browser/page-control';
import {
  BROWSER_TASK_ARM_SCHEMA,
  BROWSER_TASK_MAX_RETAINED_IMAGES,
  BROWSER_TASK_OMITTED_IMAGE_TEXT,
  BROWSER_TASK_SCREENSHOT_PROMPT,
  BROWSER_TASK_SCREENSHOT_PROMPT_ADDENDUM,
  BROWSER_TASK_SCREENSHOT_TOOLS,
  BROWSER_TASK_SYSTEM_PROMPT,
  BROWSER_TASK_TOOLS,
  BROWSER_TASK_TOOL_ACT,
  BROWSER_TASK_TOOL_OBSERVE,
  browserObservationPayload,
  browserTaskPrompt,
  browserTaskTools,
  runBrowserTasksArm,
  type BrowserTaskExecutor,
  type BrowserTaskExecutorSnapshot,
  type BrowserTaskToolOutput,
} from '../dist/browser-tasks-arm.js';

function observation(overrides: Partial<BrowserObservation> = {}): BrowserObservation {
  return {
    schema: BROWSER_SNAPSHOT_SCHEMA,
    url: 'http://task-site.local/',
    title: 'Home',
    nodes: [],
    text: 'Home page',
    truncated: false,
    ...overrides,
  } as BrowserObservation;
}

function site(input: Partial<TaskSiteInput> & { url: string }): { status: number; html: string; headers: Readonly<Record<string, string>> } {
  return renderTaskSite({ method: 'GET', cookie: '', body: '', ...input });
}

test('the closed task set is frozen, uniquely identified and bounded', () => {
  assert.equal(BROWSER_TASK_SCHEMA, 'operon.benchmark.browser-tasks/v5');
  assert.equal(BROWSER_TASK_MAX_STEPS > 0, true);
  assert.equal(BROWSER_TASK_HOME_PATH, '/');
  assert.equal(Object.isFrozen(BROWSER_TASKS), true);
  assert.equal(BROWSER_TASKS.length, 10);
  assert.equal(new Set(BROWSER_TASKS.map((task) => task.id)).size, BROWSER_TASKS.length);
  for (const task of BROWSER_TASKS) {
    assert.equal(Object.isFrozen(task), true);
    assert.equal(Object.isFrozen(task.check), true);
    assert.equal(task.instruction.length > 0, true);
    assert.equal(Number.isInteger(task.maxSteps) && task.maxSteps >= 1, true);
  }
  assert.equal(BROWSER_TASK_SYSTEM_PROMPT.includes('browser_observe'), true);
  assert.equal(BROWSER_TASK_TOOLS.length, 2);
  const tabs = BROWSER_TASKS.find((task) => task.id === 'tabs-reports');
  assert.notEqual(tabs, undefined);
  assert.deepEqual(tabs?.check.includes, ['Reports index', 'Alpha report', 'Beta report']);
  assert.deepEqual(tabs?.check.excludes, ['Beta confidence 22', 'Gamma confidence 33']);
  const canvasTask = BROWSER_TASKS.find((task) => task.id === 'canvas-code');
  assert.notEqual(canvasTask, undefined);
  assert.equal(BROWSER_TASK_CANVAS_CODE, '5173');
  assert.deepEqual(canvasTask?.check, { urlIncludes: '/canvas-accepted', includes: ['Canvas code accepted'] });
  assert.equal(canvasTask?.maxSteps, 10);
});

test('the closed tool schema exposes the tab action with open, switch and close', () => {
  assert.equal(BROWSER_TASK_ARM_SCHEMA, 'operon.benchmark.browser-tasks-arm/v3');
  const act = BROWSER_TASK_TOOLS[1] as {
    function: { parameters: { properties: Record<string, { enum?: readonly string[]; type?: string }> } };
  };
  const properties = act.function.parameters.properties;
  assert.deepEqual(properties.kind?.enum, ['navigate', 'click', 'type', 'press', 'scroll', 'back', 'tab']);
  assert.deepEqual(properties.op?.enum, ['open', 'switch', 'close']);
  assert.equal(properties.index?.type, 'integer');
  assert.equal(properties.url?.type, 'string');
  assert.equal(BROWSER_TASK_SYSTEM_PROMPT.includes('zero-based'), true);
  assert.equal(BROWSER_TASK_SYSTEM_PROMPT.includes('new tab'), true);

  // Vision fallback surface: a third closed kind only when screenshot is on.
  assert.equal(BROWSER_TASK_MAX_RETAINED_IMAGES, 1);
  assert.deepEqual(browserTaskTools(), BROWSER_TASK_TOOLS);
  assert.deepEqual(browserTaskTools({ screenshot: false }), BROWSER_TASK_TOOLS);
  assert.notEqual(BROWSER_TASK_SCREENSHOT_TOOLS, BROWSER_TASK_TOOLS);
  const shotAct = BROWSER_TASK_SCREENSHOT_TOOLS[1] as {
    function: { parameters: { properties: Record<string, { enum?: readonly string[] }> } };
  };
  assert.deepEqual(shotAct.function.parameters.properties.kind?.enum,
    ['navigate', 'click', 'type', 'press', 'scroll', 'back', 'tab', 'screenshot']);
  assert.equal(BROWSER_TASK_SCREENSHOT_PROMPT,
    `${BROWSER_TASK_SYSTEM_PROMPT} ${BROWSER_TASK_SCREENSHOT_PROMPT_ADDENDUM}`);
  assert.equal(browserTaskPrompt(), BROWSER_TASK_SYSTEM_PROMPT);
  assert.equal(browserTaskPrompt({}), BROWSER_TASK_SYSTEM_PROMPT);
  assert.deepEqual(browserTaskTools({}), BROWSER_TASK_TOOLS);
  assert.equal(browserTaskPrompt({ screenshot: false }), BROWSER_TASK_SYSTEM_PROMPT);
  assert.equal(browserTaskPrompt({ screenshot: true }), BROWSER_TASK_SCREENSHOT_PROMPT);
  assert.equal(BROWSER_TASK_SCREENSHOT_PROMPT.includes('screenshot'), true);
  assert.equal(BROWSER_TASK_SYSTEM_PROMPT.includes('screenshot'), false);
  assert.throws(() => browserTaskTools({ screenshot: 'yes' } as never), /screenshot must be a boolean/);
  assert.throws(() => browserTaskPrompt(null as never), /options must be an object/);
  assert.throws(() => browserTaskTools([] as never), /options must be an object/);
});

test('judgeBrowserTask evaluates URL, text, exclusions and typed secrets', () => {
  const task: BrowserTask = {
    id: 'judged',
    instruction: 'x',
    maxSteps: 3,
    check: { urlIncludes: '/shop', includes: ['Catalog'], excludes: ['Forbidden'], secretsTyped: 1 },
  };
  const ok = judgeBrowserTask(task, {
    observation: observation({ url: 'http://site/shop', text: 'Catalog page' }),
    secretsTyped: 1,
  });
  assert.deepEqual(ok, { passed: true, failures: [] });

  const failed = judgeBrowserTask(task, {
    observation: observation({ url: 'http://site/home', text: 'Forbidden Catalog' }),
    secretsTyped: 0,
  });
  assert.equal(failed.passed, false);
  assert.deepEqual(failed.failures, [
    'url http://site/home does not include /shop',
    'page text must not include Forbidden',
    'expected at least 1 typed secret, saw 0',
  ]);

  const missingText = judgeBrowserTask(
    { id: 't', instruction: 'x', maxSteps: 1, check: { includes: ['Missing'] } },
    { observation: observation({ text: 'nothing here' }), secretsTyped: 0 },
  );
  assert.deepEqual(missingText.failures, ['page text does not include Missing']);

  const empty = judgeBrowserTask(
    { id: 't', instruction: 'x', maxSteps: 1, check: {} },
    { observation: null, secretsTyped: 0 },
  );
  assert.equal(empty.passed, false);
  assert.deepEqual(empty.failures, ['no observation was recorded']);

  const noChecks = judgeBrowserTask(
    { id: 't', instruction: 'x', maxSteps: 1, check: {} },
    { observation: observation(), secretsTyped: 0 },
  );
  assert.equal(noChecks.passed, true);
});

test('the task site renders every page deterministically from cookies and form input', () => {
  const home = site({ url: '/' });
  assert.equal(home.status, 200);
  assert.match(home.html, /<title>Home<\/title>/);
  assert.match(home.html, /href="\/shop"/);
  assert.match(home.html, /href="\/terms"/);
  assert.match(home.html, /2400px/);

  const shop = site({ url: '/shop' });
  assert.match(shop.html, /<title>Shop<\/title>/);
  assert.match(shop.html, /Catalog/);
  assert.match(shop.html, /Desk Lamp/);
  assert.match(shop.html, /Travel Mug/);
  assert.match(shop.html, /Notebook/);
  assert.match(shop.html, /Cart items: 0/);
  assert.match(shop.html, /action="\/search"/);

  const search = site({ url: '/search?q=lamp' });
  assert.match(search.html, /<title>Search results<\/title>/);
  assert.match(search.html, /Query: lamp/);
  assert.match(search.html, /<li>Desk Lamp<\/li>/);
  const none = site({ url: '/search?q=zzz' });
  assert.match(none.html, /No results\./);
  const blank = site({ url: '/search' });
  assert.match(blank.html, /Query: /);

  const emptyCart = site({ url: '/cart' });
  assert.match(emptyCart.html, /Cart \(0\)/);
  assert.match(emptyCart.html, /Your cart is empty/);
  assert.equal(site({ url: '/cart' }).headers['set-cookie'], undefined);

  const added = site({ url: '/cart?add=Desk%20Lamp' });
  assert.match(added.html, /Cart \(1\)/);
  assert.match(added.html, /<li>Desk Lamp<\/li>/);
  const cookie = added.headers['set-cookie'] ?? '';
  assert.match(cookie, /^cart=/);

  const catalogCount = site({ url: '/shop', cookie });
  assert.match(catalogCount.html, /Cart items: 1/);
  const two = site({ url: '/cart?add=Travel%20Mug', cookie });
  assert.match(two.html, /Cart \(2\)/);
  assert.match(two.html, /<li>Travel Mug<\/li>/);

  const unknownAdd = site({ url: '/cart?add=Unknown', cookie });
  assert.equal(unknownAdd.headers['set-cookie'], undefined);
  assert.match(unknownAdd.html, /Cart \(1\)/);

  const checkoutEmpty = site({ url: '/checkout' });
  assert.match(checkoutEmpty.html, /Cart is empty/);
  const checkout = site({ url: '/checkout', cookie: two.headers['set-cookie'] ?? '' });
  assert.match(checkout.html, /Order confirmed: 2 items/);

  const accountOut = site({ url: '/account' });
  assert.match(accountOut.html, /<h1>Sign in<\/h1>/);
  assert.match(accountOut.html, /action="\/login"/);
  const accountIn = site({ url: '/account', cookie: 'user=ada' });
  assert.match(accountIn.html, /Signed in as ada/);

  const docs = site({ url: '/docs' });
  assert.match(docs.html, /Documentation index/);
  const heal = site({ url: '/heal' });
  assert.match(heal.html, /Continue/);
  assert.match(heal.html, /cloneNode/);
  const healed = site({ url: '/healed' });
  assert.match(healed.html, /Healed confirmation/);
  const terms = site({ url: '/terms' });
  assert.match(terms.html, /Terms of Service/);
  assert.match(terms.html, /<h1>Terms<\/h1>/);

  const reports = site({ url: '/reports' });
  assert.match(reports.html, /<title>Reports<\/title>/);
  assert.match(reports.html, /<h1>Reports index<\/h1>/);
  assert.match(reports.html, /href="\/reports\/alpha"/);
  assert.match(reports.html, /href="\/reports\/beta"/);
  assert.match(reports.html, /href="\/reports\/gamma"/);
  const alphaReport = site({ url: '/reports/alpha' });
  assert.match(alphaReport.html, /<h1>Alpha report<\/h1>/);
  assert.match(alphaReport.html, /Alpha confidence 11/);
  const betaReport = site({ url: '/reports/beta' });
  assert.match(betaReport.html, /<h1>Beta report<\/h1>/);
  assert.match(betaReport.html, /Beta confidence 22/);
  const gammaReport = site({ url: '/reports/gamma' });
  assert.match(gammaReport.html, /<h1>Gamma report<\/h1>/);
  assert.match(gammaReport.html, /Gamma confidence 33/);
});

test('the task site rejects unknown routes, non-GET methods and bad logins', () => {
  assert.equal(site({ url: '/missing' }).status, 404);
  assert.equal(site({ url: '/reports/delta' }).status, 404);
  assert.equal(site({ url: '/', method: 'PUT' }).status, 404);
  assert.equal(site({ url: '/login', method: 'POST' }).headers['set-cookie'], undefined);
  const postUnknown = renderTaskSite({ method: 'POST', url: '/cart', cookie: '', body: '' });
  assert.equal(postUnknown.status, 404);

  const bad = renderTaskSite({ method: 'POST', url: '/login', cookie: '', body: 'user=ada&password=wrong' });
  assert.equal(bad.status, 200);
  assert.match(bad.html, /Invalid credentials/);
  assert.equal(bad.headers['set-cookie'], undefined);

  const good = renderTaskSite({
    method: 'POST',
    url: '/login',
    cookie: '',
    body: `user=ada&password=${encodeURIComponent(BROWSER_TASK_SITE_PASSWORD)}`,
  });
  assert.equal(good.status, 303);
  assert.equal(good.headers.location, '/account');
  assert.equal(good.headers['set-cookie'], 'user=ada; Path=/');
  assert.equal(good.html, '');
  const followed = site({ url: '/account', cookie: 'user=ada' });
  assert.match(followed.html, /Signed in as ada/);

  const emptyBody = renderTaskSite({ method: 'POST', url: '/login', cookie: '', body: '' });
  assert.match(emptyBody.html, /Invalid credentials/);
});

test('malformed cart cookies are treated as an empty cart', () => {
  const invalidJson = site({ url: '/cart', cookie: 'cart=%7Bbad' });
  assert.match(invalidJson.html, /Cart \(0\)/);
  const nonArray = site({ url: '/cart', cookie: `cart=${encodeURIComponent(JSON.stringify({ a: 1 }))}` });
  assert.match(nonArray.html, /Cart \(0\)/);
  const nonString = site({ url: '/cart', cookie: `cart=${encodeURIComponent(JSON.stringify([1, 2]))}` });
  assert.match(nonString.html, /Cart \(0\)/);
  const emptyValue = site({ url: '/cart', cookie: 'cart=' });
  assert.match(emptyValue.html, /Cart \(0\)/);
  const skipped = site({ url: '/cart', cookie: 'flag; =bad; cart=%5B%5D' });
  assert.match(skipped.html, /Cart \(0\)/);
});

test('startTaskSite serves the handler over a real loopback connection', async () => {
  const server = await startTaskSite();
  try {
    assert.match(server.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const home = await fetch(`${server.origin}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Operon task shop/);

    const added = await fetch(`${server.origin}/cart?add=Notebook`);
    const setCookie = added.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /^cart=/);
    assert.match(await added.text(), /Cart \(1\)/);

    const login = await fetch(`${server.origin}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `user=ada&password=${encodeURIComponent(BROWSER_TASK_SITE_PASSWORD)}`,
    });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get('location'), '/account');
    assert.equal(login.headers.get('set-cookie'), 'user=ada; Path=/');
    assert.equal(await login.text(), '');

    const missing = await fetch(`${server.origin}/nope`);
    assert.equal(missing.status, 404);

    // Markup in a query parameter is escaped on the page.
    const escaped = await fetch(`${server.origin}/search?q=%3Cb%3E%26%22`);
    const escapedHtml = await escaped.text();
    assert.match(escapedHtml, /&#60;b&#62;&#38;&#34;/);
    assert.equal(escapedHtml.includes('<b>'), false);

    // A request that carries a cookie header is parsed by the server wrapper.
    const cart = await fetch(`${server.origin}/cart`, { headers: { cookie: `cart=${encodeURIComponent('["Notebook"]')}` } });
    assert.match(await cart.text(), /Cart \(1\)/);
  } finally {
    await server.close();
  }
});

function snapshotOf(
  obs: BrowserObservation | null,
  stats: Partial<BrowserTaskExecutorSnapshot['stats']> = {},
): BrowserTaskExecutorSnapshot {
  return {
    observation: obs,
    stats: { actions: 1, observations: 1, failures: 0, secretsTyped: 0, healed: 0, ...stats },
  };
}

function scriptedExecutor(options: {
  readonly responses: ReadonlyArray<(tool: string, args: string) => string | BrowserTaskToolOutput>;
  readonly snapshot: () => BrowserTaskExecutorSnapshot;
  readonly closes?: string[];
}) {
  let index = 0;
  const seen: Array<{ tool: string; args: string }> = [];
  const executor: BrowserTaskExecutor = {
    async handle(tool: string, args: string): Promise<string | BrowserTaskToolOutput> {
      seen.push({ tool, args });
      const respond = options.responses[Math.min(index, options.responses.length - 1)] as (
        tool: string, args: string) => string | BrowserTaskToolOutput;
      index += 1;
      return respond(tool, args);
    },
    snapshot: options.snapshot,
    async close(): Promise<void> {
      if (options.closes !== undefined) options.closes.push('closed');
    },
  };
  return { executor, seen };
}

function scriptedClient(responses: ReadonlyArray<unknown>) {
  const requests: Array<{ messages: Array<Record<string, unknown>>; tools: readonly Record<string, unknown>[] }> = [];
  let index = 0;
  return {
    requests,
    async call(request: { messages: Array<Record<string, unknown>>; tools: readonly Record<string, unknown>[] }): Promise<unknown> {
      requests.push(request);
      const response = responses[Math.min(index, responses.length - 1)];
      index += 1;
      return typeof response === 'function' ? await (response as () => unknown)() : response;
    },
    stats(): Record<string, unknown> {
      return { calls: index };
    },
  };
}

function task(overrides: Partial<BrowserTask> = {}): BrowserTask {
  return {
    id: 'task-1',
    instruction: 'Complete the task.',
    maxSteps: 4,
    check: { urlIncludes: '/shop', includes: ['Catalog'] },
    ...overrides,
  };
}

const PASSING_OBSERVATION = observation({ url: 'http://task-site.local/shop', text: 'Catalog page' });

test('a task passes after observe, act and a final message, judging the observed page', async () => {
  const closes: string[] = [];
  const executors: BrowserTaskExecutor[] = [];
  const client = scriptedClient([
    { calls: [{ name: BROWSER_TASK_TOOL_OBSERVE, arguments: '{}' }], content: null },
    { calls: [{ name: BROWSER_TASK_TOOL_ACT, arguments: '{"kind":"click","ref":"e1"}' }], content: null },
    { calls: [], content: 'Done.' },
  ]);
  const report = await runBrowserTasksArm({
    client,
    tasks: [task()],
    createExecutor: async () => {
      const made = scriptedExecutor({
        responses: [
          () => browserObservationPayload(observation()),
          () => browserObservationPayload(PASSING_OBSERVATION),
        ],
        snapshot: () => snapshotOf(PASSING_OBSERVATION, { actions: 2, observations: 2, secretsTyped: 1, healed: 1 }),
        closes,
      });
      executors.push(made.executor);
      return made.executor;
    },
  });
  assert.equal(report.schema, BROWSER_TASK_ARM_SCHEMA);
  assert.equal(report.status, 'completed');
  assert.deepEqual(
    { selected: report.selected, attempted: report.attempted, passed: report.passed, failed: report.failed, notRun: report.notRun },
    { selected: 1, attempted: 1, passed: 1, failed: 0, notRun: 0 },
  );
  assert.equal(report.accuracy, 1);
  assert.equal(report.coverage, 1);
  assert.equal(report.steps, 3);
  assert.equal(report.toolCalls, 2);
  assert.equal(report.toolErrors, 0);
  assert.deepEqual(report.failures, []);
  assert.equal(report.budgetError, null);
  assert.deepEqual(report.client, { calls: 3 });
  assert.equal(report.results.length, 1);
  assert.deepEqual(report.results[0], {
    id: 'task-1', passed: true, errorType: null, failures: [], steps: 3, toolCalls: 2, toolErrors: 0,
    actions: 2, observations: 2, healed: 1, secretsTyped: 1, screenshots: 0, imagesSent: 0,
  });
  assert.equal(report.screenshots, 0);
  assert.equal(report.imagesSent, 0);
  assert.deepEqual(closes, ['closed']);
  // The system prompt, the task instruction and the tool results travel in order.
  assert.equal(client.requests.length, 3);
  const firstMessages = client.requests[0]?.messages ?? [];
  assert.equal(firstMessages[0]?.role, 'system');
  assert.equal(firstMessages[0]?.content, BROWSER_TASK_SYSTEM_PROMPT);
  assert.equal(firstMessages[1]?.content, 'Complete the task.');
  assert.deepEqual(client.requests[0]?.tools, BROWSER_TASK_TOOLS);
  const lastMessages = client.requests[2]?.messages ?? [];
  assert.equal(lastMessages.some((message) => message.role === 'assistant' && Array.isArray(message.tool_calls)), true);
  assert.equal(lastMessages.filter((message) => message.role === 'tool').length, 2);
  assert.equal(executors.length, 1);
});

test('the arm forwards a tab action call to the executor unchanged', async () => {
  const client = scriptedClient([
    { calls: [{ name: BROWSER_TASK_TOOL_ACT, arguments: { kind: 'tab', op: 'open', url: 'http://task-site.local/reports/beta' } }], content: null },
    { calls: [{ name: BROWSER_TASK_TOOL_ACT, arguments: { kind: 'tab', op: 'switch', index: 0 } }], content: null },
    { calls: [], content: 'Done.' },
  ]);
  const made = scriptedExecutor({
    responses: [() => browserObservationPayload(observation()), () => browserObservationPayload(PASSING_OBSERVATION)],
    snapshot: () => snapshotOf(PASSING_OBSERVATION, { actions: 2, observations: 2 }),
  });
  const report = await runBrowserTasksArm({
    client,
    tasks: [task()],
    createExecutor: async () => made.executor,
  });
  assert.equal(report.passed, 1);
  assert.deepEqual(made.seen, [
    { tool: BROWSER_TASK_TOOL_ACT, args: '{"kind":"tab","op":"open","url":"http://task-site.local/reports/beta"}' },
    { tool: BROWSER_TASK_TOOL_ACT, args: '{"kind":"tab","op":"switch","index":0}' },
  ]);
});

test('a failed check and a step limit both become failed results with reasons', async () => {
  const checkClient = scriptedClient([{ calls: [], content: 'I think it is done.' }]);
  const checkFailed = await runBrowserTasksArm({
    client: checkClient,
    tasks: [task()],
    createExecutor: async () => scriptedExecutor({
      responses: [() => '{}'],
      snapshot: () => snapshotOf(observation({ url: 'http://task-site.local/', text: 'Home' })),
    }).executor,
  });
  assert.equal(checkFailed.passed, 0);
  assert.equal(checkFailed.failed, 1);
  assert.equal(checkFailed.accuracy, 0);
  assert.equal(checkFailed.failures[0]?.errorType, 'task:check_failed');
  assert.equal(checkFailed.failures[0]?.failures.length, 2);

  const looping = scriptedClient([
    { calls: [{ name: BROWSER_TASK_TOOL_OBSERVE, arguments: '{}' }], content: null },
  ]);
  const stepLimited = await runBrowserTasksArm({
    client: looping,
    tasks: [task({ maxSteps: 1 })],
    createExecutor: async () => scriptedExecutor({
      responses: [() => '{"url":"http://task-site.local/shop"}'],
      snapshot: () => snapshotOf(PASSING_OBSERVATION),
    }).executor,
  });
  assert.equal(stepLimited.failed, 1);
  const failure = stepLimited.failures[0];
  assert.equal(failure?.errorType, 'agentic:step_limit');
  assert.deepEqual(failure?.failures, ['model was forced to quit after 1 steps']);
  // Upstream semantics: the tool round at the limit still runs and the next
  // response triggers the stop, so two rounds were dispatched at maxSteps 1.
  assert.equal(failure?.toolCalls, 2);
  assert.equal(failure?.steps, 2);
});

test('the arm caps per-task steps and counts tool errors returned to the model', async () => {
  let seen: Array<{ tool: string; args: string }> = [];
  const client = scriptedClient([
    {
      calls: [
        { name: BROWSER_TASK_TOOL_ACT, arguments: 'not json' },
        { name: 'unknown_tool', arguments: '{}' },
      ],
      content: '  ',
      reasoning_content: 'thinking about the page',
    },
    { calls: [], content: 'Done.' },
  ]);
  const report = await runBrowserTasksArm({
    client,
    tasks: [task({ maxSteps: 10 })],
    maxSteps: 2,
    createExecutor: async () => {
      const made = scriptedExecutor({
        responses: [
          () => JSON.stringify({ error: 'E_BROWSER_ACTION_INVALID: arguments are not valid JSON' }),
          () => 'plain text result',
          () => '{}',
        ],
        snapshot: () => snapshotOf(PASSING_OBSERVATION),
      });
      seen = made.seen;
      return made.executor;
    },
  });
  assert.deepEqual(seen.map((entry) => `${entry.tool}:${entry.args}`), ['browser_act:{}', 'unknown_tool:{}']);
  assert.equal(report.passed, 1);
  assert.equal(report.toolCalls, 2);
  assert.equal(report.toolErrors, 1);
  const sent = client.requests[1]?.messages ?? [];
  const assistant = sent.find((message) => Array.isArray(message.tool_calls));
  assert.equal(assistant?.reasoning_content, 'thinking about the page');
  assert.deepEqual(
    (assistant?.tool_calls as Array<Record<string, unknown>>).map((call) => call.id),
    ['call_1', 'call_2'],
  );
});

test('budget exhaustion stops the arm, other errors fail one task and the rest run', async () => {
  const budgetError = Object.assign(new Error('chat budget spent'), { code: API_SKILL_ERRORS.BUDGET });
  let call = 0;
  const client = {
    async call(): Promise<unknown> {
      call += 1;
      if (call === 1) throw new TypeError('broken response');
      throw budgetError;
    },
    stats: () => ({ calls: call }),
  };
  const report = await runBrowserTasksArm({
    client,
    tasks: [task({ id: 'first' }), task({ id: 'second' }), task({ id: 'third' })],
    createExecutor: async () => scriptedExecutor({
      responses: [() => '{}'],
      snapshot: () => snapshotOf(PASSING_OBSERVATION),
    }).executor,
  });
  assert.equal(report.status, 'budget-exhausted');
  assert.equal(report.budgetError, 'chat budget spent');
  assert.equal(report.notRun, 2);
  assert.equal(report.attempted, 1);
  assert.equal(report.failed, 1);
  assert.equal(report.accuracy, 0);
  assert.equal(report.coverage, 1 / 3);
  assert.equal(report.failures[0]?.errorType, 'browser_task:request_error');
  assert.deepEqual(report.failures[0]?.failures, ['broken response']);
});

test('a budget error on the first task leaves every task not-run and accuracy null', async () => {
  const budgetError = Object.assign(new Error('out of tokens'), { code: API_SKILL_ERRORS.BUDGET });
  const client = {
    async call(): Promise<unknown> {
      throw budgetError;
    },
    stats: () => ({}),
  };
  const report = await runBrowserTasksArm({
    client,
    tasks: [task({ id: 'only' })],
    createExecutor: async () => scriptedExecutor({
      responses: [() => '{}'],
      snapshot: () => snapshotOf(PASSING_OBSERVATION),
    }).executor,
  });
  assert.equal(report.attempted, 0);
  assert.equal(report.accuracy, null);
  assert.equal(report.coverage, 0);
  assert.equal(report.notRun, 1);
});

test('the arm validates options, tasks and executors', async () => {
  const client = scriptedClient([{ calls: [], content: 'Done.' }]);
  const createExecutor = async () => scriptedExecutor({
    responses: [() => '{}'],
    snapshot: () => snapshotOf(PASSING_OBSERVATION),
  }).executor;
  await assert.rejects(runBrowserTasksArm(null), /needs an options object/);
  await assert.rejects(runBrowserTasksArm({ client: null, createExecutor }), /needs a client with call and stats/);
  await assert.rejects(runBrowserTasksArm({ client, createExecutor: null }), /needs a createExecutor function/);
  await assert.rejects(runBrowserTasksArm({ client, createExecutor, tasks: [] }), /non-empty array/);
  await assert.rejects(runBrowserTasksArm({ client, createExecutor, tasks: ['x'] }), /each task needs id/);
  await assert.rejects(
    runBrowserTasksArm({ client, createExecutor, tasks: [task({ maxSteps: 0 })] }),
    /each task needs id, instruction, maxSteps and check/,
  );
  await assert.rejects(runBrowserTasksArm({ client, createExecutor, tasks: [task()], maxSteps: 0 }), /maxSteps must be a positive integer/);

  const invalidExecutor = await runBrowserTasksArm({
    client: scriptedClient([{ calls: [{ name: BROWSER_TASK_TOOL_OBSERVE, arguments: '{}' }], content: null }]),
    tasks: [task()],
    createExecutor: async () => ({ handle: null, snapshot: () => snapshotOf(null) }) as unknown as BrowserTaskExecutor,
  });
  assert.equal(invalidExecutor.failed, 1);
  assert.match(invalidExecutor.failures[0]?.failures[0] ?? '', /must resolve an executor with handle and snapshot/);

  // Omitting tasks runs the closed set; a scripted final message fails every judge cheaply.
  const defaulted = await runBrowserTasksArm({
    client: scriptedClient([{ calls: [], content: 'nothing' }]),
    createExecutor: async () => scriptedExecutor({
      responses: [() => '{}'],
      snapshot: () => snapshotOf(null),
    }).executor,
  });
  assert.equal(defaulted.selected, BROWSER_TASKS.length);
  assert.equal(defaulted.failed, BROWSER_TASKS.length);
});

test('browserObservationPayload and executor helpers keep the closed payload shape', () => {
  const payload = JSON.parse(browserObservationPayload(PASSING_OBSERVATION)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(payload).sort(), ['nodes', 'text', 'title', 'truncated', 'url']);
  assert.equal(payload.url, 'http://task-site.local/shop');

  // A response object without calls or content is treated as an empty final message.
  const client = scriptedClient([{ role: 'assistant' }, { calls: [], content: 'Done.' }]);
  return runBrowserTasksArm({
    client,
    tasks: [task()],
    createExecutor: async () => scriptedExecutor({
      responses: [() => '{}'],
      snapshot: () => snapshotOf(PASSING_OBSERVATION),
    }).executor,
  }).then((report) => {
    assert.equal(report.passed, 1);
    assert.equal(report.steps, 1);
    assert.equal(client.requests.length, 1);
  });
});

test('the arm tolerates malformed call entries, unparsable error text and non-Error throws', async () => {
  const client = scriptedClient([
    {
      calls: [
        { id: 'given-1', name: BROWSER_TASK_TOOL_OBSERVE, arguments: '{}' },
        { arguments: '{}' },
      ],
      content: null,
      reasoningContent: 'camel reasoning',
    },
    { calls: [], content: 'Done.' },
  ]);
  const report = await runBrowserTasksArm({
    client,
    tasks: [task()],
    createExecutor: async () => scriptedExecutor({
      responses: [
        () => '{"error":5}',
        () => '{broken',
      ],
      snapshot: () => snapshotOf(PASSING_OBSERVATION),
    }).executor,
  });
  assert.equal(report.passed, 1);
  assert.equal(report.toolCalls, 2);
  assert.equal(report.toolErrors, 0);
  const sent = client.requests[1]?.messages ?? [];
  const assistant = sent.find((message) => Array.isArray(message.tool_calls));
  assert.equal(assistant?.reasoning_content, 'camel reasoning');
  assert.deepEqual(
    (assistant?.tool_calls as Array<Record<string, unknown>>).map((call) => call.id),
    ['given-1', 'call_2'],
  );

  const plainThrown = {
    async call(): Promise<unknown> {
      throw 'plain failure';
    },
    stats: () => ({}),
  };
  const failed = await runBrowserTasksArm({
    client: plainThrown,
    tasks: [task()],
    createExecutor: async () => scriptedExecutor({
      responses: [() => '{}'],
      snapshot: () => snapshotOf(PASSING_OBSERVATION),
    }).executor,
  });
  assert.equal(failed.failed, 1);
  assert.deepEqual(failed.failures[0]?.failures, ['plain failure']);
});

function screenshot(overrides: Partial<BrowserScreenshot> = {}): BrowserScreenshot {
  const bytes = Buffer.from('fake-png-bytes');
  return {
    schema: BROWSER_SCREENSHOT_SCHEMA,
    mime: 'image/png',
    width: 800,
    height: 600,
    bytes: bytes.length,
    data: bytes.toString('base64'),
    ...overrides,
  } as BrowserScreenshot;
}

test('the arm attaches one bounded screenshot image and keeps only the latest in history', async () => {
  const first = screenshot();
  const second = screenshot({
    mime: 'image/jpeg',
    data: Buffer.from('second-png').toString('base64'),
    bytes: Buffer.from('second-png').length,
  });
  const client = scriptedClient([
    { calls: [{ name: BROWSER_TASK_TOOL_ACT, arguments: '{"kind":"screenshot"}' }], content: null },
    { calls: [{ name: BROWSER_TASK_TOOL_ACT, arguments: '{"kind":"screenshot"}' }], content: null },
    { calls: [], content: 'Done.' },
  ]);
  const report = await runBrowserTasksArm({
    client,
    tasks: [task()],
    screenshot: true,
    createExecutor: async () => scriptedExecutor({
      responses: [
        () => ({ content: browserObservationPayload(PASSING_OBSERVATION), image: first }),
        () => ({ content: browserObservationPayload(PASSING_OBSERVATION), image: second }),
      ],
      snapshot: () => snapshotOf(PASSING_OBSERVATION, { actions: 2, observations: 2 }),
    }).executor,
  });
  assert.equal(report.passed, 1);
  assert.equal(report.toolCalls, 2);
  assert.equal(report.toolErrors, 0);
  assert.equal(report.screenshots, 2);
  assert.equal(report.imagesSent, 2);
  assert.equal(report.results[0]?.screenshots, 2);
  assert.equal(report.results[0]?.imagesSent, 2);
  assert.equal(client.requests[0]?.messages[0]?.content, BROWSER_TASK_SCREENSHOT_PROMPT);
  assert.deepEqual(client.requests[0]?.tools, BROWSER_TASK_SCREENSHOT_TOOLS);
  assert.equal(client.requests[0]?.messages.length, 2);

  const round2 = client.requests[1]?.messages ?? [];
  const tool = round2.find((message) => message.role === 'tool') as { content: string } | undefined;
  assert.equal(tool?.content, browserObservationPayload(PASSING_OBSERVATION));
  assert.equal(tool?.content.includes('base64'), false);
  const user = round2.find((message) => message.role === 'user' && Array.isArray(message.content)) as
    { content: Array<Record<string, unknown>> } | undefined;
  assert.equal(String(user?.content[0]?.text).startsWith('Screenshot of the current viewport (image/png, 800x600, 14 bytes)'), true);
  assert.deepEqual(user?.content[1], { type: 'image_url', image_url: { url: `data:image/png;base64,${first.data}` } });

  const round3 = client.requests[2]?.messages ?? [];
  const parts = round3.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
  const imageParts = parts.filter((part) => (part as { type?: string }).type === 'image_url') as
    Array<{ image_url: { url: string } }>;
  assert.equal(imageParts.length, 1);
  assert.equal(imageParts[0]?.image_url.url, `data:image/jpeg;base64,${second.data}`);
  const placeholders = parts.filter((part) => (part as { text?: string }).text === BROWSER_TASK_OMITTED_IMAGE_TEXT);
  assert.equal(placeholders.length, 1);
});

test('the arm accepts a plain object tool output without an image', async () => {
  const client = scriptedClient([
    { calls: [{ name: BROWSER_TASK_TOOL_ACT, arguments: '{"kind":"click","ref":"e1"}' }], content: null },
    { calls: [], content: 'Done.' },
  ]);
  const report = await runBrowserTasksArm({
    client,
    tasks: [task()],
    screenshot: true,
    createExecutor: async () => scriptedExecutor({
      responses: [() => ({ content: browserObservationPayload(PASSING_OBSERVATION) })],
      snapshot: () => snapshotOf(PASSING_OBSERVATION, { actions: 1, observations: 1 }),
    }).executor,
  });
  assert.equal(report.passed, 1);
  assert.equal(report.screenshots, 0);
  assert.equal(report.imagesSent, 0);
  const sent = client.requests[1]?.messages ?? [];
  assert.equal(sent.some((message) => Array.isArray(message.content)), false);
});

test('the arm rejects malformed executor outputs and enforces the screenshot option', async () => {
  const createExecutor = (result: unknown) => async (): Promise<BrowserTaskExecutor> => ({
    async handle(): Promise<string | BrowserTaskToolOutput> {
      return result as string | BrowserTaskToolOutput;
    },
    snapshot: () => snapshotOf(PASSING_OBSERVATION),
  });
  const cases: Array<[unknown, boolean, RegExp]> = [
    [{ content: 5 }, true, /must be a string or an object with string content/],
    [null, true, /must be a string or an object with string content/],
    [{ content: '{}', image: { schema: 'x' } }, true, /invalid screenshot image/],
    [{ content: '{}', image: screenshot() }, false, /while screenshot mode is disabled/],
  ];
  for (const [result, option, pattern] of cases) {
    const report = await runBrowserTasksArm({
      client: scriptedClient([
        { calls: [{ name: BROWSER_TASK_TOOL_ACT, arguments: '{"kind":"screenshot"}' }], content: null },
        { calls: [], content: 'Done.' },
      ]),
      tasks: [task()],
      screenshot: option,
      createExecutor: createExecutor(result),
    });
    assert.equal(report.failed, 1);
    assert.equal(report.failures[0]?.errorType, 'browser_task:request_error');
    assert.match(report.failures[0]?.failures[0] ?? '', pattern);
  }
  await assert.rejects(
    runBrowserTasksArm({
      client: scriptedClient([]),
      tasks: [task()],
      screenshot: 'yes',
      createExecutor: createExecutor('{}'),
    }),
    /screenshot must be a boolean/,
  );
});

test('the canvas page draws its code only on the panel and validates the posted code', () => {
  const canvas = site({ url: '/canvas' });
  assert.equal(canvas.status, 200);
  assert.match(canvas.html, /<title>Canvas<\/title>/);
  assert.match(canvas.html, /<canvas id="panel" width="320" height="120" aria-label="Code panel"><\/canvas>/);
  assert.match(canvas.html, /action="\/canvas-ok"/);
  assert.match(canvas.html, /name="code"/);
  // Slice the single inline script block out instead of rewriting markup
  // with a regular expression: the assertion is about where the code appears,
  // not about sanitising untrusted HTML.
  const scriptOpen = canvas.html.indexOf('<script>');
  const scriptClose = canvas.html.indexOf('</script>', scriptOpen);
  assert.equal(scriptOpen !== -1 && scriptClose !== -1, true);
  assert.equal(canvas.html.indexOf('<script>', scriptOpen + 1), -1);
  const withoutScript = canvas.html.slice(0, scriptOpen) + canvas.html.slice(scriptClose + '</script>'.length);
  assert.equal(withoutScript.includes(BROWSER_TASK_CANVAS_CODE), false);
  assert.equal(canvas.html.includes(`fillText("${BROWSER_TASK_CANVAS_CODE}",24,88)`), true);

  const accepted = site({ url: '/canvas-accepted' });
  assert.equal(accepted.status, 200);
  assert.match(accepted.html, /Canvas code accepted/);

  const good = renderTaskSite({ method: 'POST', url: '/canvas-ok', cookie: '', body: `code=${BROWSER_TASK_CANVAS_CODE}` });
  assert.equal(good.status, 303);
  assert.equal(good.headers.location, '/canvas-accepted');
  assert.equal(good.html, '');

  const wrong = renderTaskSite({ method: 'POST', url: '/canvas-ok', cookie: '', body: 'code=0000' });
  assert.equal(wrong.status, 200);
  assert.match(wrong.html, /Incorrect code/);
  assert.match(wrong.html, /Canvas code/);
  const empty = renderTaskSite({ method: 'POST', url: '/canvas-ok', cookie: '', body: '' });
  assert.equal(empty.status, 200);
  assert.match(empty.html, /Incorrect code/);
  assert.equal(renderTaskSite({ method: 'POST', url: '/canvas', cookie: '', body: '' }).status, 404);
  assert.equal(site({ url: '/canvas/missing' }).status, 404);
  assert.match(site({ url: '/' }).html, /href="\/canvas"/);
});

test('real Chromium: the canvas code is absent from text observations and the path is deterministic', async (t) => {
  const executable = findBrowserExecutable();
  if (executable === null) {
    t.skip('NOT RUN: no Chromium or Chrome executable found; set OPERON_BROWSER_BIN');
    return;
  }
  const siteServer = await startTaskSite();
  let launched: Awaited<ReturnType<typeof launchBrowserProcess>> | null = null;
  let provider: ReturnType<typeof createCdpBrowserProvider> | null = null;
  try {
    launched = await launchBrowserProcess({ executable, noSandbox: true, timeoutMs: 60000 });
    provider = createCdpBrowserProvider({ endpoint: launched.endpoint });
    const runtime = createBrowserRuntime({
      provider,
      allowedOrigins: [siteServer.origin],
      maxActions: 20,
      maxNodes: 120,
      maxTextChars: 1500,
      actionTimeoutMs: 15000,
    });
    const runner = await runtime.open({ viewport: { width: 1024, height: 768 } });
    const home = (await runner.act({ kind: 'navigate', url: `${siteServer.origin}/` })).observation;
    assert.match(home.text, /Operon task shop/);
    const canvasLink = home.nodes.find((node) => node.role === 'link' && node.name === 'Canvas');
    assert.notEqual(canvasLink, undefined);

    const opened = (await runner.act({ kind: 'click', ref: canvasLink!.ref })).observation;
    assert.equal(opened.title, 'Canvas');
    assert.match(opened.text, /four-digit code/);
    assert.equal(opened.text.includes(BROWSER_TASK_CANVAS_CODE), false);
    assert.equal(JSON.stringify(opened.nodes).includes(BROWSER_TASK_CANVAS_CODE), false);
    assert.match(JSON.stringify(opened.nodes), /Code panel/);

    const shot = await runner.act({ kind: 'screenshot' });
    assert.notEqual(shot.screenshot, undefined);
    assert.equal(shot.screenshot?.mime, 'image/png');
    assert.equal((shot.screenshot?.bytes ?? 0) > 0, true);
    assert.equal(shot.observation.title, 'Canvas');

    const codeRef = opened.nodes.find((node) => node.role === 'textbox' && node.name === 'Code')?.ref
      ?? opened.nodes.find((node) => node.role === 'textbox')?.ref;
    assert.notEqual(codeRef, undefined);
    const typed = (await runner.act({ kind: 'type', ref: codeRef!, text: BROWSER_TASK_CANVAS_CODE })).observation;
    const submitRef = typed.nodes.find((node) => node.role === 'button' && node.name === 'Submit code')?.ref;
    assert.notEqual(submitRef, undefined);
    const submitted = (await runner.act({ kind: 'click', ref: submitRef! })).observation;
    assert.match(submitted.url, /\/canvas-accepted$/);
    assert.match(submitted.text, /Canvas code accepted/);
    const task = BROWSER_TASKS.find((entry) => entry.id === 'canvas-code');
    assert.notEqual(task, undefined);
    const judged = judgeBrowserTask(task!, { observation: submitted, secretsTyped: 0 });
    assert.equal(judged.passed, true);
    await runner.close();
  } finally {
    if (provider !== null) await provider.dispose();
    if (launched !== null) await launched.close();
    await siteServer.close();
  }
});
