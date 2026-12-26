// Headless browser process launcher.
//
// The browser runs as an independent process with an ephemeral debugging port
// and a private temporary profile. `launchBrowserProcess` waits for the
// DevTools listening line on stderr, returns the websocket endpoint, and owns
// cleanup: killing the process on close and removing a profile directory it
// created itself.

import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { BrowserViewport } from '@agentix-e/operon-specs';
import { BrowserError } from './errors.js';
import { BROWSER_ERRORS } from '@agentix-e/operon-specs';

export const BROWSER_BINARY_NAMES = Object.freeze([
  'chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable',
] as const);

/** Firefox binaries searched when a WebDriver Firefox session is requested. */
export const FIREFOX_BINARY_NAMES = Object.freeze([
  'firefox', 'firefox-esr',
] as const);

/** Microsoft Edge binaries searched when a WebDriver Edge session is requested. */
export const EDGE_BINARY_NAMES = Object.freeze([
  'microsoft-edge', 'microsoft-edge-stable',
] as const);

const DEVTOOLS_LISTENING = /DevTools listening on (ws:\/\/\S+)/;
const DEFAULT_LAUNCH_TIMEOUT_MS = 30000;
const DEFAULT_VIEWPORT: BrowserViewport = Object.freeze({ width: 1280, height: 800 });
const BROWSER_FLAGS = Object.freeze([
  '--headless=new',
  '--remote-debugging-port=0',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-extensions',
  '--disable-component-update',
  '--metrics-recording-only',
  '--mute-audio',
  '--hide-scrollbars',
  '--disable-dev-shm-usage',
]);

