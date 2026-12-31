// Standing-process lifecycle around the gateway HTTP adapter.
//
// The stack above this module already speaks HTTP without a listener
// (`createGatewayServer`). This module owns the process-level contract a
// supervisor needs: resolve listen options from flags, environment and a JSON
// config file; announce readiness and shutdown as one JSON object per stdout
// line; drain on the first SIGTERM/SIGINT and force connections closed when the
// configured window elapses.

import { readFileSync } from 'node:fs';
import { normalizeCorsPolicy } from '@agentix-e/operon-specs';
import type { CorsPolicy } from '@agentix-e/operon-specs';
import { STREAM_ERRORS } from './stream.js';

const failConfig = (message: string): Error & { code: string } => Object.assign(new Error(message), { code: STREAM_ERRORS.CONFIG });

export const SERVE_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  shutdownTimeoutMs: 5000,
});

export const SERVE_SIGNALS = Object.freeze(['SIGTERM', 'SIGINT'] as const);

const TIMER_MAX = 2147483647;
const ENV_NAMES = Object.freeze({
  host: 'OPERON_SERVE_HOST',
  port: 'OPERON_SERVE_PORT',
  shutdownTimeoutMs: 'OPERON_SERVE_SHUTDOWN_TIMEOUT_MS',
  tlsKey: 'OPERON_SERVE_TLS_KEY',
  tlsCert: 'OPERON_SERVE_TLS_CERT',
  tlsCa: 'OPERON_SERVE_TLS_CA',
  corsOrigins: 'OPERON_SERVE_CORS_ORIGINS',
});

type FlagKey = 'host' | 'port' | 'shutdownTimeoutMs' | 'config' | 'tlsKey' | 'tlsCert' | 'tlsCa';
const FLAGS = new Map<string, FlagKey>([
  ['--host', 'host'],
  ['--port', 'port'],
  ['--shutdown-timeout-ms', 'shutdownTimeoutMs'],
  ['--config', 'config'],
  ['--tls-key', 'tlsKey'],
  ['--tls-cert', 'tlsCert'],
  ['--tls-ca', 'tlsCa'],
]);

export interface ParsedServeArgs {
  config: string | null;
  overrides: Readonly<Record<string, string>>;
}

export interface TlsPaths {
  key: string;
  cert: string;
  ca: string | null;
}

export interface LoadedTls {
  key: string;
  cert: string;
  ca: string | null;
}

export interface ServeOptions {
  host: string;
  port: number;
  shutdownTimeoutMs: number;
  tls: TlsPaths | null;
  cors: CorsPolicy | null;
}

export interface ServeServer {
  listen(): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void> | void;
  closeNow(): Promise<void> | void;
}

export interface ServeSignals {
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

export interface ServeStdout {
  write(chunk: string): unknown;
}

export interface StartServeInput {
  service?: unknown;
  server?: unknown;
  options?: unknown;
  signals?: unknown;
  stdout?: unknown;
}

export interface ServeRunning {
  service: string;
  address: { host: string; port: number; url: string };
  stopped: Promise<{ signal: string; forced: boolean }>;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Parse CLI arguments. `--flag value` and `--flag=value` are both accepted;
 * unknown flags, stray positionals and missing values are refused instead of
 * ignored. Numeric and host values are validated by `resolveServeOptions`.
 */
export function parseServeArgs(argv: unknown = []): ParsedServeArgs {
  if (!Array.isArray(argv)) throw failConfig('argv must be an array');
  let config: string | null = null;
  const overrides: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const raw: unknown = argv[index];
    if (typeof raw !== 'string') throw failConfig('each argument must be a string');
    const equals = raw.indexOf('=');
    const flag = equals === -1 ? raw : raw.slice(0, equals);
    const key = FLAGS.get(flag);
    if (key === undefined) throw failConfig(`unknown argument ${raw}`);
    let value: unknown;
    if (equals !== -1) {
      value = raw.slice(equals + 1);
    } else {
      value = argv[index + 1];
      if (typeof value === 'string') {
        if (value.startsWith('--')) value = undefined;
        else index += 1;
      }
    }
    if (typeof value !== 'string' || value === '') throw failConfig(`argument ${flag} needs a value`);
    if (key === 'config') config = value;
    else overrides[key] = value;
  }
  return Object.freeze({ config, overrides: Object.freeze(overrides) });
}

/** Read a JSON config file for serve options. The file must hold one object. */
export function loadServeConfig(path: unknown): Record<string, unknown> {
  if (typeof path !== 'string' || path.length === 0) {
    throw failConfig('config path must be a non-empty string');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw failConfig(`cannot read config ${path}: ${(error as Error).message}`);
  }
  if (!isObject(parsed)) throw failConfig(`config ${path} must be a JSON object`);
  return parsed;
}

function tlsSource(raw: { key?: unknown; cert?: unknown; ca?: unknown }, source: string): TlsPaths | undefined {
  if (raw.key === undefined && raw.cert === undefined && raw.ca === undefined) return undefined;
  if (!nonEmpty(raw.key) || !nonEmpty(raw.cert)) {
    throw failConfig(`tls from ${source} needs non-empty key and cert`);
  }
  if (raw.ca !== undefined && !nonEmpty(raw.ca)) {
    throw failConfig(`tls ca from ${source} must be a non-empty string`);
  }
  return Object.freeze({ key: raw.key, cert: raw.cert, ca: raw.ca ?? null });
}

/**
 * Read one CORS origin list from a config value or a comma-separated
 * environment string. `undefined` means the layer is silent; an empty string
 * means the same as silence; anything malformed is a refusal, never a
 * silently ignored layer.
 */
function corsSource(value: unknown, source: string): CorsPolicy | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const origins = value.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
    if (origins.length === 0) return undefined;
    try {
      return normalizeCorsPolicy({ origins }) ?? undefined;
    } catch (error) {
      throw failConfig(`cors from ${source}: ${(error as Error).message}`);
    }
  }
  try {
    return normalizeCorsPolicy(value) ?? undefined;
  } catch (error) {
    throw failConfig(`cors from ${source}: ${(error as Error).message}`);
  }
}

