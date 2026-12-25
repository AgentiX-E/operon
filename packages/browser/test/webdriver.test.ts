import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BROWSER_ERRORS, BROWSER_SCREENSHOT_SCHEMA, BROWSER_SNAPSHOT_SCHEMA,
} from '@agentix-e/operon-specs';
import type { BrowserAction, BrowserSession } from '@agentix-e/operon-specs';
import { BrowserError, createWebDriverBrowserProvider } from '../dist/page-control.js';

const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';
const SESSION = 'session-1';

interface DriverReply {
  readonly status?: number;
  readonly value?: unknown;
  readonly raw?: string;
  readonly delayMs?: number;
}

type DriverHandler = (
  method: string,
  path: string,
  body: Record<string, unknown> | undefined,
) => DriverReply | undefined;

interface DriverHarness {
  readonly endpoint: string;
  readonly calls: Array<{ readonly method: string; readonly path: string; readonly body: Record<string, unknown> | undefined }>;
  close(): Promise<void>;
}

async function startDriver(handler: DriverHandler): Promise<DriverHarness> {
  const calls: Array<{ readonly method: string; readonly path: string; readonly body: Record<string, unknown> | undefined }> = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => { raw += String(chunk); });
    request.on('end', () => {
      const method = request.method ?? '';
      const path = request.url ?? '';
      const body = raw === '' ? undefined : JSON.parse(raw) as Record<string, unknown>;
      calls.push({ method, path, body });
      const reply = handler(method, path, body) ?? { value: null };
      const send = (): void => {
        if (reply.raw !== undefined) {
          response.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
          response.end(reply.raw);
          return;
        }
        response.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ value: reply.value }));
      };
      if (reply.delayMs !== undefined) setTimeout(send, reply.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const GOOD_SNAPSHOT = {
  nodes: [
    { ref: 'e1', depth: 0, role: 'heading', name: 'Title' },
    { ref: 'e2', depth: 1, role: 'button', name: 'Go', disabled: true },
    { ref: 'e3', depth: 1, role: 'textbox', name: 'Query', value: 'abc', disabled: false },
  ],
  url: 'http://example.test/page',
  title: 'Example',
  text: 'hello',
  truncated: false,
};

/** Routes that open one healthy session; tests override individual operations. */
function sessionRoutes(
  overrides: Partial<Record<string, (body: Record<string, unknown> | undefined) => DriverReply | undefined>> = {},
): DriverHandler {
  return (method, path, body) => {
    const key = `${method} ${path.startsWith(`/session/${SESSION}`) ? path.slice(`/session/${SESSION}`.length) : path}`;
    if (method === 'POST' && key === 'POST /url' && body?.url === 'about:blank') return { value: null };
    const override = overrides[key];
    if (override !== undefined) {
      const reply = override(body);
      if (reply !== undefined) return reply;
    }
    if (method === 'POST' && path === '/session') {
      return { value: { sessionId: SESSION, capabilities: { browserName: 'chrome' } } };
    }
    if (method === 'GET' && path === `/session/${SESSION}/window`) return { value: 'h-1' };
    if (method === 'POST' && path === `/session/${SESSION}/window/rect`) return { value: { width: 1280, height: 800 } };
    if (method === 'POST' && path === `/session/${SESSION}/execute/sync`) {
      const script = typeof body?.script === 'string' ? body.script : '';
      if (script.includes('scrollBy')) return { value: true };
      if (script.includes('__operonRefs') && script.includes('return ') && script.startsWith('return')) {
        return { value: { [ELEMENT_KEY]: 'el-1' } };
      }
      if (script.includes('not-interactable')) return { value: 'ok' };
      return { value: GOOD_SNAPSHOT };
    }
    if (method === 'DELETE' && path === `/session/${SESSION}`) return { value: null };
    return { value: null };
  };
}

async function withProvider(
  handler: DriverHandler,
  run: (context: {
    readonly provider: ReturnType<typeof createWebDriverBrowserProvider>;
    readonly harness: DriverHarness;
  }) => Promise<void>,
  options: { readonly timeoutMs?: number } = {},
): Promise<void> {
  const harness = await startDriver(handler);
  const provider = createWebDriverBrowserProvider({
    endpoint: harness.endpoint,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  try {
    await run({ provider, harness });
  } finally {
    await provider.dispose();
    await harness.close();
  }
}

function isBrowserError(code: string, message?: RegExp): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.equal(error instanceof BrowserError, true);
    const err = error as BrowserError;
    assert.equal(err.code, code);
    if (message !== undefined) assert.match(err.message, message);
    return true;
  };
}

test('WebDriver provider validates its options', () => {
  assert.throws(() => createWebDriverBrowserProvider(null as unknown as { endpoint: string }), /options must be an object/);
  assert.throws(() => createWebDriverBrowserProvider({ endpoint: '' }), /endpoint must be a non-empty string/);
  assert.throws(() => createWebDriverBrowserProvider({ endpoint: 42 as unknown as string }), /endpoint must be/);
  assert.throws(
    () => createWebDriverBrowserProvider({ endpoint: 'http://127.0.0.1:1', browserName: '' }),
    /browserName must be a non-empty string/,
  );
  assert.throws(
    () => createWebDriverBrowserProvider({
      endpoint: 'http://127.0.0.1:1',
      capabilities: [] as unknown as Record<string, unknown>,
    }),
    /capabilities must be a plain object/,
  );
  assert.throws(
    () => createWebDriverBrowserProvider({ endpoint: 'http://127.0.0.1:1', timeoutMs: 0 }),
    /timeoutMs must be a positive integer/,
  );
  assert.throws(
    () => createWebDriverBrowserProvider({ endpoint: 'http://127.0.0.1:1', timeoutMs: 1.5 }),
    /timeoutMs must be a positive integer/,
  );
  const provider = createWebDriverBrowserProvider({
    endpoint: 'http://127.0.0.1:1/',
    browserName: 'firefox',
    capabilities: { 'moz:firefoxOptions': { args: ['-headless'] } },
  });
  assert.equal(provider.contract, 'operon.browser.provider/1');
});

test('WebDriver provider rejects malformed sessions and window handles', async () => {
  const badSessions: readonly unknown[] = [
    null,
    { sessionId: 7, capabilities: {} },
    { sessionId: '', capabilities: {} },
    { sessionId: SESSION, capabilities: 'nope' },
  ];
  for (const value of badSessions) {
    await withProvider((method, path, body) => {
      if (method === 'POST' && path === '/session') return { value };
      return sessionRoutes()(method, path, body);
    }, async ({ provider }) => {
      await assert.rejects(provider.open(), isBrowserError(
        BROWSER_ERRORS.PROVIDER_FAILED,
        /session response is malformed/,
      ));
    });
  }
  await withProvider((method, path, body) => {
    if (method === 'GET' && path === `/session/${SESSION}/window`) return { value: 5 };
    return sessionRoutes()(method, path, body);
  }, async ({ provider }) => {
    await assert.rejects(provider.open(), isBrowserError(
      BROWSER_ERRORS.PROVIDER_FAILED,
      /current window handle is malformed/,
    ));
  });
});

test('WebDriver provider closes the session when window sizing fails', async () => {
  for (const deleteReply of [{ value: null }, { raw: 'not json' }]) {
    await withProvider((method, path, body) => {
      if (method === 'POST' && path === `/session/${SESSION}/window/rect`) {
        return { status: 500, value: { error: 'unknown error', message: 'rect failed' } };
      }
      if (method === 'DELETE' && path === `/session/${SESSION}`) return deleteReply;
      return sessionRoutes()(method, path, body);
    }, async ({ provider, harness }) => {
      await assert.rejects(provider.open({ viewport: { width: 800, height: 600 } }), isBrowserError(
        BROWSER_ERRORS.WEBDRIVER_ERROR,
        /rect failed/,
      ));
      assert.equal(harness.calls.some((call) => call.method === 'DELETE' && call.path === `/session/${SESSION}`), true);
      assert.deepEqual(
        harness.calls.find((call) => call.path === `/session/${SESSION}/window/rect`)?.body,
        { width: 800, height: 600 },
      );
    });
  }
});

test('WebDriver provider opens a session with browser capabilities and bounds', async () => {
  await withProvider(sessionRoutes(), async ({ provider, harness }) => {
    const session = await provider.open({ viewport: { width: 640, height: 480 }, maxNodes: 5, maxTextChars: 10 });
    assert.equal(typeof session.observe, 'function');
    const create = harness.calls.find((call) => call.method === 'POST' && call.path === '/session');
    assert.deepEqual(create?.body, { capabilities: { alwaysMatch: { browserName: 'chrome' } } });
    const rect = harness.calls.find((call) => call.path.endsWith('/window/rect'));
    assert.deepEqual(rect?.body, { width: 640, height: 480 });
    await session.close();
  });
  await withProvider(sessionRoutes(), async ({ harness }) => {
    const custom = createWebDriverBrowserProvider({
      endpoint: harness.endpoint,
      browserName: 'firefox',
      capabilities: { acceptInsecureCerts: true },
    });
    const session = await custom.open();
    const create = harness.calls.find((call) => call.method === 'POST' && call.path === '/session');
    assert.deepEqual(create?.body, {
      capabilities: { alwaysMatch: { browserName: 'firefox', acceptInsecureCerts: true } },
    });
    await session.close();
    await custom.dispose();
  });
});

test('WebDriver observations validate the snapshot and normalize bounds', async () => {
  const malformed: readonly unknown[] = [
    'text',
    { nodes: 'x', url: 'http://x', title: '', text: '', truncated: false },
    { nodes: [], url: 5, title: '', text: '', truncated: false },
    { nodes: [], url: 'http://x', title: 5, text: '', truncated: false },
    { nodes: [], url: 'http://x', title: '', text: 5, truncated: false },
    { nodes: [], url: 'http://x', title: '', text: '', truncated: 'no' },
    { nodes: [7], url: 'http://x', title: '', text: '', truncated: false },
    { nodes: [{ ref: '', depth: 0, role: 'button', name: 'x' }], url: 'http://x', title: '', text: '', truncated: false },
    { nodes: [{ ref: 'e1', depth: 1.5, role: 'button', name: 'x' }], url: 'http://x', title: '', text: '', truncated: false },
    { nodes: [{ ref: 'e1', depth: -1, role: 'button', name: 'x' }], url: 'http://x', title: '', text: '', truncated: false },
    { nodes: [{ ref: 'e1', depth: 0, role: '', name: 'x' }], url: 'http://x', title: '', text: '', truncated: false },
    { nodes: [{ ref: 'e1', depth: 0, role: 'button', name: 5 }], url: 'http://x', title: '', text: '', truncated: false },
    { nodes: [{ ref: 'e1', depth: 0, role: 'button', name: 'x', value: 5 }], url: 'http://x', title: '', text: '', truncated: false },
    { nodes: [{ ref: 'e1', depth: 0, role: 'button', name: 'x', disabled: 'yes' }], url: 'http://x', title: '', text: '', truncated: false },
  ];
  for (const snapshot of malformed) {
    await withProvider(sessionRoutes({
      'POST /execute/sync': () => ({ value: snapshot }),
    }), async ({ provider }) => {
      const session = await provider.open();
      await assert.rejects(
        session.observe(),
        isBrowserError(BROWSER_ERRORS.PROVIDER_FAILED, /snapshot/),
      );
    });
  }

  await withProvider(sessionRoutes({
    'POST /execute/sync': () => ({
      value: {
        nodes: [
          { ref: 'e1', depth: 0, role: 'button', name: 'One', value: null, disabled: null },
          { ref: 'e2', depth: 0, role: 'textbox', name: 'Two', value: 'v', disabled: true },
        ],
        url: '',
        title: 'T'.repeat(200),
        text: 'U'.repeat(50),
        truncated: false,
      },
    }),
  }), async ({ provider }) => {
    const session = await provider.open({ maxTextChars: 10 });
    const observation = await session.observe();
    assert.equal(observation.schema, BROWSER_SNAPSHOT_SCHEMA);
    assert.equal(observation.url, 'about:blank');
    assert.equal(observation.title.length, 160);
    assert.equal(observation.text.length, 10);
    assert.equal(observation.truncated, true);
    assert.equal(observation.nodes.length, 2);
    assert.equal(observation.nodes[0]?.value, undefined);
    assert.equal(observation.nodes[0]?.disabled, undefined);
    assert.equal(observation.nodes[1]?.value, 'v');
    assert.equal(observation.nodes[1]?.disabled, true);
    assert.equal(Object.isFrozen(observation), true);
    assert.equal(Object.isFrozen(observation.nodes), true);
    assert.equal(Object.isFrozen(observation.nodes[0]), true);
  });

  await withProvider(sessionRoutes({
    'POST /execute/sync': () => ({ value: { ...GOOD_SNAPSHOT, truncated: true } }),
  }), async ({ provider }) => {
    const session = await provider.open();
    const observation = await session.observe();
    assert.equal(observation.truncated, true);
    assert.equal(observation.url, 'http://example.test/page');
  });
});

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngBytes(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24);
  PNG_SIGNATURE.copy(bytes, 0);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

test('WebDriver screenshots validate base64, PNG shape and size', async () => {
  const invalid: readonly unknown[] = ['', 'not base64!!', 42, Buffer.from('hello').toString('base64')];
  for (const value of invalid) {
    await withProvider(sessionRoutes({
      [`GET /screenshot`]: () => ({ value }),
    }), async ({ provider }) => {
      const session = await provider.open();
      await assert.rejects(session.screenshot?.() ?? Promise.resolve(), isBrowserError(
        BROWSER_ERRORS.PROVIDER_FAILED,
      ));
    });
  }
  for (const bytes of [pngBytes(0, 10), pngBytes(10, 0)]) {
    await withProvider(sessionRoutes({
      [`GET /screenshot`]: () => ({ value: bytes.toString('base64') }),
    }), async ({ provider }) => {
      const session = await provider.open();
      await assert.rejects(session.screenshot?.() ?? Promise.resolve(), isBrowserError(
        BROWSER_ERRORS.PROVIDER_FAILED,
        /did not return a PNG image/,
      ));
    });
  }
  const oversized = Buffer.alloc(4 * 1024 * 1024 + 1);
  PNG_SIGNATURE.copy(oversized, 0);
  oversized.writeUInt32BE(64, 16);
  oversized.writeUInt32BE(64, 20);
  await withProvider(sessionRoutes({
    [`GET /screenshot`]: () => ({ value: oversized.toString('base64') }),
  }), async ({ provider }) => {
    const session = await provider.open();
    await assert.rejects(session.screenshot?.() ?? Promise.resolve(), isBrowserError(
      BROWSER_ERRORS.PROVIDER_FAILED,
      /screenshot exceeds/,
    ));
  });
  const png = pngBytes(640, 480);
  await withProvider(sessionRoutes({
    [`GET /screenshot`]: () => ({ value: png.toString('base64') }),
  }), async ({ provider }) => {
    const session = await provider.open();
    const shot = await session.screenshot?.();
    assert.equal(shot?.schema, BROWSER_SCREENSHOT_SCHEMA);
    assert.equal(shot?.mime, 'image/png');
    assert.equal(shot?.width, 640);
    assert.equal(shot?.height, 480);
    assert.equal(shot?.bytes, 24);
    assert.equal(shot?.data, png.toString('base64'));
  });
});

test('WebDriver actions map onto element, URL, key and scroll commands', async () => {
  let probeResult: unknown = 'ok';
  let elementResult: unknown = { [ELEMENT_KEY]: 'el-1' };
  const handler: DriverHandler = (method, path, body) => {
    if (method === 'POST' && path === `/session/${SESSION}/execute/sync`) {
      const script = typeof body?.script === 'string' ? body.script : '';
      if (script.includes('scrollBy')) return { value: true };
      if (script.startsWith('return ')) return { value: elementResult };
      if (script.includes('not-interactable')) return { value: probeResult };
      return { value: GOOD_SNAPSHOT };
    }
    if (method === 'POST' && path.startsWith(`/session/${SESSION}/element/`)) return { value: null };
    if (method === 'POST' && path === `/session/${SESSION}/url`) return { value: null };
    if (method === 'POST' && path === `/session/${SESSION}/back`) return { value: null };
    if (method === 'POST' && path === `/session/${SESSION}/actions`) return { value: null };
    return sessionRoutes()(method, path, body);
  };
  await withProvider(handler, async ({ provider, harness }) => {
    const session = await provider.open();
    await session.act({ kind: 'navigate', url: 'http://example.test/' });
    const navigations = harness.calls.filter((call) => call.path.endsWith('/url') && call.body?.url !== 'about:blank');
    assert.deepEqual(navigations[0]?.body, { url: 'http://example.test/' });

    await session.act({ kind: 'click', ref: 'e1' });
    assert.equal(harness.calls.some((call) => call.path === `/session/${SESSION}/element/el-1/click`), true);

    await session.act({ kind: 'type', ref: 'e2', text: 'hi' });
    const typed = harness.calls.find((call) => call.path === `/session/${SESSION}/element/el-1/value`);
    assert.deepEqual(typed?.body, { text: 'hi', value: ['h', 'i'] });

    await session.act({ kind: 'type', ref: 'e2' });
    const emptyTyped = harness.calls.filter((call) => call.path === `/session/${SESSION}/element/el-1/value`)[1];
    assert.deepEqual(emptyTyped?.body, { text: '', value: [] });

    await session.act({ kind: 'press', key: 'Enter' });
    const press = harness.calls.find((call) => call.path === `/session/${SESSION}/actions`);
    assert.deepEqual(press?.body, {
      actions: [{ type: 'key', id: 'keyboard', actions: [
        { type: 'keyDown', value: '\uE007' },
        { type: 'keyUp', value: '\uE007' },
      ] }],
    });

    const scrolls = (): typeof harness.calls => harness.calls.filter(
      (call) => call.path === `/session/${SESSION}/execute/sync` && call.body?.script === 'window.scrollBy(0, arguments[0]); return true;',
    );
    await session.act({ kind: 'scroll', direction: 'down' });
    assert.deepEqual(scrolls()[0]?.body?.args, [600]);
    await session.act({ kind: 'scroll', direction: 'up', amount: 250 });
    assert.deepEqual(scrolls()[1]?.body?.args, [-250]);

    await session.act({ kind: 'back' });
    assert.equal(harness.calls.some((call) => call.path === `/session/${SESSION}/back`), true);
    await session.close();
  });
});

test('WebDriver element references distinguish missing, stale and non-interactable targets', async () => {
  const cases: Array<{ readonly probe: unknown; readonly code: string; readonly message: RegExp }> = [
    { probe: 'missing', code: BROWSER_ERRORS.ELEMENT_MISSING, message: /not in the current page snapshot/ },
    { probe: 'stale', code: BROWSER_ERRORS.ELEMENT_MISSING, message: /not in the current page snapshot/ },
    { probe: 'not-interactable', code: BROWSER_ERRORS.NOT_INTERACTABLE, message: /not interactable/ },
    { probe: 'unexpected', code: BROWSER_ERRORS.PROVIDER_FAILED, message: /unexpected WebDriver element probe result/ },
  ];
  for (const entry of cases) {
    await withProvider(sessionRoutes({
      'POST /execute/sync': (body) => {
        const script = typeof body?.script === 'string' ? body.script : '';
        if (script.includes('not-interactable')) return { value: entry.probe };
        return { value: GOOD_SNAPSHOT };
      },
    }), async ({ provider }) => {
      const session = await provider.open();
      await assert.rejects(session.act({ kind: 'click', ref: 'e1' }), isBrowserError(entry.code, entry.message));
    });
  }
  for (const element of [{}, { [ELEMENT_KEY]: '' }, null]) {
    await withProvider(sessionRoutes({
      'POST /execute/sync': (body) => {
        const script = typeof body?.script === 'string' ? body.script : '';
        if (script.includes('not-interactable')) return { value: 'ok' };
        if (script.startsWith('return ')) return { value: element };
        return { value: GOOD_SNAPSHOT };
      },
    }), async ({ provider }) => {
      const session = await provider.open();
      await assert.rejects(session.act({ kind: 'click', ref: 'e1' }), isBrowserError(
        BROWSER_ERRORS.ELEMENT_MISSING,
        /no longer attached/,
      ));
    });
  }
  await withProvider(sessionRoutes({
    'POST /execute/sync': (body) => {
      const script = typeof body?.script === 'string' ? body.script : '';
      if (script.includes('not-interactable')) return { value: 'missing' };
      return { value: GOOD_SNAPSHOT };
    },
  }), async ({ provider, harness }) => {
    const session = await provider.open();
    await assert.rejects(session.act({ kind: 'click', ref: 'not-a-ref' }), isBrowserError(
      BROWSER_ERRORS.ELEMENT_MISSING,
    ));
    const probe = harness.calls.find((call) => call.method === 'POST' && call.path.endsWith('/execute/sync')
      && typeof call.body?.script === 'string' && call.body.script.includes('not-interactable'));
    assert.deepEqual(probe?.body?.args, [-1]);
  });
});

test('WebDriver tab actions open, switch and close tracked window handles', async () => {
  let handles = ['h-1'];
  let current = 'h-1';
  let nextWindow = 2;
  let malformedNew = false;
  const handler: DriverHandler = (method, path, body) => {
    if (method === 'GET' && path === `/session/${SESSION}/window`) return { value: current };
    if (method === 'POST' && path === `/session/${SESSION}/window`) {
      current = String(body?.handle);
      return { value: null };
    }
    if (method === 'POST' && path === `/session/${SESSION}/window/new`) {
      if (malformedNew) return { value: { type: 'tab' } };
      const handle = `h-${nextWindow}`;
      nextWindow += 1;
      handles = [...handles, handle];
      current = handle;
      return { value: { handle, type: 'tab' } };
    }
    if (method === 'DELETE' && path === `/session/${SESSION}/window`) {
      handles = handles.filter((handle) => handle !== current);
      current = handles[0] as string;
      return { value: handles.slice() };
    }
    return sessionRoutes()(method, path, body);
  };
  await withProvider(handler, async ({ provider, harness }) => {
    const session = await provider.open();
    await session.act({ kind: 'tab', op: 'open', url: 'http://example.test/two' });
    await session.act({ kind: 'tab', op: 'switch', index: 0 });
    assert.equal(current, 'h-1');
    await session.act({ kind: 'tab', op: 'switch', index: 1 });
    assert.equal(current, 'h-2');
    await session.act({ kind: 'tab', op: 'close', index: 0 });
    assert.equal(current, 'h-2');
    await session.act({ kind: 'tab', op: 'open', url: 'http://example.test/three' });
    assert.equal(current, 'h-3');
    await session.act({ kind: 'tab', op: 'close', index: 1 });
    assert.equal(current, 'h-2');
    await assert.rejects(session.act({ kind: 'tab', op: 'close', index: 0 }), isBrowserError(
      BROWSER_ERRORS.PROVIDER_FAILED,
      /cannot close the last remaining tab/,
    ));
    await assert.rejects(session.act({ kind: 'tab', op: 'switch', index: 9 }), isBrowserError(
      BROWSER_ERRORS.PROVIDER_FAILED,
      /tab index 9 does not exist; 1 tabs are open/,
    ));
    malformedNew = true;
    await assert.rejects(session.act({ kind: 'tab', op: 'open', url: 'http://example.test/' }), isBrowserError(
      BROWSER_ERRORS.PROVIDER_FAILED,
      /new window response is malformed/,
    ));
    assert.equal(harness.calls.some((call) => call.path === `/session/${SESSION}/window/new`), true);
    await session.close();
  });
});

test('WebDriver driver errors map onto browser refusal codes', async () => {
  const cases: Array<{ readonly value: unknown; readonly code: string; readonly message: RegExp }> = [
    { value: { error: 'no such element', message: 'gone' }, code: BROWSER_ERRORS.ELEMENT_MISSING, message: /gone/ },
    { value: { error: 'stale element reference', message: 'detached' }, code: BROWSER_ERRORS.ELEMENT_MISSING, message: /detached/ },
    { value: { error: 'element not interactable', message: 'covered' }, code: BROWSER_ERRORS.NOT_INTERACTABLE, message: /covered/ },
    { value: { error: 'element click intercepted', message: 'obscured' }, code: BROWSER_ERRORS.NOT_INTERACTABLE, message: /obscured/ },
    { value: { error: 'no such window', message: 'closed' }, code: BROWSER_ERRORS.SESSION_CLOSED, message: /closed/ },
    { value: { error: 'no such session', message: 'ended' }, code: BROWSER_ERRORS.SESSION_CLOSED, message: /ended/ },
    { value: { error: 'invalid session id', message: 'invalid' }, code: BROWSER_ERRORS.SESSION_CLOSED, message: /invalid/ },
    { value: { error: 'javascript error', message: 'boom' }, code: BROWSER_ERRORS.WEBDRIVER_ERROR, message: /boom/ },
    { value: { error: 'javascript error' }, code: BROWSER_ERRORS.WEBDRIVER_ERROR, message: /responded 500/ },
    { value: { error: '', message: '' }, code: BROWSER_ERRORS.WEBDRIVER_ERROR, message: /responded 500/ },
    { value: 'plain text', code: BROWSER_ERRORS.WEBDRIVER_ERROR, message: /responded 500/ },
  ];
  for (const entry of cases) {
    await withProvider(sessionRoutes({
      'POST /url': () => ({ status: 500, value: entry.value }),
    }), async ({ provider }) => {
      const session = await provider.open();
      await assert.rejects(session.act({ kind: 'navigate', url: 'http://example.test/' }), (error: unknown) => {
        assert.equal(error instanceof BrowserError, true);
        const err = error as BrowserError;
        assert.equal(err.code, entry.code);
        assert.match(err.message, entry.message);
        assert.equal(err.details.status, 500);
        return true;
      });
    });
  }
});

test('WebDriver transport and envelope failures are named', async () => {
  const badEnvelopes: readonly DriverReply[] = [
    { raw: 'not json' },
    { raw: '[]' },
    { raw: '{"ok":true}' },
  ];
  for (const reply of badEnvelopes) {
    await withProvider((method, path) => {
      if (method === 'POST' && path === '/session') return reply;
      return undefined;
    }, async ({ provider }) => {
      await assert.rejects(provider.open(), isBrowserError(BROWSER_ERRORS.PROVIDER_FAILED, /returned/));
    });
  }
  await withProvider(sessionRoutes({
    'POST /url': () => ({ status: 500, value: { error: 'javascript error', message: 'slow' }, delayMs: 200 }),
  }), async ({ provider }) => {
    const session = await provider.open();
    await assert.rejects(session.act({ kind: 'navigate', url: 'http://example.test/' }), isBrowserError(
      BROWSER_ERRORS.TIMEOUT,
      /timed out/,
    ));
  }, { timeoutMs: 50 });

  const unreachable = await startDriver(() => undefined);
  const endpoint = unreachable.endpoint;
  await unreachable.close();
  const provider = createWebDriverBrowserProvider({ endpoint });
  await assert.rejects(provider.open(), isBrowserError(BROWSER_ERRORS.CONNECT_FAILED, /failed/));
  await provider.dispose();
});

test('WebDriver sessions refuse work after close and dispose is idempotent', async () => {
  await withProvider(sessionRoutes(), async ({ provider, harness }) => {
    const session = await provider.open();
    await session.close();
    await session.close();
    await assert.rejects(session.observe(), isBrowserError(BROWSER_ERRORS.SESSION_CLOSED, /closed/));
    await assert.rejects(session.act({ kind: 'back' }), isBrowserError(BROWSER_ERRORS.SESSION_CLOSED, /closed/));
    await assert.rejects(session.screenshot?.() ?? Promise.resolve(), isBrowserError(
      BROWSER_ERRORS.SESSION_CLOSED,
      /closed/,
    ));
    await assert.rejects(
      session.act({ kind: 'eval' } as unknown as BrowserAction),
      isBrowserError(BROWSER_ERRORS.SESSION_CLOSED, /closed/),
    );
    const deletes = harness.calls.filter((call) => call.method === 'DELETE' && call.path === `/session/${SESSION}`);
    assert.equal(deletes.length, 1);
  });

  await withProvider(sessionRoutes(), async ({ provider }) => {
    const session = await provider.open();
    await assert.rejects(
      session.act({ kind: 'eval' } as unknown as BrowserAction),
      isBrowserError(BROWSER_ERRORS.ACTION_INVALID, /unsupported WebDriver action/),
    );
    await provider.dispose();
    await provider.dispose();
    await assert.rejects(provider.open(), isBrowserError(BROWSER_ERRORS.SESSION_CLOSED, /disposed/));
    await assert.rejects(session.observe(), isBrowserError(BROWSER_ERRORS.SESSION_CLOSED));
  });
});

test('WebDriver action validation still rejects unsupported kinds before the driver', async () => {
  await withProvider(sessionRoutes(), async ({ provider, harness }) => {
    const session: BrowserSession = await provider.open();
    const before = harness.calls.length;
    await assert.rejects(session.act({ kind: 'eval' } as unknown as BrowserAction), isBrowserError(
      BROWSER_ERRORS.ACTION_INVALID,
    ));
    assert.equal(harness.calls.length, before);
    await session.close();
  });
});
