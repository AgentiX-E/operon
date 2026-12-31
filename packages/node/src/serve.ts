// Standing-process lifecycle around the node HTTP adapter.
//
// The storage port already speaks asynchronously without a listener. This
// module owns the process-level contract a supervisor needs for a single
// node: resolve listen and journal options from flags, environment and a JSON
// config file; announce readiness and shutdown as one JSON object per stdout
// line; drain on the first SIGTERM/SIGINT and force connections closed when
// the configured window elapses.

import { readFileSync } from 'node:fs';
import { normalizeCorsPolicy } from '@agentix-e/operon-specs';
import type { CorsPolicy } from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from './errors.js';
import type { NodeHttpServer, NodeTlsMaterial, ServeArgs, ServeOptions } from './types.js';

export const SERVE_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  shutdownTimeoutMs: 5000,
  file: null,
});

export const SERVE_SIGNALS = Object.freeze(['SIGTERM', 'SIGINT']);

const TIMER_MAX = 2147483647;
const ENV_NAMES = Object.freeze({
  host: 'OPERON_SERVE_HOST',
  port: 'OPERON_SERVE_PORT',
  shutdownTimeoutMs: 'OPERON_SERVE_SHUTDOWN_TIMEOUT_MS',
  file: 'OPERON_SERVE_FILE',
  tlsKey: 'OPERON_SERVE_TLS_KEY',
  tlsCert: 'OPERON_SERVE_TLS_CERT',
  tlsCa: 'OPERON_SERVE_TLS_CA',
  corsOrigins: 'OPERON_SERVE_CORS_ORIGINS',
});
const FLAGS = new Map([
  ['--host', 'host'],
  ['--port', 'port'],
  ['--shutdown-timeout-ms', 'shutdownTimeoutMs'],
  ['--file', 'file'],
  ['--config', 'config'],
  ['--tls-key', 'tlsKey'],
  ['--tls-cert', 'tlsCert'],
  ['--tls-ca', 'tlsCa'],
]);

interface TlsSourceInput {
  readonly key?: unknown;
  readonly cert?: unknown;
  readonly ca?: unknown;
}

interface TlsOptionsInput {
  readonly key?: unknown;
  readonly cert?: unknown;
  readonly ca?: unknown;
}

interface IntegerOptionSpec {
  readonly name: string;
  readonly source: string;
  readonly min: number;
  readonly max: number;
}

interface ResolveServeInput {
  readonly overrides?: Readonly<Record<string, unknown>> | undefined;
  readonly env?: Readonly<Record<string, unknown>> | undefined;
  readonly file?: Readonly<Record<string, unknown>> | null | undefined;
}

interface ServeSignalSource {
  on(signal: string, handler: () => void): unknown;
  off(signal: string, handler: () => void): unknown;
}

interface ServeStdout {
  write(chunk: string): unknown;
}

interface StartServeInput {
  readonly service?: string;
  readonly server?: Pick<NodeHttpServer, 'listen' | 'close' | 'closeNow'>;
  readonly options?: ServeOptions;
  readonly signals?: ServeSignalSource | undefined;
  readonly stdout?: ServeStdout | undefined;
}

interface StoppedResult {
  readonly signal: string;
  readonly forced: boolean;
}

interface ServeAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

interface ServedProcess {
  readonly service: string;
  readonly address: ServeAddress;
  readonly stopped: Promise<StoppedResult>;
}

const configError = (message: string): NodeError => new NodeError(NODE_ERRORS.CONFIG, message);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isServer = (value: unknown): value is Pick<NodeHttpServer, 'listen' | 'close' | 'closeNow'> =>
  isObject(value) && typeof value.listen === 'function'
  && typeof value.close === 'function' && typeof value.closeNow === 'function';

/**
 * Parse CLI arguments. `--flag value` and `--flag=value` are both accepted;
 * unknown flags, stray positionals and missing values are refused instead of
 * ignored. Numeric and host values are validated by `resolveServeOptions`.
 */
export function parseServeArgs(argv: readonly string[] = []): ServeArgs {
  if (!Array.isArray(argv)) throw configError('argv must be an array');
  let config: string | null = null;
  const overrides: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (typeof raw !== 'string') throw configError('each argument must be a string');
    const equals = raw.indexOf('=');
    const flag = equals === -1 ? raw : raw.slice(0, equals);
    const key = FLAGS.get(flag);
    if (key === undefined) throw configError(`unknown argument ${raw}`);
    let value: string | undefined;
    if (equals !== -1) {
      value = raw.slice(equals + 1);
    } else {
      const candidate = argv[index + 1];
      if (typeof candidate === 'string') {
        if (candidate.startsWith('--')) value = undefined;
        else {
          value = candidate;
          index += 1;
        }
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
  if (!nonEmpty(path)) throw configError('config path must be a non-empty string');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const message = (error as Error).message;
    throw configError(`cannot read config ${path}: ${message}`);
  }
  if (!isObject(parsed)) throw configError(`config ${path} must be a JSON object`);
  return parsed;
}

function tlsSource(raw: TlsSourceInput, source: string): NodeTlsMaterial | undefined {
  if (raw.key === undefined && raw.cert === undefined && raw.ca === undefined) return undefined;
  const { key, cert, ca } = raw;
  if (!nonEmpty(key) || !nonEmpty(cert)) {
    throw configError(`tls from ${source} needs non-empty key and cert`);
  }
  if (ca !== undefined && !nonEmpty(ca)) {
    throw configError(`tls ca from ${source} must be a non-empty string`);
  }
  return Object.freeze({ key, cert, ca: ca ?? null });
}

function fileTls(file: Readonly<Record<string, unknown>> | null): NodeTlsMaterial | undefined {
  if (file === null || file.tls === undefined) return undefined;
  if (!isObject(file.tls)) throw configError('tls in config file must be an object');
  return tlsSource(file.tls, 'config file');
}

/**
 * Read PEM files named by resolved TLS options. A non-null `ca` in the returned
 * material makes the listener require and verify client certificates.
 */
export function loadTlsMaterial(tls: TlsOptionsInput | null = null): NodeTlsMaterial | null {
  if (tls === null) return null;
  if (!isObject(tls)) throw configError('tls options must be an object or null');
  const { key, cert, ca } = tls;
  if (!nonEmpty(key) || !nonEmpty(cert)) {
    throw configError('tls options need non-empty key and cert paths');
  }
  let caPath: string | null = null;
  if (ca !== undefined && ca !== null) {
    if (!nonEmpty(ca)) {
      throw configError('tls ca path must be a non-empty string or null');
    }
    caPath = ca;
  }
  const read = (filePath: string, role: string): string => {
    try {
      return readFileSync(filePath, 'utf8');
    } catch (error) {
      const message = (error as Error).message;
      throw configError(`cannot read tls ${role} ${filePath}: ${message}`);
    }
  };
  return Object.freeze({
    key: read(key, 'key'),
    cert: read(cert, 'cert'),
    ca: caPath === null ? null : read(caPath, 'ca'),
  });
}

function hostOption(value: unknown, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) {
    throw configError(`host from ${source} must be a non-empty string without whitespace`);
  }
  return value;
}

