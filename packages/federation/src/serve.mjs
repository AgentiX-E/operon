// Standing-process lifecycle around the federation site HTTP adapter.
//
// The site state machine already speaks synchronously without a listener.
// This module owns the process-level contract a supervisor needs for one data
// center site: resolve listen and site options from flags, environment and a
// JSON config file; announce readiness and shutdown as one JSON object per
// stdout line; drain on the first SIGTERM/SIGINT and force connections closed
// when the configured window elapses.

import { readFileSync } from 'node:fs';
import { FederationError, FEDERATION_ERRORS } from './errors.mjs';
import { SITE_ROLES } from './site.mjs';

export const SERVE_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  shutdownTimeoutMs: 5000,
  role: 'home',
  epoch: 1,
  file: null,
});

export const SERVE_SIGNALS = Object.freeze(['SIGTERM', 'SIGINT']);

const TIMER_MAX = 2147483647;
const EPOCH_MAX = Number.MAX_SAFE_INTEGER;
const ENV_NAMES = Object.freeze({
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
const FLAGS = new Map([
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

const configError = (message) => new FederationError(FEDERATION_ERRORS.CONFIG, message);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.length > 0;

/**
 * Parse CLI arguments. `--flag value` and `--flag=value` are both accepted;
 * unknown flags, stray positionals and missing values are refused instead of
 * ignored. Numeric and host values are validated by `resolveServeOptions`.
 */
export function parseServeArgs(argv = []) {
  if (!Array.isArray(argv)) throw configError('argv must be an array');
  let config = null;
  const overrides = {};
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (typeof raw !== 'string') throw configError('each argument must be a string');
    const equals = raw.indexOf('=');
    const flag = equals === -1 ? raw : raw.slice(0, equals);
    const key = FLAGS.get(flag);
    if (key === undefined) throw configError(`unknown argument ${raw}`);
    let value;
    if (equals !== -1) {
      value = raw.slice(equals + 1);
    } else {
      value = argv[index + 1];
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
export function loadServeConfig(path) {
  if (!nonEmpty(path)) throw configError('config path must be a non-empty string');
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw configError(`cannot read config ${path}: ${error.message}`);
  }
  if (!isObject(parsed)) throw configError(`config ${path} must be a JSON object`);
  return parsed;
}

function tlsSource(raw, source) {
  if (raw.key === undefined && raw.cert === undefined && raw.ca === undefined) return undefined;
  if (!nonEmpty(raw.key) || !nonEmpty(raw.cert)) {
    throw configError(`tls from ${source} needs non-empty key and cert`);
  }
  if (raw.ca !== undefined && !nonEmpty(raw.ca)) {
    throw configError(`tls ca from ${source} must be a non-empty string`);
  }
  return Object.freeze({ key: raw.key, cert: raw.cert, ca: raw.ca ?? null });
}

function fileTls(file) {
  if (file === null || file.tls === undefined) return undefined;
  if (!isObject(file.tls)) throw configError('tls in config file must be an object');
  return tlsSource(file.tls, 'config file');
}

/**
 * Read PEM files named by resolved TLS options. A non-null `ca` in the returned
 * material makes the listener require and verify client certificates.
 */
export function loadTlsMaterial(tls = null) {
  if (tls === null) return null;
  if (!isObject(tls)) throw configError('tls options must be an object or null');
  if (!nonEmpty(tls.key) || !nonEmpty(tls.cert)) {
    throw configError('tls options need non-empty key and cert paths');
  }
  if (tls.ca !== undefined && tls.ca !== null && !nonEmpty(tls.ca)) {
    throw configError('tls ca path must be a non-empty string or null');
  }
  const read = (filePath, role) => {
    try {
      return readFileSync(filePath, 'utf8');
    } catch (error) {
      throw configError(`cannot read tls ${role} ${filePath}: ${error.message}`);
    }
  };
  const ca = tls.ca ?? null;
  return Object.freeze({
    key: read(tls.key, 'key'),
    cert: read(tls.cert, 'cert'),
    ca: ca === null ? null : read(ca, 'ca'),
  });
}

function hostOption(value, source) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) {
    throw configError(`host from ${source} must be a non-empty string without whitespace`);
  }
  return value;
}

function fileOption(value, source) {
  if (value === undefined) return undefined;
  if (!nonEmpty(value)) throw configError(`file from ${source} must be a non-empty string`);
  return value;
}

function roleOption(value, source) {
  if (value === undefined) return undefined;
  if (!SITE_ROLES.includes(value)) {
    throw configError(`role from ${source} must be one of ${SITE_ROLES.join(', ')}`);
  }
  return value;
}

function integerOption(value, { name, source, min, max }) {
  if (value === undefined) return undefined;
  let parsed;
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
export function resolveServeOptions(input = {}) {
  if (!isObject(input)) throw configError('serve options input must be an object');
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
  const role = roleOption(overrides.role, 'flags')
    ?? roleOption(env[ENV_NAMES.role], 'environment')
    ?? roleOption(file?.role, 'config file')
    ?? SERVE_DEFAULTS.role;
  const epoch = integerOption(overrides.epoch, { name: 'epoch', source: 'flags', min: 1, max: EPOCH_MAX })
    ?? integerOption(env[ENV_NAMES.epoch], { name: 'epoch', source: 'environment', min: 1, max: EPOCH_MAX })
    ?? integerOption(file?.epoch, { name: 'epoch', source: 'config file', min: 1, max: EPOCH_MAX })
    ?? SERVE_DEFAULTS.epoch;
  const ledger = fileOption(overrides.file, 'flags')
    ?? fileOption(env[ENV_NAMES.file], 'environment')
    ?? fileOption(file?.file, 'config file')
    ?? SERVE_DEFAULTS.file;
  const tls = tlsSource({ key: overrides.tlsKey, cert: overrides.tlsCert, ca: overrides.tlsCa }, 'flags')
    ?? tlsSource({ key: env[ENV_NAMES.tlsKey], cert: env[ENV_NAMES.tlsCert], ca: env[ENV_NAMES.tlsCa] }, 'environment')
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
} = {}) {
  if (!nonEmpty(service)) {
    throw configError('serve needs a non-empty service name');
  }
  if (!isObject(server) || typeof server.listen !== 'function'
    || typeof server.close !== 'function' || typeof server.closeNow !== 'function') {
    throw configError('serve needs a server with listen, close and closeNow');
  }
  if (!isObject(options)) throw configError('serve needs resolved options');
  if (!signals || typeof signals.on !== 'function' || typeof signals.off !== 'function') {
    throw configError('signals must be an event source with on and off');
  }
  if (!stdout || typeof stdout.write !== 'function') throw configError('stdout must be writable');

  const emit = (event) => {
    stdout.write(`${JSON.stringify({ ok: true, service, ...event })}\n`);
  };
  const address = await server.listen();
  emit({ event: 'listening', host: address.host, port: address.port, url: address.url });

  let resolveStopped;
  const stopped = new Promise((resolve) => { resolveStopped = resolve; });
  const handlers = new Map();
  let closing = false;

  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    emit({ event: 'shutdown', signal });
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), options.shutdownTimeoutMs);
    });
    const graceful = Promise.resolve()
      .then(() => server.close())
      .then(() => 'closed');
    void Promise.race([graceful, timeout]).then(async (outcome) => {
      clearTimeout(timer);
      const forced = outcome === 'timeout';
      if (forced) await server.closeNow();
      for (const [name, handler] of handlers) signals.off(name, handler);
      emit({ event: 'closed', signal, forced });
      resolveStopped(Object.freeze({ signal, forced }));
    });
  };

  for (const signal of SERVE_SIGNALS) {
    const handler = () => shutdown(signal);
    handlers.set(signal, handler);
    signals.on(signal, handler);
  }

  return Object.freeze({ service, address, stopped });
}
