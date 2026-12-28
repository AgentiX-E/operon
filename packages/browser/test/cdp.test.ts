import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BROWSER_ERRORS, BROWSER_LIMITS, BROWSER_SCREENSHOT_SCHEMA, BROWSER_SNAPSHOT_SCHEMA,
} from '@agentix-e/operon-specs';
import {
  BROWSER_TRACE_GENESIS,
  BrowserError,
  buildObservationNodes,
  createCdpBrowserProvider,
  createCdpClient,
  createCdpPageSession,
  handleCdpMessage,
} from '../dist/page-control.js';
import type { CdpClient, CdpPendingCall, CdpTransport } from '../dist/page-control.js';
import type { BrowserScreenshot, BrowserSession } from '@agentix-e/operon-specs';

interface PendingCall extends CdpPendingCall {
  resolved: Record<string, unknown> | null;
  rejected: BrowserError | null;
  cleared: number;
}

function pendingCall(method = 'Test.method'): PendingCall {
  const call: PendingCall = {
    method,
    resolved: null,
    rejected: null,
    cleared: 0,
    clear() { call.cleared += 1; },
    resolve(result) { call.resolved = result; },
    reject(error) { call.rejected = error; },
  };
  return call;
}

test('handleCdpMessage routes responses and ignores events, unknown ids and malformed frames', () => {
  const pending = new Map<number, CdpPendingCall>();
  const call = pendingCall();
  pending.set(1, call);

  handleCdpMessage('not json', pending);
  handleCdpMessage('null', pending);
  handleCdpMessage('[]', pending);
  handleCdpMessage('{"method":"Page.loadEventFired","params":{}}', pending);
  handleCdpMessage('{"id":"1","result":{}}', pending);
  handleCdpMessage('{"id":99,"result":{}}', pending);
  assert.equal(call.cleared, 0);
  assert.equal(call.resolved, null);

  handleCdpMessage('{"id":1,"result":{"value":7}}', pending);
  assert.deepEqual(call.resolved, { value: 7 });
  assert.equal(call.cleared, 1);
  assert.equal(pending.has(1), false);

  const noResult = pendingCall();
  pending.set(2, noResult);
  handleCdpMessage('{"id":2}', pending);
  assert.deepEqual(noResult.resolved, {});

  const failed = pendingCall('Page.navigate');
  pending.set(3, failed);
  handleCdpMessage('{"id":3,"error":{"code":-32000,"message":"nope"}}', pending);
  assert.equal(failed.rejected?.code, BROWSER_ERRORS.CDP_ERROR);
  assert.equal(failed.rejected?.message, 'CDP Page.navigate failed: nope');
  assert.deepEqual(failed.rejected?.details, { code: -32000 });

  const bareError = pendingCall();
  pending.set(4, bareError);
  handleCdpMessage('{"id":4,"error":{}}', pending);
  assert.match(bareError.rejected?.message ?? '', /failed: undefined/);
});

interface RecordedSend {
  readonly raw: Record<string, unknown>;
  readonly data: string;
}

function createScriptedTransport() {
  const sent: RecordedSend[] = [];
  let open = true;
  let messageHandler: ((data: string) => void) | null = null;
  let closeHandler: (() => void) | null = null;
  const transport: CdpTransport = {
    isOpen: () => open,
    send(data) {
      sent.push({ raw: JSON.parse(data) as Record<string, unknown>, data });
    },
    close() { open = false; },
    onMessage(handler) { messageHandler = handler; },
    onClose(handler) { closeHandler = handler; },
  };
  return {
    transport,
    sent,
    feed(data: string) { messageHandler?.(data); },
    disconnect() {
      open = false;
      closeHandler?.();
    },
    setOpen(value: boolean) { open = value; },
  };
}

test('createCdpClient validates timeout and serializes JSON-RPC frames', async () => {
  assert.throws(() => createCdpClient(createScriptedTransport().transport, 0), /timeoutMs must be a positive integer/);
  assert.throws(() => createCdpClient(createScriptedTransport().transport, 1.5), /timeoutMs must be a positive integer/);
  const scripted = createScriptedTransport();
  const client = createCdpClient(scripted.transport, 1000);
  const first = client.send('Page.enable');
  assert.deepEqual(scripted.sent[0]?.raw, { id: 1, method: 'Page.enable' });
  scripted.feed('{"id":1,"result":{"ok":true}}');
  assert.deepEqual(await first, { ok: true });

  const second = client.send('Target.createTarget', { url: 'about:blank' }, 'SESSION');
  assert.deepEqual(scripted.sent[1]?.raw, {
    id: 2, method: 'Target.createTarget', params: { url: 'about:blank' }, sessionId: 'SESSION',
  });
  scripted.feed('{"id":2,"result":{"targetId":"T1"}}');
  assert.deepEqual(await second, { targetId: 'T1' });

  scripted.setOpen(false);
  await assert.rejects(client.send('Page.enable'), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.CONNECT_FAILED);
    assert.match(error.message, /transport is not open for Page.enable/);
    return true;
  });
  scripted.setOpen(true);
  client.close();
  assert.equal(scripted.transport.isOpen(), false);
});