function fileOption(value: unknown, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (!nonEmpty(value)) throw configError(`file from ${source} must be a non-empty string`);
  return value;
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
 * Read one CORS origin list from a config value or a comma-separated
 * environment string. `undefined` or an empty string is silence; anything
 * malformed is a refusal, never a silently ignored layer.
 */
function corsSource(value: unknown, source: string): CorsPolicy | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const origins = value.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
    if (origins.length === 0) return undefined;
    try {
      return normalizeCorsPolicy({ origins }) ?? undefined;
    } catch (error) {
      throw configError(`cors from ${source}: ${(error as Error).message}`);
    }
  }
  try {
    return normalizeCorsPolicy(value) ?? undefined;
  } catch (error) {
    throw configError(`cors from ${source}: ${(error as Error).message}`);
  }
}

/**
 * Resolve validated listen, journal and TLS options. Precedence is flags over
 * environment over config file over defaults; each source is validated before
 * the merge so an invalid lower layer is a refusal rather than silently
 * shadowed.
 */
export function resolveServeOptions(input: ResolveServeInput = {}): ServeOptions {
  const rawInput: unknown = input;
  if (!isObject(rawInput)) throw configError('serve options input must be an object');
  const { overrides = {}, env = {}, file = null } = input;
  if (!isObject(overrides)) throw configError('overrides must be an object');
  if (!isObject(env)) throw configError('env must be an object');
  if (file !== null && !isObject(file)) throw configError('config file must be a JSON object');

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
  const journal = fileOption(overrides.file, 'flags')
    ?? fileOption(env[ENV_NAMES.file], 'environment')
    ?? fileOption(file?.file, 'config file')
    ?? SERVE_DEFAULTS.file;
  const tls = tlsSource({ key: overrides.tlsKey, cert: overrides.tlsCert, ca: overrides.tlsCa }, 'flags')
    ?? tlsSource({ key: env[ENV_NAMES.tlsKey], cert: env[ENV_NAMES.tlsCert], ca: env[ENV_NAMES.tlsCa] }, 'environment')
    ?? fileTls(file);
  const cors = corsSource(env[ENV_NAMES.corsOrigins], 'environment')
    ?? corsSource(file?.cors, 'config file')
    ?? null;

  return Object.freeze({ host, port, shutdownTimeoutMs, file: journal, tls: tls ?? null, cors });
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
}: StartServeInput = {}): Promise<ServedProcess> {
  if (!nonEmpty(service)) {
    throw configError('serve needs a non-empty service name');
  }
  if (!isServer(server)) {
    throw configError('serve needs a server with listen, close and closeNow');
  }
  if (!isObject(options)) throw configError('serve needs resolved options');
  if (!signals || typeof signals.on !== 'function' || typeof signals.off !== 'function') {
    throw configError('signals must be an event source with on and off');
  }
  if (!stdout || typeof stdout.write !== 'function') throw configError('stdout must be writable');

  const emit = (event: Record<string, unknown>): void => {
    stdout.write(`${JSON.stringify({ ok: true, service, ...event })}\n`);
  };
  const address = await server.listen();
  emit({ event: 'listening', host: address.host, port: address.port, url: address.url });

  let resolveStopped: ((value: StoppedResult) => void) | undefined;
  const stopped = new Promise<StoppedResult>((resolve) => { resolveStopped = resolve; });
  const handlers = new Map<string, () => void>();
  let closing = false;

  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    emit({ event: 'shutdown', signal });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), options.shutdownTimeoutMs);
    });
    const graceful = Promise.resolve()
      .then(() => server.close())
      .then(() => 'closed');
    void Promise.race([graceful, timeout]).then(async (outcome) => {
      if (timer !== null) clearTimeout(timer);
      const forced = outcome === 'timeout';
      if (forced) await server.closeNow();
      for (const [name, handler] of handlers) signals.off(name, handler);
      emit({ event: 'closed', signal, forced });
      resolveStopped!(Object.freeze({ signal, forced }));
    });
  };

  for (const signal of SERVE_SIGNALS) {
    const handler = () => shutdown(signal);
    handlers.set(signal, handler);
    signals.on(signal, handler);
  }

  return Object.freeze({ service, address, stopped });
}
