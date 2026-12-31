// A real headless Chromium driven over the DevTools protocol with Node's
// built-in WebSocket. No browser automation package is installed: the shell
// tests need a real DOM, real fetch and real keyboard events, and CI images
// ship Chrome. If no binary is present the test fails with a clear message
// instead of skipping.

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME_NAMES = ['google-chrome', 'chromium', 'chromium-browser', 'google-chrome-stable'];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function findChrome(): string {
  const candidates: string[] = [];
  if (process.env.CHROME_BIN) candidates.push(process.env.CHROME_BIN);
  candidates.push(...CHROME_NAMES);
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0 && /(Chrome|Chromium)/i.test(`${probe.stdout}${probe.stderr}`)) return bin;
  }
  throw new Error('browser tests need a Chromium/Chrome binary (set CHROME_BIN)');
}

export interface Browser {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeout?: number): Promise<T>;
  evaluate<T = Record<string, unknown>>(expression: string): Promise<T>;
  waitFor(expression: string, options?: { timeout?: number; interval?: number }): Promise<unknown>;
  pressKey(key: { key: string; code: string; windowsVirtualKeyCode: number }): Promise<void>;
  abort(reason: string): void;
  navigate(url: string): Promise<void>;
  axTree(): Promise<unknown[]>;
  close(): Promise<void>;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface CdpHandle {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeout?: number): Promise<T>;
  evaluate<T = Record<string, unknown>>(expression: string): Promise<T>;
  waitFor(expression: string, options?: { timeout?: number; interval?: number }): Promise<unknown>;
  pressKey(key: { key: string; code: string; windowsVirtualKeyCode: number }): Promise<void>;
  abort(reason: string): void;
  close(): void;
}

async function connectCdp(wsUrl: string): Promise<CdpHandle> {
  const socket = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('devtools WebSocket failed to open')), { once: true });
  });
  let nextId = 1;
  const pending = new Map<number, PendingCall>();

  function abort(reason: string): void {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    pending.clear();
  }

  socket.addEventListener('message', (event) => {
    const parsed: unknown = JSON.parse(String(event.data));
    const message = parsed as { id?: number; error?: { message?: string }; result?: unknown };
    if (!message.id || !pending.has(message.id)) return;
    const entry = pending.get(message.id)!;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(`CDP ${message.error.message}`));
    else entry.resolve(message.result);
  });
  // A dead browser must reject every in-flight call; a Promise that waits on a
  // closed socket is a hung test worker, not a slow assertion.
  socket.addEventListener('close', () => abort('devtools WebSocket closed'));
  socket.addEventListener('error', () => abort('devtools WebSocket error'));

  const send = <T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeout = 20000,
  ): Promise<T> => new Promise<T>((resolve, reject) => {
    const id = nextId;
    nextId += 1;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP ${method} timed out after ${timeout} ms`));
    }, timeout);
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });

  async function evaluate<T = Record<string, unknown>>(expression: string): Promise<T> {
    const result = await send<{
      exceptionDetails?: { exception?: { description?: string }; text?: string };
      result?: { value?: unknown };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      throw new Error(`page evaluation failed: ${detail}`);
    }
    return result.result?.value as T;
  }

  async function waitFor(
    expression: string,
    options: { timeout?: number; interval?: number } = {},
  ): Promise<unknown> {
    const { timeout = 10000, interval = 25 } = options;
    const deadline = Date.now() + timeout;
    let last: unknown = null;
    while (Date.now() < deadline) {
      try {
        last = await evaluate(expression);
        if (last) return last;
      } catch (error) {
        last = (error as Error).message;
      }
      await sleep(interval);
    }
    throw new Error(`timed out waiting for ${expression}; last=${JSON.stringify(last)}`);
  }

  async function pressKey(key: { key: string; code: string; windowsVirtualKeyCode: number }): Promise<void> {
    const { key: keyName, code, windowsVirtualKeyCode } = key;
    const base = { key: keyName, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode };
    await send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(keyName.length === 1 ? { text: keyName } : {}) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  return {
    send,
    evaluate,
    waitFor,
    pressKey,
    abort,
    close: () => socket.close(),
  };
}

export async function launchBrowser(): Promise<Browser> {
  const bin = findChrome();
  const profile = mkdtempSync(join(tmpdir(), 'operon-chrome-'));
  const child = spawn(bin, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let stderr = '';
  let endpoint: string;
  try {
    endpoint = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no DevTools endpoint from chrome: ${stderr}`)), 20000);
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]!);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`chrome exited before listening (${code}): ${stderr}`));
      });
    });

    const port = new URL(endpoint).port;
    let targetUrl: string | null = null;
    let lastTargetError: unknown = null;
    let exited = false;
    let exitDetail = '';
    child.once('exit', (code, signal) => {
      exited = true;
      exitDetail = `code=${code} signal=${signal}`;
    });

    // The DevTools banner is printed before the HTTP endpoint is necessarily
    // accepting connections, and a busy CI runner can take a moment to bind;
    // a transient connection refusal is retried until the deadline or exit.
    for (let attempt = 0; attempt < 200 && targetUrl === null; attempt += 1) {
      if (exited) throw new Error(`chrome exited before a page target (${exitDetail}): ${stderr}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
        const targets = await response.json() as { type?: string; webSocketDebuggerUrl?: string }[];
        const page = targets.find((target) => target.type === 'page');
        if (page?.webSocketDebuggerUrl) targetUrl = page.webSocketDebuggerUrl;
      } catch (error) {
        lastTargetError = error;
      }
      if (targetUrl === null) await sleep(25);
    }
    if (targetUrl === null) {
      throw new Error(`chrome exposed no page target${lastTargetError ? `: ${(lastTargetError as Error).message}` : ''}`);
    }

    const cdp = await connectCdp(targetUrl);
    const abandon = (reason: string): void => {
      cdp.abort(reason);
      cdp.close();
      try {
        child.kill('SIGKILL');
      } catch {
        // The browser may already be gone.
      }
      child.stderr.destroy();
      child.unref();
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // A temporary profile left behind is not a failure.
      }
    };
    try {
      child.once('exit', () => cdp.abort(`chrome exited (${exitDetail})`));
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Accessibility.enable');
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch (error) {
      abandon('browser setup failed');
      throw error;
    }

    return {
      ...cdp,
      async navigate(url: string): Promise<void> {
        await cdp.send('Page.navigate', { url });
      },
      /** Chromium's real accessibility tree for the page. */
      async axTree(): Promise<unknown[]> {
        const { nodes } = await cdp.send<{ nodes: unknown[] }>('Accessibility.getFullAXTree');
        return nodes;
      },
      async close(): Promise<void> {
        cdp.abort('browser closed by test');
        cdp.close();
        if (!exited) {
          const done = new Promise<void>((resolve) => child.once('exit', () => resolve()));
          child.kill('SIGKILL');
          await Promise.race([done, sleep(5000)]);
        }
        child.stderr.destroy();
        child.unref();
        try {
          rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // A temporary profile left behind is not a test failure; the profile
          // path is under the OS temporary directory.
        }
      },
    };
  } catch (error) {
    try {
      child.kill('SIGKILL');
    } catch {
      // The browser may already be gone.
    }
    child.stderr.destroy();
    child.unref();
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A temporary profile left behind is not a test failure.
    }
    throw error;
  }
}