test('createCdpClient times out pending calls and rejects them when the transport closes', async () => {
  const timeout = createScriptedTransport();
  const timed = createCdpClient(timeout.transport, 10);
  await assert.rejects(timed.send('Slow.method'), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.TIMEOUT);
    assert.match(error.message, /Slow\.method timed out after 10 ms/);
    return true;
  });

  const closed = createScriptedTransport();
  const client = createCdpClient(closed.transport, 1000);
  const pending = client.send('Page.capture');
  closed.disconnect();
  await assert.rejects(pending, (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.CONNECT_FAILED);
    assert.match(error.message, /connection closed during Page\.capture/);
    return true;
  });
  // Closing with no pending calls and a late response for an already rejected call are both harmless.
  closed.disconnect();
  closed.feed('{"id":1,"result":{}}');
});

test('buildObservationNodes validates inputs and converts an accessibility tree', () => {
  assert.throws(() => buildObservationNodes(null, 10), /accessibility nodes must be an array/);
  assert.throws(() => buildObservationNodes([], 0), /maxNodes must be a positive integer/);
  assert.throws(() => buildObservationNodes([], 1.5), /maxNodes must be a positive integer/);
  assert.deepEqual(buildObservationNodes([], 10), { nodes: [], refs: new Map(), truncated: false });
  assert.deepEqual(buildObservationNodes([null, 42, { nodeId: 5 }], 10), { nodes: [], refs: new Map(), truncated: false });

  const tree = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['a', 'b', 'e', 'f', 'g', 'i', 'j', 'missing', 7] },
    { nodeId: 'a', role: { value: 'link' }, name: { value: 'Next' }, backendDOMNodeId: 10 },
    { nodeId: 'b', role: { value: 'generic' }, childIds: ['c', 'd'] },
    { nodeId: 'c', role: { value: 'textbox' }, name: { value: 'Search' }, value: { value: 'abc' }, backendDOMNodeId: 20,
      properties: [{ name: 'disabled', value: { value: true } }] },
    { nodeId: 'd', role: { value: 'StaticText' }, name: { value: '' }, backendDOMNodeId: 30 },
    { nodeId: 'e', role: { value: 'StaticText' }, name: { value: 'hello' }, backendDOMNodeId: 31 },
    { nodeId: 'f', role: { value: 'button' }, name: { value: 42 }, backendDOMNodeId: 32, properties: 'none' },
    { nodeId: 'g', ignored: true, role: { value: 'link' }, name: { value: 'Hidden' }, childIds: ['h'] },
    { nodeId: 'h', role: { value: 'button' }, name: { value: 'Child' }, backendDOMNodeId: 40 },
    { nodeId: 'i', role: { value: 'button' }, name: { value: 'NoBackend' } },
    { nodeId: 'j', role: { value: 'button' }, name: { value: 'FloatBackend' }, backendDOMNodeId: 1.5 },
  ];
  const result = buildObservationNodes(tree, 10);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.nodes, [
    { ref: 'e1', depth: 1, role: 'link', name: 'Next' },
    { ref: 'e2', depth: 2, role: 'textbox', name: 'Search', value: 'abc', disabled: true },
    { ref: 'e3', depth: 1, role: 'StaticText', name: 'hello' },
    { ref: 'e4', depth: 1, role: 'button', name: '42' },
    { ref: 'e5', depth: 2, role: 'button', name: 'Child' },
  ]);
  assert.deepEqual([...result.refs.entries()], [['e1', 10], ['e2', 20], ['e3', 31], ['e4', 32], ['e5', 40]]);
  assert.equal(Object.isFrozen(result.nodes), true);
  assert.equal(Object.isFrozen(result.nodes[0]), true);

  const capped = buildObservationNodes(tree, 2);
  assert.equal(capped.nodes.length, 2);
  assert.equal(capped.truncated, true);

  const exact = buildObservationNodes(tree, 5);
  assert.equal(exact.truncated, false);
});