function fileTls(file: Record<string, unknown> | null): TlsPaths | undefined {
  if (file === null || file.tls === undefined) return undefined;
  if (!isObject(file.tls)) throw failConfig('tls in config file must be an object');
  return tlsSource(file.tls, 'config file');
}

/**
 * Read PEM files named by resolved TLS options. A non-null `ca` in the returned
 * material makes the listener require and verify client certificates.
 */
export function loadTlsMaterial(tls: unknown = null): LoadedTls | null {
  if (tls === null) return null;
  if (!isObject(tls)) throw failConfig('tls options must be an object or null');
  if (!nonEmpty(tls.key) || !nonEmpty(tls.cert)) {
    throw failConfig('tls options need non-empty key and cert paths');
  }
  if (tls.ca !== undefined && tls.ca !== null && !nonEmpty(tls.ca)) {
    throw failConfig('tls ca path must be a non-empty string or null');
  }
  const read = (filePath: string, role: string): string => {
    try {
      return readFileSync(filePath, 'utf8');
    } catch (error) {
      throw failConfig(`cannot read tls ${role} ${filePath}: ${(error as Error).message}`);
    }
  };
  const caPath = tls.ca;
  const ca = caPath ?? null;
  return Object.freeze({
    key: read(tls.key, 'key'),
    cert: read(tls.cert, 'cert'),
    ca: ca === null ? null : read(ca as string, 'ca'),
  });
}

function hostOption(value: unknown, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) {
    throw failConfig(`host from ${source} must be a non-empty string without whitespace`);
  }
  return value;
}

function integerOption(value: unknown, { name, source, min, max }: { name: string; source: string; min: number; max: number }): number | undefined {
  if (value === undefined) return undefined;
  let parsed: number;
  if (typeof value === 'number') parsed = value;
  else if (typeof value === 'string' && /^\d+$/.test(value)) parsed = Number(value);
  else throw failConfig(`${name} from ${source} must be an integer`);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw failConfig(`${name} from ${source} must be between ${min} and ${max}`);
  }
  return parsed;
}

/**
 * Resolve validated listen options. Precedence is flags over environment over
 * config file over defaults; each source is validated before the merge so an
 * invalid lower layer is a refusal rather than silently shadowed.
 */
