// Standing-process lifecycle around the federation site HTTP adapter.
//
// The site state machine already speaks synchronously without a listener.
// This module owns the process-level contract a supervisor needs for one data
// center site: resolve listen and site options from flags, environment and a
// JSON config file; announce readiness and shutdown as one JSON object per
// stdout line; drain on the first SIGTERM/SIGINT and force connections closed
// when the configured window elapses.

import { readFileSync } from 'node:fs';
import { FederationError, FEDERATION_ERRORS } from './errors.js';
import { SITE_ROLES } from './site.js';
import type {
  BoundAddress, FederationTlsMaterial, ResolveServeOptionsInput, ServeArgs, ServeOptions,
  ServeServer, ServeSignalSource, ServeStdout, ServeTlsPaths, SiteRole, StartServeInput, StartedServe, ServeStopped,
} from './types.js';

export const SERVE_DEFAULTS: Readonly<{
  host: string; port: number; shutdownTimeoutMs: number; role: SiteRole; epoch: number; file: string | null;
}> = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  shutdownTimeoutMs: 5000,
  role: 'home',
  epoch: 1,
  file: null,
});

export const SERVE_SIGNALS = Object.freeze(['SIGTERM', 'SIGINT'] as const);

const TIMER_MAX = 2147483647;
const EPOCH_MAX = Number.MAX_SAFE_INTEGER;
interface EnvNames {
  readonly host: string;
  readonly port: string;
  readonly shutdownTimeoutMs: string;
  readonly role: string;
  readonly epoch: string;
  readonly file: string;
  readonly tlsKey: string;
  readonly tlsCert: string;
  readonly tlsCa: string;
}
const ENV_NAMES: EnvNames = Object.freeze({
  host: 'OPERON_SERVE_HOST',
  port: 'OPERON_SERVE_PORT',
  shutdownTimeoutMs: 'OPERON_SERVE_SHUTDOWN_TIMEOUT_MS',
  role: 'OPERON_SERVE_ROLE',
  epoch: 'OPERON_SERVE_EPOCH',
  file: 'OPERON_SERVE_FILE',
  tlsKey: 'OPERON_SERVE_TLS_KEY',
  tlsCert: 'OPERON_SERVE_TLS_CERT',
  tlsCa: 'OPERON_SERVE_TLS_CA',
});
const FLAGS = new Map<string, string>([
  ['--host', 'host'],
  ['--port', 'port'],
  ['--shutdown-timeout-ms', 'shutdownTimeoutMs'],
  ['--role', 'role'],
  ['--epoch', 'epoch'],
  ['--file', 'file'],
  ['--config', 'config'],
  ['--tls-key', 'tlsKey'],
  ['--tls-cert', 'tlsCert'],
  ['--tls-ca', 'tlsCa'],
]);

const configError = (message: string): FederationError => new FederationError(FEDERATION_ERRORS.CONFIG, message);
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isRole = (value: unknown): value is SiteRole => SITE_ROLES.includes(value as SiteRole);

/**
 * Parse CLI arguments. `--flag value` and `--flag=value` are both accepted;
 * unknown flags, stray positionals and missing values are refused instead of
 * ignored. Numeric and host values are validated by `resolveServeOptions`.
 */