test('buildObservationNodes handles malformed node fields defensively', () => {
  const tree = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] },
    { nodeId: 'a', role: { value: 'none' }, backendDOMNodeId: 1 },
    { nodeId: 'b', role: { value: 'presentation' }, backendDOMNodeId: 2 },
    { nodeId: 'c', role: { value: '' }, backendDOMNodeId: 3 },
    { nodeId: 'd', role: { value: 7 }, name: { value: true }, value: { value: true }, backendDOMNodeId: 4 },
    { nodeId: 'e', role: 'bad', name: 'bad', value: 'bad', childIds: 'bad', backendDOMNodeId: 5 },
    { nodeId: 'f', role: { value: 'StaticText' }, name: { value: '' }, value: { value: 'kept' }, backendDOMNodeId: 6 },
    { nodeId: 'g', role: { value: 'button' }, name: { value: 'Props' }, backendDOMNodeId: 7,
      properties: [null, 'x', { name: 'other', value: { value: true } }, { name: 'disabled', value: false }] },
    { nodeId: 'h', role: { value: 'button' }, name: { value: 'Disabled' }, backendDOMNodeId: 8,
      properties: [{ name: 'disabled', value: 'yes' }] },
    { nodeId: 'i', role: { value: 'button' }, name: { value: 'ChildIds' }, backendDOMNodeId: 9, childIds: ['?', 3] },
  ];
  const result = buildObservationNodes(tree, 20);
  assert.deepEqual(result.nodes, [
    { ref: 'e1', depth: 1, role: '7', name: '' },
    { ref: 'e2', depth: 1, role: 'StaticText', name: '', value: 'kept' },
    { ref: 'e3', depth: 1, role: 'button', name: 'Props' },
    { ref: 'e4', depth: 1, role: 'button', name: 'Disabled' },
  ]);
  assert.deepEqual([...result.refs.values()], [4, 6, 7, 8]);

  const numericValue = buildObservationNodes([
    { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['a'] },
    { nodeId: 'a', role: { value: 'slider' }, name: { value: 'Volume' }, value: { value: 5 }, backendDOMNodeId: 1 },
  ], 5);
  assert.deepEqual(numericValue.nodes, [{ ref: 'e1', depth: 1, role: 'slider', name: 'Volume', value: '5' }]);
});

interface ScriptedCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId: string | undefined;
}

type ScriptedHandler = (params: Record<string, unknown>, callIndex: number) => unknown;

function scriptedClient(handlers: Record<string, ScriptedHandler>) {
  const calls: ScriptedCall[] = [];
  let closes = 0;
  const client: CdpClient = {
    async send(method, params, sessionId) {
      const index = calls.length;
      calls.push({ method, params: params ?? {}, sessionId });
      const handler = handlers[method];
      if (handler === undefined) throw new Error(`unexpected CDP ${method}`);
      return await handler(params ?? {}, index) as Record<string, unknown>;
    },
    close() { closes += 1; },
  };
  return { client, calls, get closes() { return closes; } };
}

const PAGE_INFO = JSON.stringify({ url: 'https://example.test/', title: 'Example', text: 'hello' });
const MIN_TREE = {
  nodes: [
    { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['1'] },
    { nodeId: '1', role: { value: 'link' }, name: { value: 'Next' }, backendDOMNodeId: 10 },
  ],
};

function baseHandlers(overrides: Record<string, ScriptedHandler> = {}) {
  return {
    'Runtime.evaluate': (params: Record<string, unknown>) => {
      if (String(params.expression) === 'document.readyState') return { result: { value: 'complete' } };
      return { result: { value: PAGE_INFO } };
    },
    'Accessibility.getFullAXTree': () => MIN_TREE,
    'Page.navigate': () => ({ frameId: 'F' }),
    ...overrides,
  } as Record<string, ScriptedHandler>;
}

function sessionWith(handlers: Record<string, ScriptedHandler>, extra: Partial<Parameters<typeof createCdpPageSession>[0]> = {}) {
  const scripted = scriptedClient(handlers);
  const session = createCdpPageSession({
    client: scripted.client,
    targetId: 'TARGET',
    sessionId: 'SESSION',
    settleMs: 0,
    loadPollMs: 1,
    // Scripted transports resolve immediately; a tight wall-clock deadline makes
    // success-path tests flaky when the test runner is CPU-starved.
    loadTimeoutMs: 5000,
    ...extra,
  });
  return { session, calls: scripted.calls };
}

test('page session accepts a minimal transport-only configuration', async () => {
  const scripted = scriptedClient(baseHandlers({ 'Target.closeTarget': () => ({}) }));
  const session = createCdpPageSession({
    client: scripted.client,
    targetId: 'TARGET',
    sessionId: 'SESSION',
  });
  const observation = await session.observe();
  assert.equal(observation.url, 'https://example.test/');
  assert.deepEqual(scripted.calls.map((call) => call.method), [
    'Runtime.evaluate', 'Accessibility.getFullAXTree',
  ]);
  await session.close();
});

test('page session observes page info and accessibility nodes with defaults', async () => {
  const { session, calls } = sessionWith(baseHandlers());
  const observation = await session.observe();
  assert.deepEqual(observation, {
    schema: BROWSER_SNAPSHOT_SCHEMA,
    url: 'https://example.test/',
    title: 'Example',
    nodes: [{ ref: 'e1', depth: 1, role: 'link', name: 'Next' }],
    text: 'hello',
    truncated: false,
  });
  assert.deepEqual(calls.map((call) => call.method), [
    'Runtime.evaluate', 'Accessibility.getFullAXTree',
  ]);
  assert.equal(calls.every((call) => call.sessionId === 'SESSION'), true);
  assert.deepEqual(calls[0]?.params, {
    expression: 'JSON.stringify({ url: window.location.href, title: document.title, '
      + 'text: document.body === null ? \'\' : document.body.innerText })',
    returnByValue: true,
  });
  assert.deepEqual(calls[1]?.params, {});
});

