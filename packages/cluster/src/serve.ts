// Standing-process lifecycle around the cluster HTTP adapter.
//
// The stack above this module already speaks HTTP without a listener
// (`createClusterServer`). This module owns the process-level contract a
// supervisor needs: resolve listen options from flags, environment and a JSON
// config file; announce readiness and shutdown as one JSON object per stdout
// line; drain on the first SIGTERM/SIGINT and force connections closed when the
// configured window elapses.

import { readFileSync } from 'node:fs';
import { ClusterError, CLUSTER_ERRORS } from './errors.js';
import type {
  ClusterTlsMaterial, ResolveServeOptionsInput, ServeArgs, ServeOptions, ServeServer,
  ServeSignalSource, ServeStdout, StartedServe, StartServeInput, TlsPaths,
} from './types.js';

export const SERVE_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  shutdownTimeoutMs: 5000,
});

export const SERVE_SIGNALS: readonly string[] = Object.freeze(['SIGTERM', 'SIGINT']);

const TIMER_MAX = 2147483647;
const ENV_NAMES: Readonly<Record<string, string>> = Object.freeze({
  host: 'OPERON_SERVE_HOST',
  port: 'OPERON_SERVE_PORT',
  shutdownTimeoutMs: 'OPERON_SERVE_SHUTDOWN_TIMEOUT_MS',
  tlsKey: 'OPERON_SERVE_TLS_KEY',
  tlsCert: 'OPERON_SERVE_TLS_CERT',
  tlsCa: 'OPERON_SERVE_TLS_CA',
});
const FLAGS = new Map<string, string>([
  ['--host', 'host'],
  ['--port', 'port'],
  ['--shutdown-timeout-ms', 'shutdownTimeoutMs'],
  ['--config', 'config'],
  ['--tls-key', 'tlsKey'],
  ['--tls-cert', 'tlsCert'],
  ['--tls-ca', 'tlsCa'],
]);

const configError = (message: string): ClusterError => new ClusterError(CLUSTER_ERRORS.CONFIG, message);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Parse CLI arguments. `--flag value` and `--flag=value` are both accepted;
 * unknown flags, stray positionals and missing values are refused instead of
 * ignored. Numeric and host values are validated by `resolveServeOptions`.
 */
export function parseServeArgs(argv: unknown = []): ServeArgs {
  if (!Array.isArray(argv)) throw configError('argv must be an array');
  const args = argv as unknown[];
  let config: string | null = null;
  const overrides: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index];
    if (typeof raw !== 'string') throw configError('each argument must be a string');
    const equals = raw.indexOf('=');
    const flag = equals === -1 ? raw : raw.slice(0, equals);
    const key = FLAGS.get(flag);
    if (key === undefined) throw configError(`unknown argument ${raw}`);
    let value: string | undefined;
    if (equals !== -1) {
      value = raw.slice(equals + 1);
    } else {
      value = args[index + 1] as string | undefined;
      if (typeof value === 'string') {
        if (value.startsWith('--')) value = undefined;
        else index += 1;
      }
    }
    if (typeof value !== 'string' || value === '') throw configError(`argument ${flag} needs a value`);
    if (key === 'config') config = value;
    else overrides[key] = value;
  }
  return Object.freeze({ config, overrides: Object.freeze(overrides) });
}

/** Read a JSON config file for serve options. The file must hold one object. */
export function loadServeConfig(path: string): Record<string, unknown> {
  if (typeof path !== 'string' || path.length === 0) {
    throw configError('config path must be a non-empty string');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw configError(`cannot read config ${path}: ${(error as Error).message}`);
  }
  if (!isObject(parsed)) throw configError(`config ${path} must be a JSON object`);
  return parsed;
}

