// The example shell's session panel: a user loads a session, reads its turns
// and ordinal summary, appends a turn to the host ledger and recalls memory
// before the next turn. Every request names its session id explicitly and the
// panel renders only the ledger state the host answered.
//
// The socket, the page, the DOM and the envelope are real; sessions are served
// by the example host's session surface over a node session host and an
// in-process memory provider.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBrowser } from '../../../scripts/test-support/browser.ts';
import type { Browser } from '../../../scripts/test-support/browser.ts';
import { startShellServer } from './shell-harness.ts';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { ViewRegistry, LinkageBus } = __gateway;
import { createHost, createSessionSurfaceHost } from '@agentix-e/operon-example-host';

const shellIndex = 'examples/shell/index.html';

function buildHost(dir: string) {
  const host = createHost({
    dir,
    policies: [
      {
        id: 'select.operator',
        effect: 'permit',
        subject: { roles: ['operator'] },
        action: { names: ['view.select'] },
        resource: { types: ['view'] },
      },
    ],
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
    frames: [],
    dispatch: () => ({ performed: true }),
  });
  const boot = host.openSession({ sub: 'user-1', roles: ['operator'], tenant: 't1' });
  return { gateway: host.gateway, handle: boot.handle };
}

const readPanel = `(() => {
  const section = document.querySelector('[data-shell="session"]');
  if (section === null) return null;
  return {
    active: section.getAttribute('data-session-active'),
    appended: section.getAttribute('data-session-appended'),
    status: section.querySelector('[data-session-status]')?.textContent ?? '',
    defaultId: section.querySelector('[data-session-id]')?.value ?? '',
    turnsCount: section.querySelector('[data-session-turns-count]')?.textContent ?? '',
    pending: section.querySelector('[data-session-pending]')?.textContent ?? '',
    nextOrdinal: section.querySelector('[data-session-next-ordinal]')?.textContent ?? '',
    lastDigest: section.querySelector('[data-session-last-digest]')?.textContent ?? '',
    turns: [...section.querySelectorAll('[data-session-turn]')].map((row) => ({
      ordinal: row.getAttribute('data-ordinal'),
      role: row.getAttribute('data-role'),
      digest: (row.getAttribute('data-digest') ?? '').length,
      text: row.textContent,
    })),
    recallBefore: section.querySelector('[data-session-recall-out]')?.getAttribute('data-session-before-turn') ?? '',
    recallItems: section.querySelector('[data-session-recall-out]')?.getAttribute('data-session-recall-items') ?? '',
    recallScope: section.querySelector('[data-session-recall-out]')?.getAttribute('data-session-recall-scope') ?? '',
    recallText: section.querySelector('[data-session-recall-out]')?.textContent ?? '',
    alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
  };
})()`;

const obj = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

const recordingMemory = () => {
  const requests: Record<string, unknown>[] = [];
  const memory = {
    provider: {
      recall: async (request: Record<string, unknown>) => {
        requests.push(request);
        return { items: [{ id: 'm1' }, { id: 'm2' }], total: 2 };
      },
    },
  };
  return { memory, requests };
};

function guarded(
  build: (dir: string) => { gateway: unknown; handle: string },
  options: Record<string, unknown>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'operon-session-shell-'));
  const { gateway, handle } = build(dir);
  const surface = createSessionSurfaceHost(options as never);
  return {
    dir,
    gateway,
    handle,
    entries: async (request: { method?: string | undefined; path: string; query: Record<string, string>; body: unknown }) => {
      try {
        return await surface.handle(request);
      } catch (error) {
        const failure = error as { code?: string; message?: string };
        return { status: 400, body: { code: failure.code ?? 'E_HOST_INPUT', message: failure.message ?? 'refused' } };
      }
    },
  };
}

const setValue = (browser: Browser, selector: string, value: string): Promise<unknown> => browser.evaluate(`(() => {
  const input = document.querySelector(${JSON.stringify(selector)});
  input.value = ${JSON.stringify(value)};
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return input.value;
})()`);

const setSelect = (browser: Browser, selector: string, value: string): Promise<unknown> => browser.evaluate(`(() => {
  const select = document.querySelector(${JSON.stringify(selector)});
  select.value = ${JSON.stringify(value)};
  select.dispatchEvent(new Event('change', { bubbles: true }));
  return select.value;
})()`);