test('page session validates page info shapes and evaluation failures', async () => {
  const cases: Array<{ value?: unknown; result?: unknown; exception?: unknown; pattern: RegExp }> = [
    { value: 42, pattern: /page info is not a string/ },
    { value: 'not-json', pattern: /page info is not valid JSON/ },
    { value: '[]', pattern: /page info must be an object/ },
    { value: 'null', pattern: /page info must be an object/ },
    { value: JSON.stringify({ url: '', title: 7, text: null }), pattern: /^$/ },
    { value: JSON.stringify({ title: 'x' }), pattern: /^$/ },
    { result: { value: 'unused' }, exception: { text: 'x' }, pattern: /page evaluation raised an exception/ },
    { result: undefined, pattern: /page info is not a string/ },
    { result: null, pattern: /page info is not a string/ },
    { result: 7, pattern: /page info is not a string/ },
  ];
  for (const item of cases) {
    const { session } = sessionWith(baseHandlers({
      'Runtime.evaluate': (params) => {
        if (String(params.expression) === 'document.readyState') return { result: { value: 'complete' } };
        if (item.exception !== undefined) return { result: item.result, exceptionDetails: item.exception };
        if ('result' in item) return { result: item.result };
        return { result: { value: item.value } };
      },
    }));
    if (item.pattern.source === '^$') {
      const observation = await session.observe();
      assert.equal(observation.url, 'about:blank');
      assert.equal(observation.text, '');
      assert.equal(typeof observation.title, 'string');
    } else {
      await assert.rejects(session.observe(), (error: BrowserError) => {
        assert.equal(error.code, BROWSER_ERRORS.CDP_ERROR);
        assert.match(error.message, item.pattern);
        return true;
      });
    }
  }
});

test('page session bounds title, text and nodes and reports truncation', async () => {
  const longTitle = 't'.repeat(200);
  const info = JSON.stringify({ url: 'https://example.test/', title: longTitle, text: 'x'.repeat(50) });
  const tree = {
    nodes: [
      { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['1', '2'] },
      { nodeId: '1', role: { value: 'link' }, name: { value: 'One' }, backendDOMNodeId: 1 },
      { nodeId: '2', role: { value: 'link' }, name: { value: 'Two' }, backendDOMNodeId: 2 },
    ],
  };
  const { session } = sessionWith(baseHandlers({
    'Runtime.evaluate': (params) => {
      if (String(params.expression) === 'document.readyState') return { result: { value: 'complete' } };
      return { result: { value: info } };
    },
    'Accessibility.getFullAXTree': () => tree,
  }), { maxNodes: 1, maxTextChars: 10 });
  const observation = await session.observe();
  assert.equal(observation.title.length, 160);
  assert.equal(observation.text.length, 10);
  assert.equal(observation.nodes.length, 1);
  assert.equal(observation.truncated, true);

  const clippedInfo = JSON.stringify({ url: 'https://example.test/', title: 'short', text: 'also short' });
  const { session: clean } = sessionWith(baseHandlers({
    'Runtime.evaluate': (params) => {
      if (String(params.expression) === 'document.readyState') return { result: { value: 'complete' } };
      return { result: { value: clippedInfo } };
    },
  }));
  const untruncated = await clean.observe();
  assert.equal(untruncated.truncated, false);
});