export function parseServeArgs(argv: readonly string[] = []): ServeArgs {
  const rawArgv: unknown = argv;
  if (!Array.isArray(rawArgv)) throw configError('argv must be an array');
  let config: string | null = null;
  const overrides: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const raw: unknown = argv[index];
    if (typeof raw !== 'string') throw configError('each argument must be a string');
    const equals = raw.indexOf('=');
    const flag = equals === -1 ? raw : raw.slice(0, equals);
    const key = FLAGS.get(flag);
    if (key === undefined) throw configError(`unknown argument ${raw}`);
    let value: string | undefined;
    if (equals !== -1) {
      value = raw.slice(equals + 1);
    } else {
      const next: unknown = argv[index + 1];
      if (typeof next === 'string') {
        if (next.startsWith('--')) value = undefined;
        else {
          value = next;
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
    throw configError(`cannot read config ${path}: ${(error as Error).message}`);
  }
  if (!isObject(parsed)) throw configError(`config ${path} must be a JSON object`);
  return parsed;
}

function tlsSource(raw: Record<string, unknown>, source: string): Readonly<ServeTlsPaths> | undefined {
  if (raw.key === undefined && raw.cert === undefined && raw.ca === undefined) return undefined;
  const { key, cert, ca } = raw;
  if (!nonEmpty(key) || !nonEmpty(cert)) {
    throw configError(`tls from ${source} needs non-empty key and cert`);
  }
  if (ca !== undefined && !nonEmpty(ca)) {
    throw configError(`tls ca from ${source} must be a non-empty string`);
  }
  return Object.freeze({ key, cert, ca: (ca as string | undefined) ?? null });
}

function fileTls(file: Record<string, unknown> | null): Readonly<ServeTlsPaths> | undefined {
  if (file === null || file.tls === undefined) return undefined;
  if (!isObject(file.tls)) throw configError('tls in config file must be an object');
  return tlsSource(file.tls, 'config file');
}

/**
 * Read PEM files named by resolved TLS options. A non-null `ca` in the returned
 * material makes the listener require and verify client certificates.
 */
export function loadTlsMaterial(tls: Partial<ServeTlsPaths> | null = null): FederationTlsMaterial | null {
  if (tls === null) return null;
  const raw: unknown = tls;
  if (!isObject(raw)) throw configError('tls options must be an object or null');
  const { key: keyPath, cert: certPath, ca: caPath } = raw;
  if (!nonEmpty(keyPath) || !nonEmpty(certPath)) {
    throw configError('tls options need non-empty key and cert paths');
  }
  if (caPath !== undefined && caPath !== null && !nonEmpty(caPath)) {
    throw configError('tls ca path must be a non-empty string or null');
  }
  const read = (filePath: string, role: string): string => {
    try {
      return readFileSync(filePath, 'utf8');
    } catch (error) {
      throw configError(`cannot read tls ${role} ${filePath}: ${(error as Error).message}`);
    }
  };
  const ca = (caPath as string | null | undefined) ?? null;
  return Object.freeze({
    key: read(keyPath, 'key'),
    cert: read(certPath, 'cert'),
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

function fileOption(value: unknown, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (!nonEmpty(value)) throw configError(`file from ${source} must be a non-empty string`);
  return value;
}

function roleOption(value: unknown, source: string): SiteRole | undefined {
  if (value === undefined) return undefined;
  if (!isRole(value)) {
    throw configError(`role from ${source} must be one of ${SITE_ROLES.join(', ')}`);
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
 * Resolve validated listen, site and TLS options. Precedence is flags over
 * environment over config file over defaults; each source is validated before
 * the merge so an invalid lower layer is a refusal rather than silently
 * shadowed.
 */
export function resolveServeOptions(input: ResolveServeOptionsInput = {}): ServeOptions {
  const rawInput: unknown = input;
  if (!isObject(rawInput)) throw configError('serve options input must be an object');
  const overridesValue = rawInput.overrides === undefined ? {} : rawInput.overrides;
  const envValue = rawInput.env === undefined ? {} : rawInput.env;
  const fileValue = rawInput.file === undefined ? null : rawInput.file;
  if (!isObject(overridesValue)) throw configError('overrides must be an object');
  if (!isObject(envValue)) throw configError('env must be an object');
  let file: Record<string, unknown> | null = null;
  if (fileValue !== null) {
    if (!isObject(fileValue)) throw configError('config file must be a JSON object');
    file = fileValue;
  }

  const host = hostOption(overridesValue.host, 'flags')
    ?? hostOption(envValue[ENV_NAMES.host], 'environment')
    ?? hostOption(file?.host, 'config file')
    ?? SERVE_DEFAULTS.host;
  const port = integerOption(overridesValue.port, { name: 'port', source: 'flags', min: 0, max: 65535 })
    ?? integerOption(envValue[ENV_NAMES.port], { name: 'port', source: 'environment', min: 0, max: 65535 })
    ?? integerOption(file?.port, { name: 'port', source: 'config file', min: 0, max: 65535 })
    ?? SERVE_DEFAULTS.port;
  const shutdownTimeoutMs = integerOption(overridesValue.shutdownTimeoutMs, {
    name: 'shutdownTimeoutMs', source: 'flags', min: 1, max: TIMER_MAX,
  })
    ?? integerOption(envValue[ENV_NAMES.shutdownTimeoutMs], {
      name: 'shutdownTimeoutMs', source: 'environment', min: 1, max: TIMER_MAX,
    })
    ?? integerOption(file?.shutdownTimeoutMs, {
      name: 'shutdownTimeoutMs', source: 'config file', min: 1, max: TIMER_MAX,
    })
    ?? SERVE_DEFAULTS.shutdownTimeoutMs;
  const role = roleOption(overridesValue.role, 'flags')
    ?? roleOption(envValue[ENV_NAMES.role], 'environment')
    ?? roleOption(file?.role, 'config file')
    ?? SERVE_DEFAULTS.role;
  const epoch = integerOption(overridesValue.epoch, { name: 'epoch', source: 'flags', min: 1, max: EPOCH_MAX })
    ?? integerOption(envValue[ENV_NAMES.epoch], { name: 'epoch', source: 'environment', min: 1, max: EPOCH_MAX })
    ?? integerOption(file?.epoch, { name: 'epoch', source: 'config file', min: 1, max: EPOCH_MAX })
    ?? SERVE_DEFAULTS.epoch;
  const ledger = fileOption(overridesValue.file, 'flags')
    ?? fileOption(envValue[ENV_NAMES.file], 'environment')
    ?? fileOption(file?.file, 'config file')
    ?? SERVE_DEFAULTS.file;
  const tls = tlsSource({ key: overridesValue.tlsKey, cert: overridesValue.tlsCert, ca: overridesValue.tlsCa }, 'flags')
    ?? tlsSource({ key: envValue[ENV_NAMES.tlsKey], cert: envValue[ENV_NAMES.tlsCert], ca: envValue[ENV_NAMES.tlsCa] }, 'environment')
    ?? fileTls(file);

  return Object.freeze({ host, port, shutdownTimeoutMs, role, epoch, file: ledger, tls: tls ?? null });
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
  if (!nonEmpty(service)) {
    throw configError('serve needs a non-empty service name');
  }
  const rawServer: unknown = server;
  if (!isObject(rawServer) || typeof rawServer.listen !== 'function'
    || typeof rawServer.close !== 'function' || typeof rawServer.closeNow !== 'function') {
    throw configError('serve needs a server with listen, close and closeNow');
  }
  const rawOptions: unknown = options;
  if (!isObject(rawOptions)) throw configError('serve needs resolved options');
  const signalSource: unknown = signals;
  if (!isObject(signalSource) || typeof signalSource.on !== 'function' || typeof signalSource.off !== 'function') {
    throw configError('signals must be an event source with on and off');
  }
  const rawStdout: unknown = stdout;
  if (!isObject(rawStdout) || typeof rawStdout.write !== 'function') throw configError('stdout must be writable');

  const serveServer = rawServer as unknown as ServeServer;
  const resolved = rawOptions as unknown as Pick<ServeOptions, 'shutdownTimeoutMs'>;
  const sources = signalSource as unknown as ServeSignalSource;
  const writer = rawStdout as unknown as ServeStdout;

  const emit = (event: Record<string, unknown>): void => {
    writer.write(`${JSON.stringify({ ok: true, service, ...event })}\n`);
  };
  const address: BoundAddress = await serveServer.listen();
  emit({ event: 'listening', host: address.host, port: address.port, url: address.url });

  let resolveStopped!: (value: ServeStopped) => void;
  const stopped = new Promise<ServeStopped>((resolve) => { resolveStopped = resolve; });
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
    const graceful: Promise<'closed'> = Promise.resolve()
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

  return Object.freeze({ service: service!, address, stopped });
}