function tlsSource(raw: Record<string, unknown>, source: string): TlsPaths | undefined {
  if (raw.key === undefined && raw.cert === undefined && raw.ca === undefined) return undefined;
  if (!nonEmpty(raw.key) || !nonEmpty(raw.cert)) {
    throw configError(`tls from ${source} needs non-empty key and cert`);
  }
  if (raw.ca !== undefined && !nonEmpty(raw.ca)) {
    throw configError(`tls ca from ${source} must be a non-empty string`);
  }
  return Object.freeze({
    key: raw.key,
    cert: raw.cert,
    ca: (raw.ca as string | null | undefined) ?? null,
  });
}

function fileTls(file: Record<string, unknown> | null): TlsPaths | undefined {
  if (file === null || file.tls === undefined) return undefined;
  if (!isObject(file.tls)) throw configError('tls in config file must be an object');
  return tlsSource(file.tls, 'config file');
}

/**
 * Read PEM files named by resolved TLS options. A non-null `ca` in the returned
 * material makes the listener require and verify client certificates.
 */
export function loadTlsMaterial(tls: unknown = null): ClusterTlsMaterial | null {
  if (tls === null) return null;
  if (!isObject(tls)) throw configError('tls options must be an object or null');
  if (!nonEmpty(tls.key) || !nonEmpty(tls.cert)) {
    throw configError('tls options need non-empty key and cert paths');
  }
  if (tls.ca !== undefined && tls.ca !== null && !nonEmpty(tls.ca)) {
    throw configError('tls ca path must be a non-empty string or null');
  }
  const read = (filePath: string, role: string): string => {
    try {
      return readFileSync(filePath, 'utf8');
    } catch (error) {
      throw configError(`cannot read tls ${role} ${filePath}: ${(error as Error).message}`);
    }
  };
  const ca = (tls.ca as string | null | undefined) ?? null;
  return Object.freeze({
    key: read(tls.key, 'key'),
    cert: read(tls.cert, 'cert'),
    ca: ca === null ? null : read(ca, 'ca'),
  });
}

function hostOption(value: unknown, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) {
    throw configError(`host from ${source} must be a non-empty string without whitespace`);
  }
  return value;
}

interface IntegerOptionSpec {
  readonly name: string;
  readonly source: string;
  readonly min: number;
  readonly max: number;
}

function integerOption(value: unknown, { name, source, min, max }: IntegerOptionSpec): number | undefined {
  if (value === undefined) return undefined;
  let parsed: number;
  if (typeof value === 'number') parsed = value;
  else if (typeof value === 'string' && /^\d+$/.test(value)) parsed = Number(value);
  else throw configError(`${name} from ${source} must be an integer`);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw configError(`${name} from ${source} must be between ${min} and ${max}`);
  }
  return parsed;
}

/**
 * Resolve validated listen options. Precedence is flags over environment over
 * config file over defaults; each source is validated before the merge so an
 * invalid lower layer is a refusal rather than silently shadowed.
 */
export function resolveServeOptions(input: ResolveServeOptionsInput = {}): ServeOptions {
  const rawInput: unknown = input;
  if (!isObject(rawInput)) throw configError('serve options input must be an object');
  const overridesSource = rawInput.overrides === undefined ? {} : rawInput.overrides;
  const envSource = rawInput.env === undefined ? {} : rawInput.env;
  const fileSource = rawInput.file === undefined ? null : rawInput.file;
  if (!isObject(overridesSource)) throw configError('overrides must be an object');
  if (!isObject(envSource)) throw configError('env must be an object');
  if (fileSource !== null && !isObject(fileSource)) throw configError('config file must be a JSON object');
  const overrides = overridesSource;
  const env = envSource;
  const file = fileSource;

  const host = hostOption(overrides.host, 'flags')
    ?? hostOption(env[ENV_NAMES.host!], 'environment')
    ?? hostOption(file?.host, 'config file')
    ?? SERVE_DEFAULTS.host;
  const port = integerOption(overrides.port, { name: 'port', source: 'flags', min: 0, max: 65535 })
    ?? integerOption(env[ENV_NAMES.port!], { name: 'port', source: 'environment', min: 0, max: 65535 })
    ?? integerOption(file?.port, { name: 'port', source: 'config file', min: 0, max: 65535 })
    ?? SERVE_DEFAULTS.port;
  const shutdownTimeoutMs = integerOption(overrides.shutdownTimeoutMs, {
    name: 'shutdownTimeoutMs', source: 'flags', min: 1, max: TIMER_MAX,
  })
    ?? integerOption(env[ENV_NAMES.shutdownTimeoutMs!], {
      name: 'shutdownTimeoutMs', source: 'environment', min: 1, max: TIMER_MAX,
    })
    ?? integerOption(file?.shutdownTimeoutMs, {
      name: 'shutdownTimeoutMs', source: 'config file', min: 1, max: TIMER_MAX,
    })
    ?? SERVE_DEFAULTS.shutdownTimeoutMs;
  const tls = tlsSource({ key: overrides.tlsKey, cert: overrides.tlsCert, ca: overrides.tlsCa }, 'flags')
    ?? tlsSource({ key: env[ENV_NAMES.tlsKey!], cert: env[ENV_NAMES.tlsCert!], ca: env[ENV_NAMES.tlsCa!] }, 'environment')
    ?? fileTls(file);

  return Object.freeze({ host, port, shutdownTimeoutMs, tls: tls ?? null });
}