test('page session navigates, waits for load and reports navigation failures and timeouts', async () => {
  const { session, calls } = sessionWith(baseHandlers({
    'Page.navigate': () => ({ frameId: 'F' }),
  }));
  const observation = await session.act({ kind: 'navigate', url: 'https://example.test/next' });
  assert.equal(observation.url, 'https://example.test/');
  assert.deepEqual(calls[0], {
    method: 'Page.navigate', params: { url: 'https://example.test/next' }, sessionId: 'SESSION',
  });
  assert.equal(calls[1]?.method, 'Runtime.evaluate');

  const failed = sessionWith(baseHandlers({
    'Page.navigate': () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }),
  }));
  await assert.rejects(
    failed.session.act({ kind: 'navigate', url: 'https://down.test/' }),
    (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.CDP_ERROR);
      assert.match(error.message, /navigation to https:\/\/down\.test\/ failed: net::ERR_CONNECTION_REFUSED/);
      return true;
    },
  );

  const emptyError = sessionWith(baseHandlers({ 'Page.navigate': () => ({ errorText: '' }) }));
  await emptyError.session.act({ kind: 'navigate', url: 'https://example.test/' });

  const nonStringError = sessionWith(baseHandlers({ 'Page.navigate': () => ({ errorText: 7 }) }));
  await nonStringError.session.act({ kind: 'navigate', url: 'https://example.test/' });

  let polls = 0;
  const stuck = sessionWith(baseHandlers({
    'Page.navigate': () => ({}),
    'Runtime.evaluate': (params) => {
      if (String(params.expression) === 'document.readyState') {
        polls += 1;
        return { result: { value: polls === 1 ? 'loading' : 'complete' } };
      }
      return { result: { value: PAGE_INFO } };
    },
  }));
  await stuck.session.act({ kind: 'navigate', url: 'https://slow.test/' });
  assert.equal(polls, 3);

  let stuckPolls = 0;
  const never = sessionWith(baseHandlers({
    'Page.navigate': () => ({}),
    'Runtime.evaluate': (params) => {
      if (String(params.expression) === 'document.readyState') {
        stuckPolls += 1;
        return { result: { value: 'loading' } };
      }
      return { result: { value: PAGE_INFO } };
    },
  }), { loadTimeoutMs: 20 });
  await assert.rejects(never.session.act({ kind: 'navigate', url: 'https://never.test/' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.TIMEOUT);
    assert.match(error.message, /page did not finish loading within 20 ms/);
    return true;
  });
  assert.equal(stuckPolls >= 1, true);
});

test('page session clicks elements from the latest observation using real input events', async () => {
  const box = { model: { content: [10, 20, 20, 20, 20, 30, 10, 30] } };
  const { session, calls } = sessionWith(baseHandlers({
    'DOM.scrollIntoViewIfNeeded': () => ({}),
    'DOM.getBoxModel': () => box,
    'Input.dispatchMouseEvent': () => ({}),
  }));
  await session.observe();
  const observation = await session.act({ kind: 'click', ref: 'e1' });
  assert.equal(observation.schema, BROWSER_SNAPSHOT_SCHEMA);
  const events = calls.filter((call) => call.method === 'Input.dispatchMouseEvent').map((call) => call.params);
  assert.deepEqual(events, [
    { type: 'mouseMoved', x: 15, y: 25 },
    { type: 'mousePressed', x: 15, y: 25, button: 'left', buttons: 1, clickCount: 1 },
    { type: 'mouseReleased', x: 15, y: 25, button: 'left', buttons: 0, clickCount: 1 },
  ]);
  const scroll = calls.find((call) => call.method === 'DOM.scrollIntoViewIfNeeded');
  assert.deepEqual(scroll?.params, { backendNodeId: 10 });

  const unknown = sessionWith(baseHandlers({}));
  await assert.rejects(unknown.session.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.ELEMENT_MISSING);
    assert.match(error.message, /element ref e1 is not in the current page snapshot/);
    return true;
  });

  for (const response of [{}, { model: null }, { model: { content: [1, 2, 3] } }]) {
    const badBox = sessionWith(baseHandlers({
      'DOM.scrollIntoViewIfNeeded': () => ({}),
      'DOM.getBoxModel': () => response,
    }));
    await badBox.session.observe();
    await assert.rejects(badBox.session.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.NOT_INTERACTABLE);
      assert.match(error.message, /has no layout box/);
      return true;
    });
  }

  const detached = sessionWith(baseHandlers({
    'DOM.scrollIntoViewIfNeeded': () => { throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'detached'); },
  }));
  await detached.session.observe();
  await assert.rejects(detached.session.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.CDP_ERROR);
    return true;
  });

  const stale = sessionWith(baseHandlers({
    'DOM.scrollIntoViewIfNeeded': () => ({}),
    'DOM.getBoxModel': () => {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'No node with given id', { code: -32000 });
    },
  }));
  await stale.session.observe();
  await assert.rejects(stale.session.act({ kind: 'click', ref: 'e1' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.ELEMENT_MISSING);
    assert.match(error.message, /element ref e1 is no longer attached to the page/);
    return true;
  });
});