const click = (browser: Browser, selector: string): Promise<unknown> => browser.evaluate(
  `document.querySelector(${JSON.stringify(selector)}).click()`,
);

test('the session panel loads, appends, recalls and switches sessions by explicit id', { timeout: 60000 }, async () => {
  const { memory, requests } = recordingMemory();
  const { dir, gateway, handle, entries } = guarded(buildHost, { memory: memory as never });
  const server = await startShellServer({
    gateway: gateway as never,
    bootSession: handle,
    entries,
    sessionSurface: 'session-1',
    importSurface: false,
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-shell=\"session\"]') !== null");

    // The advertised session id drives the panel and its first load.
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Loaded session-1: 0 turn(s), next ordinal 0.'");
    const idle = obj(await browser.evaluate(readPanel));
    assert.equal(idle.active, 'session-1');
    assert.equal(idle.defaultId, 'session-1');
    assert.equal(idle.turnsCount, '0');
    assert.equal(idle.pending, '0');
    assert.equal(idle.nextOrdinal, '0');
    assert.equal(idle.lastDigest, '—');
    assert.deepEqual(idle.turns, []);
    assert.equal(idle.recallText, '');
    assert.equal(idle.alert, null);
    assert.ok(server.requests.some((row) => row.path === '/sessions/turns' && row.method === 'GET'));

    // An empty turn is refused on the spot without touching the host.
    const postsBefore = server.requests.filter((row) => row.path === '/sessions/turns' && row.method === 'POST').length;
    await click(browser, '[data-session-append]');
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Enter a turn before appending.'");
    assert.equal(server.requests.filter((row) => row.path === '/sessions/turns' && row.method === 'POST').length, postsBefore);

    // Appending a turn advances the ordinal and re-reads the host ledger.
    await setSelect(browser, '[data-session-role]', 'assistant');
    await setValue(browser, '[data-session-text]', 'first turn');
    await click(browser, '[data-session-append]');
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Appended turn 0 to session-1.'");
    const appended = obj(await browser.evaluate(readPanel));
    assert.equal(appended.appended, '0');
    assert.equal(appended.turnsCount, '1');
    assert.equal(appended.nextOrdinal, '1');
    assert.equal(String(appended.lastDigest).length, 64);
    assert.deepEqual(
      (appended.turns as Record<string, unknown>[]).map((row) => ({
        ordinal: row.ordinal, role: row.role, digest: row.digest, text: row.text,
      })),
      [{ ordinal: '0', role: 'assistant', digest: 64, text: '0. assistant: first turn' }],
    );
    const posted = server.requests.filter((row) => row.path === '/sessions/turns' && row.method === 'POST');
    assert.equal(posted.length, 1);
    assert.match(String(posted[0]?.headers['x-operon-session']), /./);

    // An empty query is refused on the spot too.
    await click(browser, '[data-session-recall]');
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Enter a query before recalling.'");
    assert.equal(requests.length, 0);

    // Recall asks the host before the next turn and renders its context.
    await setValue(browser, '[data-session-query]', 'what did we decide');
    await setSelect(browser, '[data-session-scope]', 'session');
    await click(browser, '[data-session-recall]');
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Recalled for session-1 before turn 1.'");
    const recalled = obj(await browser.evaluate(readPanel));
    assert.equal(recalled.recallBefore, '1');
    assert.equal(recalled.recallItems, '2');
    assert.equal(recalled.recallScope, 'session');
    assert.equal(recalled.recallText, 'Recall before turn 1 (session): 2 item(s)');
    assert.equal(requests.length, 1);
    const memoryRequest = obj(requests[0]);
    assert.equal(memoryRequest.query, 'what did we decide');
    assert.equal(obj(memoryRequest.context).beforeTurn, 1);
    assert.equal(obj(memoryRequest.context).scope, 'session');
    assert.equal(obj(memoryRequest.context).sessionId, 'session-1');

    // Switching the session id resets the view to the other ledger.
    await setValue(browser, '[data-session-id]', 'session-2');
    await click(browser, '[data-session-load]');
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Loaded session-2: 0 turn(s), next ordinal 0.'");
    const switched = obj(await browser.evaluate(readPanel));
    assert.equal(switched.active, 'session-2');
    assert.equal(switched.turnsCount, '0');
    assert.deepEqual(switched.turns, []);

    // Appending there starts at ordinal 0 again; session-1 keeps its turn.
    await setSelect(browser, '[data-session-role]', 'user');
    await setValue(browser, '[data-session-text]', 'other session');
    await click(browser, '[data-session-append]');
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Appended turn 0 to session-2.'");
    await setValue(browser, '[data-session-id]', 'session-1');
    await click(browser, '[data-session-load]');
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Loaded session-1: 1 turn(s), next ordinal 1.'");
    const back = obj(await browser.evaluate(readPanel));
    assert.equal(back.turnsCount, '1');
    assert.equal((back.turns as unknown[]).length, 1);

    // An invalid session id is refused in the browser before any request.
    const sessionRequestsBefore = server.requests.filter((row) => row.path.startsWith('/sessions/')).length;
    await setValue(browser, '[data-session-id]', 'bad id!');
    await click(browser, '[data-session-load]');
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Session refused: E_PLAYGROUND_SESSION'");
    assert.equal(server.requests.filter((row) => row.path.startsWith('/sessions/')).length, sessionRequestsBefore);
    assert.equal(obj(await browser.evaluate(readPanel)).alert, 'E_PLAYGROUND_SESSION');
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the session panel reports an unwired recall and a host refusal, and stays unmounted without the meta tag', { timeout: 60000 }, async () => {
  const { dir, gateway, handle, entries } = guarded(buildHost, {});
  const server = await startShellServer({
    gateway: gateway as never,
    bootSession: handle,
    entries,
    sessionSurface: 'session-1',
    importSurface: false,
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Loaded session-1: 0 turn(s), next ordinal 0.'");

    // Recall without a memory host is refused by name and leaves state intact.
    await setValue(browser, '[data-session-query]', 'anything');
    await click(browser, '[data-session-recall]');
    await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Recall refused: E_HOST_SESSION_UNWIRED'");
    const unwired = obj(await browser.evaluate(readPanel));
    assert.equal(unwired.recallText, '');
    assert.equal(unwired.alert, 'E_HOST_SESSION_UNWIRED');

    // A host refusal on append surfaces the host code without inventing a turn.
    const refusedEntries = async (request: { method?: string | undefined; path: string; query: Record<string, string>; body: unknown }) => {
      if (request.method === 'POST' && request.path === '/sessions/turns') {
        return { status: 400, body: { code: 'E_HOST_INPUT', message: 'turn text refused' } };
      }
      return entries(request);
    };
    await server.close();
    const second = await startShellServer({
      gateway: gateway as never,
      bootSession: handle,
      entries: refusedEntries,
      sessionSurface: 'session-1',
      importSurface: false,
    });
    try {
      await browser.navigate(`${second.url}/${shellIndex}`);
      await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Loaded session-1: 0 turn(s), next ordinal 0.'");
      await setSelect(browser, '[data-session-role]', 'user');
      await setValue(browser, '[data-session-text]', 'will be refused');
      await click(browser, '[data-session-append]');
      await browser.waitFor("document.querySelector('[data-session-status]')?.textContent === 'Turn refused: E_HOST_INPUT'");
      const refused = obj(await browser.evaluate(readPanel));
      assert.equal(refused.turnsCount, '0');
      assert.deepEqual(refused.turns, []);
      assert.equal(refused.alert, 'E_HOST_INPUT');
    } finally {
      await second.close();
    }

    // A page that does not advertise the session surface mounts no panel.
    const plain = await startShellServer({
      gateway: gateway as never,
      bootSession: handle,
      entries,
      importSurface: false,
    });
    try {
      await browser.navigate(`${plain.url}/${shellIndex}`);
      await browser.waitFor("document.querySelector('[data-shell=\"panel-bar\"]') !== null");
      assert.equal(await browser.evaluate("document.querySelector('[data-shell=\"session\"]') === null"), true);
    } finally {
      await plain.close();
    }
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