export function resolveServeOptions(input: unknown = {}): ServeOptions {
  if (!isObject(input)) throw failConfig('serve options input must be an object');
  const overridesRaw = input.overrides ?? {};
  if (!isObject(overridesRaw)) throw failConfig('overrides must be an object');
  const envRaw = input.env ?? {};
  if (!isObject(envRaw)) throw failConfig('env must be an object');
  const fileRaw = input.file ?? null;
  if (fileRaw !== null && !isObject(fileRaw)) throw failConfig('config file must be a JSON object');
  const overrides = overridesRaw;
  const env = envRaw;
  const file = fileRaw;

  const host = hostOption(overrides.host, 'flags')
    ?? hostOption(env[ENV_NAMES.host], 'environment')
    ?? hostOption(file?.host, 'config file')
    ?? SERVE_DEFAULTS.host;
  const port = integerOption(overrides.port, { name: 'port', source: 'flags', min: 0, max: 65535 })
    ?? integerOption(env[ENV_NAMES.port], { name: 'port', source: 'environment', min: 0, max: 65535 })
    ?? integerOption(file?.port, { name: 'port', source: 'config file', min: 0, max: 65535 })
    ?? SERVE_DEFAULTS.port;
  const shutdownTimeoutMs = integerOption(overrides.shutdownTimeoutMs, {
    name: 'shutdownTimeoutMs', source: 'flags', min: 1, max: TIMER_MAX,
  })
    ?? integerOption(env[ENV_NAMES.shutdownTimeoutMs], {
      name: 'shutdownTimeoutMs', source: 'environment', min: 1, max: TIMER_MAX,
    })
    ?? integerOption(file?.shutdownTimeoutMs, {
      name: 'shutdownTimeoutMs', source: 'config file', min: 1, max: TIMER_MAX,
    })
    ?? SERVE_DEFAULTS.shutdownTimeoutMs;
  const tls = tlsSource({ key: overrides.tlsKey, cert: overrides.tlsCert, ca: overrides.tlsCa }, 'flags')
    ?? tlsSource({ key: env[ENV_NAMES.tlsKey], cert: env[ENV_NAMES.tlsCert], ca: env[ENV_NAMES.tlsCa] }, 'environment')
    ?? fileTls(file);
  const cors = corsSource(env[ENV_NAMES.corsOrigins], 'environment')
    ?? corsSource(file?.cors, 'config file')
    ?? null;

  return Object.freeze({ host, port, shutdownTimeoutMs, tls: tls ?? null, cors });
}

/**
 * Start a listener and supervise its shutdown.
 *
 * Resolves once the server is listening. Every observable event is one JSON
 * line on `stdout`: `listening` (with the bound address), `shutdown` (first
 * signal) and `closed` (drain finished, `forced` when the window elapsed and
 * `closeNow()` was needed). `stopped` resolves with `{ signal, forced }`.
 */
export async function startServe(input: StartServeInput = {}): Promise<ServeRunning> {
  const { service, server, options, signals = process, stdout = process.stdout } = input;
  if (typeof service !== 'string' || service.length === 0) {
    throw failConfig('serve needs a non-empty service name');
  }
  if (!isObject(server) || typeof server.listen !== 'function'
    || typeof server.close !== 'function' || typeof server.closeNow !== 'function') {
    throw failConfig('serve needs a server with listen, close and closeNow');
  }
  if (!isObject(options)) throw failConfig('serve needs resolved options');
  if (!isObject(signals) || typeof (signals as unknown as ServeSignals).on !== 'function' || typeof (signals as unknown as ServeSignals).off !== 'function') {
    throw failConfig('signals must be an event source with on and off');
  }
  if (!isObject(stdout) || typeof (stdout as unknown as ServeStdout).write !== 'function') throw failConfig('stdout must be writable');

  const srv = server as unknown as ServeServer;
  const opts = options as unknown as { host: string; port: number; shutdownTimeoutMs: number };
  const eventSource = signals as unknown as ServeSignals;
  const writer = stdout as unknown as ServeStdout;

  const emit = (event: Record<string, unknown>): void => {
    writer.write(`${JSON.stringify({ ok: true, service, ...event })}\n`);
  };
  const address = await srv.listen();
  emit({ event: 'listening', host: address.host, port: address.port, url: address.url });

  let resolveStopped!: (value: { signal: string; forced: boolean }) => void;
  const stopped = new Promise<{ signal: string; forced: boolean }>((resolve) => { resolveStopped = resolve; });
  const handlers = new Map<string, () => void>();
  let closing = false;

  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    emit({ event: 'shutdown', signal });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), opts.shutdownTimeoutMs);
    });
    const graceful: Promise<'closed'> = Promise.resolve()
      .then(() => srv.close())
      .then(() => 'closed');
    void Promise.race([graceful, timeout]).then(async (outcome) => {
      clearTimeout(timer);
      const forced = outcome === 'timeout';
      if (forced) await srv.closeNow();
      for (const [name, handler] of handlers) eventSource.off(name, handler);
      emit({ event: 'closed', signal, forced });
      resolveStopped(Object.freeze({ signal, forced }));
    });
  };

  for (const signal of SERVE_SIGNALS) {
    const handler = (): void => shutdown(signal);
    handlers.set(signal, handler);
    eventSource.on(signal, handler);
  }

  return Object.freeze({ service, address, stopped });
}