test('page session types text and presses keys with definitions', async () => {
  const { session, calls } = sessionWith(baseHandlers({
    'DOM.scrollIntoViewIfNeeded': () => ({}),
    'DOM.getBoxModel': () => ({ model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } }),
    'Input.dispatchMouseEvent': () => ({}),
    'Input.insertText': () => ({}),
    'Input.dispatchKeyEvent': () => ({}),
  }));
  await session.observe();
  await session.act({ kind: 'type', ref: 'e1', text: 'hello' });
  await session.act({ kind: 'type', ref: 'e1' });
  assert.deepEqual(
    calls.filter((call) => call.method === 'Input.insertText').map((call) => call.params),
    [{ text: 'hello' }, { text: '' }],
  );

  await session.act({ kind: 'press', key: 'Enter' });
  await session.act({ kind: 'press', key: 'Tab' });
  const keys = calls.filter((call) => call.method === 'Input.dispatchKeyEvent').map((call) => call.params);
  assert.deepEqual(keys, [
    { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' },
    { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
    { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
    { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
  ]);
});

test('page session scrolls at viewport center in both directions', async () => {
  const { session, calls } = sessionWith(baseHandlers({
    'Input.dispatchMouseEvent': () => ({}),
  }), { viewport: { width: 501, height: 401 } });
  await session.act({ kind: 'scroll', direction: 'down', amount: 300 });
  await session.act({ kind: 'scroll', direction: 'up' });
  const wheels = calls.filter((call) => call.method === 'Input.dispatchMouseEvent').map((call) => call.params);
  assert.deepEqual(wheels, [
    { type: 'mouseWheel', x: 250, y: 200, deltaX: 0, deltaY: 300 },
    { type: 'mouseWheel', x: 250, y: 200, deltaX: 0, deltaY: -600 },
  ]);
});

test('page session navigates back only when a previous history entry exists', async () => {
  const historyResponses = [
    { currentIndex: 0, entries: [{ id: 1 }] },
    { currentIndex: 2, entries: [{ id: 1 }, { id: 5 }, { id: 9 }] },
    { currentIndex: 'x', entries: 'none' },
    { currentIndex: 1, entries: [null, { id: 'nope' }] },
    { currentIndex: 1, entries: [{ id: 4 }] },
  ];
  let at = 0;
  const { session, calls } = sessionWith(baseHandlers({
    'Page.getNavigationHistory': () => historyResponses[at++] ?? {},
    'Page.navigateToHistoryEntry': () => ({}),
  }));
  await session.act({ kind: 'back' });
  assert.equal(calls.filter((call) => call.method === 'Page.navigateToHistoryEntry').length, 0);
  await session.act({ kind: 'back' });
  assert.deepEqual(calls.find((call) => call.method === 'Page.navigateToHistoryEntry')?.params, { entryId: 5 });
  await session.act({ kind: 'back' });
  await session.act({ kind: 'back' });
  assert.equal(calls.filter((call) => call.method === 'Page.navigateToHistoryEntry').length, 1);
  await session.act({ kind: 'back' });
  assert.equal(calls.filter((call) => call.method === 'Page.navigateToHistoryEntry').length, 2);
});

test('page session closes once and refuses work after closing', async () => {
  const { session, calls } = sessionWith(baseHandlers({
    'Target.closeTarget': () => ({ success: true }),
  }));
  await session.close();
  await session.close();
  const closes = calls.filter((call) => call.method === 'Target.closeTarget');
  assert.equal(closes.length, 1);
  assert.equal(closes[0]?.sessionId, undefined);
  assert.deepEqual(closes[0]?.params, { targetId: 'TARGET' });
  await assert.rejects(session.observe(), (error: BrowserError) => error.code === BROWSER_ERRORS.SESSION_CLOSED);
  await assert.rejects(
    session.act({ kind: 'back' }),
    (error: BrowserError) => error.code === BROWSER_ERRORS.SESSION_CLOSED,
  );
});

test('CDP provider validates options and lifecycle before connecting', async () => {
  assert.throws(() => createCdpBrowserProvider({ endpoint: '' }), /endpoint must be a non-empty string/);
  assert.throws(() => createCdpBrowserProvider({ endpoint: 5 as never }), /endpoint must be a non-empty string/);
  assert.throws(() => createCdpBrowserProvider({ endpoint: 'ws://x', timeoutMs: 0 }), /timeoutMs must be a positive integer/);
  assert.throws(() => createCdpBrowserProvider({ endpoint: 'ws://x', timeoutMs: 1.5 }), /timeoutMs must be a positive integer/);
  const provider = createCdpBrowserProvider({ endpoint: 'ws://127.0.0.1:1/' });
  assert.equal(provider.contract, 'operon.browser.provider/1');
  await provider.dispose();
  await provider.dispose();
  await assert.rejects(provider.open({}), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.SESSION_CLOSED);
    assert.match(error.message, /provider is disposed/);
    return true;
  });
  assert.equal(BROWSER_TRACE_GENESIS.length, 64);
});

test('page session opens, switches and closes tabs with isolated references', async () => {
  let targets = 0;
  let sessions = 0;
  const scripted = scriptedClient(baseHandlers({
    'Target.createTarget': () => ({ targetId: `T${targets += 1}` }),
    'Target.attachToTarget': () => ({ sessionId: `S${sessions += 1}` }),
    'Emulation.setDeviceMetricsOverride': () => ({}),
    'Page.enable': () => ({}),
    'Accessibility.enable': () => ({}),
    'Target.activateTarget': () => ({}),
    'Target.closeTarget': () => ({}),
    'DOM.scrollIntoViewIfNeeded': () => ({}),
    'DOM.getBoxModel': () => ({ model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } }),
    'Input.dispatchMouseEvent': () => ({}),
  }));
  const session = createCdpPageSession({
    client: scripted.client,
    targetId: 'TARGET',
    sessionId: 'SESSION',
    settleMs: 0,
    loadPollMs: 1,
    loadTimeoutMs: 5000,
  });
  await session.observe();
  const opened = await session.act({ kind: 'tab', op: 'open', url: 'https://example.test/two' });
  assert.equal(opened.url, 'https://example.test/');
  const create = scripted.calls.find((call) => call.method === 'Target.createTarget');
  assert.deepEqual(create?.params, { url: 'about:blank' });
  assert.equal(create?.sessionId, undefined);
  const navigate = scripted.calls.find((call) => call.method === 'Page.navigate');
  assert.deepEqual(navigate?.params, { url: 'https://example.test/two' });
  assert.equal(navigate?.sessionId, 'S1');
  const attach = scripted.calls.find((call) => call.method === 'Target.attachToTarget');
  assert.deepEqual(attach?.params, { targetId: 'T1', flatten: true });
  assert.equal(scripted.calls.find((call) => call.method === 'Emulation.setDeviceMetricsOverride')?.sessionId, 'S1');
  assert.equal(scripted.calls.filter((call) => call.method === 'Accessibility.getFullAXTree').at(-1)?.sessionId, 'S1');
  await session.act({ kind: 'click', ref: 'e1' });
  assert.equal(scripted.calls.filter((call) => call.method === 'Input.dispatchMouseEvent').at(-1)?.sessionId, 'S1');

  const actsBefore = scripted.calls.filter((call) => call.method === 'Target.activateTarget').length;
  await session.act({ kind: 'tab', op: 'switch', index: 1 });
  assert.equal(scripted.calls.filter((call) => call.method === 'Target.activateTarget').length, actsBefore);
  await session.act({ kind: 'tab', op: 'switch', index: 0 });
  assert.deepEqual(
    scripted.calls.filter((call) => call.method === 'Target.activateTarget').at(-1)?.params,
    { targetId: 'TARGET' },
  );
  assert.equal(scripted.calls.filter((call) => call.method === 'Accessibility.getFullAXTree').at(-1)?.sessionId, 'SESSION');
  await session.act({ kind: 'click', ref: 'e1' });
  assert.equal(scripted.calls.filter((call) => call.method === 'Input.dispatchMouseEvent').at(-1)?.sessionId, 'SESSION');

  await assert.rejects(
    session.act({ kind: 'tab', op: 'switch', index: 5 }),
    (error: BrowserError) => error.code === BROWSER_ERRORS.CDP_ERROR && /does not exist/.test(error.message),
  );
  await session.act({ kind: 'tab', op: 'close', index: 0 });
  assert.deepEqual(
    scripted.calls.filter((call) => call.method === 'Target.closeTarget').map((call) => call.params),
    [{ targetId: 'TARGET' }],
  );
  assert.deepEqual(
    scripted.calls.filter((call) => call.method === 'Target.activateTarget').at(-1)?.params,
    { targetId: 'T1' },
  );
  assert.equal(scripted.calls.filter((call) => call.method === 'Accessibility.getFullAXTree').at(-1)?.sessionId, 'S1');

  await session.act({ kind: 'tab', op: 'open', url: 'https://example.test/three' });
  await session.act({ kind: 'tab', op: 'close', index: 0 });
  assert.equal(scripted.calls.filter((call) => call.method === 'Accessibility.getFullAXTree').at(-1)?.sessionId, 'S2');
  await assert.rejects(
    session.act({ kind: 'tab', op: 'close', index: 4 }),
    (error: BrowserError) => error.code === BROWSER_ERRORS.CDP_ERROR,
  );
  await assert.rejects(
    session.act({ kind: 'tab', op: 'close', index: 0 }),
    (error: BrowserError) => error.code === BROWSER_ERRORS.CDP_ERROR && /last remaining tab/.test(error.message),
  );
  await session.close();
  assert.equal(scripted.calls.filter((call) => call.method === 'Target.closeTarget').length, 3);
});