/**
 * Start a listener and supervise its shutdown.
 *
 * Resolves once the server is listening. Every observable event is one JSON
 * line on `stdout`: `listening` (with the bound address), `shutdown` (first
 * signal) and `closed` (drain finished, `forced` when the window elapsed and
 * `closeNow()` was needed). `stopped` resolves with `{ signal, forced }`.
 */
export async function startServe({
  service, server, options, signals = process, stdout = process.stdout,
}: StartServeInput = {}): Promise<StartedServe> {
  if (typeof service !== 'string' || service.length === 0) {
    throw configError('serve needs a non-empty service name');
  }
  if (!isObject(server) || typeof server.listen !== 'function'
    || typeof server.close !== 'function' || typeof server.closeNow !== 'function') {
    throw configError('serve needs a server with listen, close and closeNow');
  }
  if (!isObject(options)) throw configError('serve needs resolved options');
  const signalSource = signals as { on?: unknown; off?: unknown } | null | undefined;
  if (!signalSource || typeof signalSource.on !== 'function' || typeof signalSource.off !== 'function') {
    throw configError('signals must be an event source with on and off');
  }
  const out = stdout as { write?: unknown } | null | undefined;
  if (!out || typeof out.write !== 'function') throw configError('stdout must be writable');

  const serveServer = server as unknown as ServeServer;
  const resolved = options as unknown as ServeOptions;
  const sources = signalSource as unknown as ServeSignalSource;
  const writer = out as unknown as ServeStdout;

  const emit = (event: Record<string, unknown>): void => {
    writer.write(`${JSON.stringify({ ok: true, service, ...event })}\n`);
  };
  const address = await serveServer.listen();
  emit({ event: 'listening', host: address.host, port: address.port, url: address.url });

  let resolveStopped!: (value: { signal: string; forced: boolean }) => void;
  const stopped = new Promise<{ signal: string; forced: boolean }>((resolve) => { resolveStopped = resolve; });
  const handlers = new Map<string, () => void>();
  let closing = false;

  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    emit({ event: 'shutdown', signal });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), resolved.shutdownTimeoutMs);
    });
    const graceful = Promise.resolve()
      .then(() => serveServer.close())
      .then(() => 'closed' as const);
    void Promise.race([graceful, timeout]).then(async (outcome) => {
      clearTimeout(timer!);
      const forced = outcome === 'timeout';
      if (forced) await serveServer.closeNow();
      for (const [name, handler] of handlers) sources.off(name, handler);
      emit({ event: 'closed', signal, forced });
      resolveStopped(Object.freeze({ signal, forced }));
    });
  };

  for (const signal of SERVE_SIGNALS) {
    const handler = (): void => shutdown(signal);
    handlers.set(signal, handler);
    sources.on(signal, handler);
  }

  return Object.freeze({ service, address, stopped });
}