export interface FindBrowserOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly names?: readonly string[];
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function findExecutable(
  env: Readonly<Record<string, string | undefined>>,
  explicitVariable: string,
  names: readonly string[],
): string | null {
  const explicit = env[explicitVariable];
  if (typeof explicit === 'string' && explicit !== '' && isExecutableFile(explicit)) return explicit;
  const dirs = (env.PATH ?? '').split(delimiter);
  for (const name of names) {
    for (const dir of dirs) {
      if (dir === '') continue;
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Locate a browser executable: `OPERON_BROWSER_BIN` first (when it names an
 * executable file), then the known Chrome/Chromium names on `PATH`.
 */
export function findBrowserExecutable(options: FindBrowserOptions = {}): string | null {
  const env = options.env ?? process.env;
  return findExecutable(env, 'OPERON_BROWSER_BIN', options.names ?? BROWSER_BINARY_NAMES);
}

/**
 * W3C WebDriver driver binaries by `browserName`. A browser reached through
 * its driver needs neither CDP nor a remote debugging port.
 */
export const WEBDRIVER_DRIVER_NAMES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  chrome: Object.freeze(['chromedriver']),
  firefox: Object.freeze(['geckodriver']),
  safari: Object.freeze(['safaridriver']),
  edge: Object.freeze(['msedgedriver']),
});

export interface FindWebDriverOptions {
  readonly browser?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly names?: readonly string[];
}

/**
 * Locate a WebDriver driver executable: `OPERON_WEBDRIVER_BIN` first, then the
 * driver names registered for the browser on `PATH`.
 */
export function findWebDriverExecutable(options: FindWebDriverOptions = {}): string | null {
  const env = options.env ?? process.env;
  const browser = options.browser ?? 'chrome';
  const names = options.names ?? WEBDRIVER_DRIVER_NAMES[browser] ?? [];
  return findExecutable(env, 'OPERON_WEBDRIVER_BIN', names);
}

export interface BrowserArgsOptions {
  readonly userDataDir: string;
  readonly viewport?: BrowserViewport;
  readonly extraArgs?: readonly string[];
  readonly noSandbox?: boolean;
}

/** Deterministic headless Chromium argument list. */
export function browserArgs(options: BrowserArgsOptions): readonly string[] {
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  const args = [
    ...BROWSER_FLAGS,
    `--user-data-dir=${options.userDataDir}`,
    `--window-size=${viewport.width},${viewport.height}`,
    ...(options.noSandbox === true ? ['--no-sandbox'] : []),
    ...(options.extraArgs ?? []),
    'about:blank',
  ];
  return Object.freeze(args);
}

export interface BrowserLaunchOptions {
  readonly executable?: string;
  readonly userDataDir?: string;
  readonly viewport?: BrowserViewport;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly extraArgs?: readonly string[];
  readonly noSandbox?: boolean;
}

export interface LaunchedBrowser {
  readonly executable: string;
  readonly endpoint: string;
  readonly pid: number | undefined;
  readonly userDataDir: string;
  readonly args: readonly string[];
  close(): Promise<void>;
}

function defaultNoSandbox(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function waitForEndpoint(
  child: ChildProcess,
  timeoutMs: number,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let buffer = '';
    const stderr = child.stderr as NodeJS.ReadableStream;
    const timer = setTimeout(() => {
      cleanup();
      reject(new BrowserError(
        BROWSER_ERRORS.LAUNCH_TIMEOUT,
        `browser process did not report a debugging endpoint within ${timeoutMs} ms`,
      ));
    }, timeoutMs);
    const onData = (chunk: Buffer | string): void => {
      buffer += String(chunk);
      const match = DEVTOOLS_LISTENING.exec(buffer);
      if (match === null) return;
      cleanup();
      resolve(match[1] as string);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(new BrowserError(BROWSER_ERRORS.LAUNCH_FAILED, `browser process failed to start: ${error.message}`));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      const detail = buffer.trim();
      const tail = detail === '' ? '' : `: ${detail.slice(-500)}`;
      reject(new BrowserError(
        BROWSER_ERRORS.LAUNCH_FAILED,
        `browser process exited before listening (code ${String(code)}, signal ${String(signal)})${tail}`,
      ));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      stderr.off('data', onData);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    stderr.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  // The browser leads its own process group, so one group signal also ends
  // renderer, GPU and utility helpers before the profile directory is removed.
  process.kill(-pid, 'SIGKILL');
  await exited;
}

/**
 * Launch one headless Chromium process and resolve once it reports its
 * DevTools websocket endpoint.
 */
export async function launchBrowserProcess(options: BrowserLaunchOptions = {}): Promise<LaunchedBrowser> {
  const executable = options.executable ?? findBrowserExecutable({
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  if (executable === null) {
    throw new BrowserError(
      BROWSER_ERRORS.BINARY_NOT_FOUND,
      'no Chromium or Chrome executable found; set OPERON_BROWSER_BIN',
    );
  }
  if (!isExecutableFile(executable)) {
    throw new BrowserError(BROWSER_ERRORS.LAUNCH_FAILED, `browser executable ${executable} is not executable`);
  }
  const createdDir = options.userDataDir === undefined;
  const userDataDir = options.userDataDir ?? mkdtempSync(join(tmpdir(), 'operon-browser-'));
  if (!createdDir) mkdirSync(userDataDir, { recursive: true });
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  const args = browserArgs({
    userDataDir,
    viewport,
    ...(options.extraArgs === undefined ? {} : { extraArgs: options.extraArgs }),
    noSandbox: options.noSandbox ?? defaultNoSandbox(),
  });
  const environment = options.env ?? {};
  const child = spawn(executable, [...args], {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true,
    env: { ...process.env, ...environment },
  });
  let endpoint: string;
  try {
    endpoint = await waitForEndpoint(child, options.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS);
  } catch (error) {
    await stopChild(child);
    if (createdDir) rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    throw error;
  }
  let closed = false;
  return Object.freeze({
    executable,
    endpoint,
    pid: child.pid,
    userDataDir,
    args,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await stopChild(child);
      if (createdDir) rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  });
}

function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

export interface WebDriverLaunchOptions {
  readonly browser?: string;
  readonly executable?: string;
  /** Fixed driver port; omitted picks an ephemeral free port on 127.0.0.1. */
  readonly port?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly extraArgs?: readonly string[];
}

export interface LaunchedWebDriver {
  readonly executable: string;
  readonly endpoint: string;
  readonly port: number;
  readonly pid: number | undefined;
  readonly args: readonly string[];
  close(): Promise<void>;
}

async function driverReady(endpoint: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(`${endpoint}/status`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const payload = await response.json() as { value?: { ready?: unknown } };
    return payload.value?.ready === true;
  } catch {
    return false;
  }
}

/**
 * Start a W3C WebDriver driver process (chromedriver, geckodriver, ...) on an
 * ephemeral or fixed port and resolve once the driver reports ready. The
 * caller uses the endpoint with `createWebDriverBrowserProvider`; the driver
 * launches and owns the browser itself, so the browser does not need a
 * debugging port and any browser with a W3C driver is supported.
 */
export async function launchWebDriverProcess(
  options: WebDriverLaunchOptions = {},
): Promise<LaunchedWebDriver> {
  const browser = options.browser ?? 'chrome';
  const executable = options.executable ?? findWebDriverExecutable({
    browser,
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  if (executable === null) {
    throw new BrowserError(
      BROWSER_ERRORS.BINARY_NOT_FOUND,
      `no WebDriver driver for ${browser} found; set OPERON_WEBDRIVER_BIN`,
    );
  }
  if (!isExecutableFile(executable)) {
    throw new BrowserError(BROWSER_ERRORS.LAUNCH_FAILED, `WebDriver executable ${executable} is not executable`);
  }
  const port = options.port ?? await freePort();
  const endpoint = `http://127.0.0.1:${port}`;
  // chromedriver rejects a separate `--port N`; `--port=N` is accepted by
  // chromedriver, geckodriver, msedgedriver and safaridriver alike.
  const args = Object.freeze([`--port=${port}`, ...(options.extraArgs ?? [])]);
  const child = spawn(executable, [...args], {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true,
    env: { ...process.env, ...(options.env ?? {}) },
  });
  const timeoutMs = options.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  child.once('exit', () => { exited = true; });
  let stderrTail = '';
  (child.stderr as NodeJS.ReadableStream).on('data', (chunk: Buffer | string) => {
    stderrTail = `${stderrTail}${String(chunk)}`.slice(-500);
  });
  let ready = false;
  while (!ready && !exited && Date.now() < deadline) {
    ready = await driverReady(endpoint, Math.max(1, Math.min(500, deadline - Date.now())));
    if (!ready) await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
  }
  if (!ready) {
    // Capture the early-exit state before cleanup: stopping the child would
    // otherwise flip the flag and misreport a silent driver as an exit.
    const endedEarly = exited;
    await stopChild(child);
    const detail = stderrTail.trim() === '' ? '' : `: ${stderrTail.trim()}`;
    if (endedEarly) {
      throw new BrowserError(
        BROWSER_ERRORS.LAUNCH_FAILED,
        `WebDriver process exited before reporting ready${detail}`,
      );
    }
    throw new BrowserError(
      BROWSER_ERRORS.LAUNCH_TIMEOUT,
      `WebDriver process did not report ready within ${timeoutMs} ms${detail}`,
    );
  }
  let closed = false;
  return Object.freeze({
    executable,
    endpoint,
    port,
    pid: child.pid,
    args,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await stopChild(child);
    },
  });
}