function pngBytes(width: number, height: number, size = 24): Buffer {
  const bytes = Buffer.alloc(size);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

async function screenshotOf(session: BrowserSession): Promise<BrowserScreenshot> {
  assert.equal(typeof session.screenshot, 'function');
  return await (session.screenshot as () => Promise<BrowserScreenshot>)();
}

test('page session captures the viewport as a bounded PNG screenshot', async () => {
  const data = pngBytes(1024, 768).toString('base64');
  const { session, calls } = sessionWith(baseHandlers({
    'Page.captureScreenshot': () => ({ data }),
  }));
  const shot = await screenshotOf(session);
  assert.deepEqual(shot, {
    schema: BROWSER_SCREENSHOT_SCHEMA,
    mime: 'image/png',
    width: 1024,
    height: 768,
    bytes: 24,
    data,
  });
  assert.equal(Object.isFrozen(shot), true);
  assert.deepEqual(calls.at(-1), {
    method: 'Page.captureScreenshot',
    params: { format: 'png', fromSurface: true, captureBeyondViewport: false },
    sessionId: 'SESSION',
  });
});

test('page session falls back to JPEG when the PNG exceeds the byte cap', async () => {
  const oversized = pngBytes(800, 600, BROWSER_LIMITS.maxScreenshotBytes + 1).toString('base64');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const { session, calls } = sessionWith(baseHandlers({
    'Page.captureScreenshot': (params) => (params.format === 'png'
      ? { data: oversized }
      : { data: jpeg.toString('base64') }),
  }));
  const shot = await screenshotOf(session);
  assert.deepEqual(shot, {
    schema: BROWSER_SCREENSHOT_SCHEMA,
    mime: 'image/jpeg',
    width: 800,
    height: 600,
    bytes: 6,
    data: jpeg.toString('base64'),
  });
  const captures = calls.filter((call) => call.method === 'Page.captureScreenshot');
  assert.deepEqual(captures.map((call) => call.params), [
    { format: 'png', fromSurface: true, captureBeyondViewport: false },
    { format: 'jpeg', fromSurface: true, captureBeyondViewport: false, quality: 80 },
  ]);
});

test('page session rejects malformed and oversized screenshot payloads', async () => {
  const oversized = pngBytes(800, 600, BROWSER_LIMITS.maxScreenshotBytes + 1).toString('base64');
  const oversizedJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(BROWSER_LIMITS.maxScreenshotBytes)]);
  const cases: Array<{ response: Record<string, unknown>[]; pattern: RegExp }> = [
    { response: [{}], pattern: /invalid image data/ },
    { response: [{ data: '' }], pattern: /invalid image data/ },
    { response: [{ data: '!!!!' }], pattern: /invalid image data/ },
    { response: [{ data: 5 }], pattern: /invalid image data/ },
    { response: [{ data: Buffer.from('short').toString('base64') }], pattern: /PNG image/ },
    { response: [{ data: pngBytes(0, 600).toString('base64') }], pattern: /PNG image/ },
    { response: [{ data: oversized }, { data: oversizedJpeg.toString('base64') }], pattern: /exceeds/ },
    { response: [{ data: oversized }, { data: Buffer.from('nope').toString('base64') }], pattern: /JPEG image/ },
    { response: [{ data: oversized }, { data: '!!!!' }], pattern: /invalid image data/ },
  ];
  for (const item of cases) {
    let index = 0;
    const { session } = sessionWith(baseHandlers({
      'Page.captureScreenshot': () => {
        const response = item.response[Math.min(index, item.response.length - 1)] as Record<string, unknown>;
        index += 1;
        return response;
      },
    }));
    await assert.rejects(screenshotOf(session), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.CDP_ERROR);
      assert.match(error.message, item.pattern);
      return true;
    });
  }
});

