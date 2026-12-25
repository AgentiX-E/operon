// Headless browser process launcher.
//
// The browser runs as an independent process with an ephemeral debugging port
// and a private temporary profile. `launchBrowserProcess` waits for the
// DevTools listening line on stderr, returns the websocket endpoint, and owns
// cleanup: killing the process on close and removing a profile directory it
// created itself.

import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { BrowserViewport } from '@agentix-e/operon-specs';
import { BrowserError } from './errors.js';
import { BROWSER_ERRORS } from '@agentix-e/operon-specs';

export const BROWSER_BINARY_NAMES = Object.freeze([
  'chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable',
] as const);

const DEVTOOLS_LISTENING = /DevTools listening on (ws:\/\/\S+)/;
const DEFAULT_LAUNCH_TIMEOUT_MS = 15000;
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

/**
 * Locate a browser executable: `OPERON_BROWSER_BIN` first (when it names an
 * executable file), then the known Chrome/Chromium names on `PATH`.
 */
export function findBrowserExecutable(options: FindBrowserOptions = {}): string | null {
  const env = options.env ?? process.env;
  const names = options.names ?? BROWSER_BINARY_NAMES;
  const explicit = env.OPERON_BROWSER_BIN;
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