test('page session refuses screenshots after closing', async () => {
  const { session } = sessionWith(baseHandlers({ 'Target.closeTarget': () => ({}) }));
  await session.close();
  await assert.rejects(screenshotOf(session), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.SESSION_CLOSED);
    assert.match(error.message, /closed/);
    return true;
  });
});

test('page session waits for the navigation loader to commit before reading readiness', async () => {
  let treePolls = 0;
  const { session, calls } = sessionWith(baseHandlers({
    'Page.navigate': () => ({ frameId: 'F', loaderId: 'L2' }),
    'Page.getFrameTree': () => {
      treePolls += 1;
      if (treePolls === 1) return {};
      if (treePolls === 2) return { frameTree: {} };
      return { frameTree: { frame: { loaderId: treePolls === 3 ? 'L1' : 'L2' } } };
    },
  }));
  const observation = await session.act({ kind: 'navigate', url: 'https://example.test/two' });
  assert.equal(observation.url, 'https://example.test/');
  assert.equal(treePolls, 5);
  assert.equal(calls.filter((call) => call.method === 'Page.getFrameTree').length, 5);

  let readyPolls = 0;
  const never = sessionWith(baseHandlers({
    'Page.navigate': () => ({ frameId: 'F', loaderId: 'L2' }),
    'Page.getFrameTree': () => ({ frameTree: { frame: { loaderId: 'L1' } } }),
    'Runtime.evaluate': (params) => {
      if (String(params.expression) === 'document.readyState') readyPolls += 1;
      return { result: { value: PAGE_INFO } };
    },
  }), { loadTimeoutMs: 20 });
  await assert.rejects(never.session.act({ kind: 'navigate', url: 'https://never.test/' }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.TIMEOUT);
    assert.match(error.message, /page did not finish loading within 20 ms/);
    return true;
  });
  assert.equal(readyPolls, 0);
});

