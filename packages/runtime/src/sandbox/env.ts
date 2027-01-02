// Request-bound environment binding for sandbox runs.
//
// A request that names an environment names only a content address. The
// binding is resolved through a host-injected port, validated into a closed
// shape, and turned into an environment that cannot inherit host variables:
// PATH comes from the environment's own entries plus a fixed system list,
// HOME and TMPDIR point at a per-run scratch directory, and the executable is
// checked to sit inside the environment root or the fixed system directories.

import { isAbsolute, posix } from 'node:path';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';

export const ENV_SYSTEM_PATH_ENTRIES: readonly string[] = Object.freeze(['/usr/local/bin', '/usr/bin', '/bin']);

export const ENV_BINDING_LAYOUTS = Object.freeze(['node_modules', 'venv', 'conda', 'pipx', 'mixed'] as const);
export type EnvBindingLayout = (typeof ENV_BINDING_LAYOUTS)[number];

/** Variables a resolver may contribute; anything else is refused, `PATH` included. */
export const ENV_BINDING_VARS: readonly string[] = Object.freeze([
  'PYTHONNOUSERSITE', 'PYTHONDONTWRITEBYTECODE', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'LANG', 'TZ',
]);

export interface EnvBindingRuntimes {
  readonly node?: string | null;
  readonly python?: string | null;
}

export interface EnvBinding {
  readonly key: string;
  readonly root: string;
  readonly layout: EnvBindingLayout;
  readonly manifestDigest: string;
  readonly skillDigest: string;
  readonly pathEntries: readonly string[];
  readonly vars: Readonly<Record<string, string>>;
  readonly runtimes?: EnvBindingRuntimes;
}

/** Host port that maps a content address to a materialized environment. */
export interface EnvironmentResolver {
  resolve(key: string): EnvBinding | null;
}

const invalid = (message: string, details: Record<string, unknown> = {}): SandboxError =>
  new SandboxError(SANDBOX_ERRORS.ENV_INVALID, message, details);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function insideRoot(root: string, candidate: string): boolean {
  const relative = posix.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('../') && !isAbsolute(relative));
}

/**
 * Validate a resolver answer into the closed binding shape. Any malformed
 * field is a named refusal: a binding is never partially trusted.
 */
export function normalizeEnvBinding(value: unknown, expectedKey?: string): EnvBinding {
  if (!isRecord(value)) throw invalid('environment binding must be an object');
  const key = value.key;
  if (typeof key !== 'string' || key.length === 0) throw invalid('environment binding needs a key');
  if (expectedKey !== undefined && key !== expectedKey) {
    throw invalid('environment binding key does not match the request', { key, expectedKey });
  }
  const root = value.root;
  if (typeof root !== 'string' || !isAbsolute(root)) {
    throw invalid('environment binding root must be an absolute path', { key });
  }
  const normalizedRoot = posix.normalize(root);
  const layout = value.layout;
  if (typeof layout !== 'string' || !(ENV_BINDING_LAYOUTS as readonly string[]).includes(layout)) {
    throw invalid('environment binding layout is not a known layout', { key });
  }
  const manifestDigest = value.manifestDigest;
  if (typeof manifestDigest !== 'string' || manifestDigest.length === 0) {
    throw invalid('environment binding needs a manifestDigest', { key });
  }
  const skillDigest = value.skillDigest;
  if (typeof skillDigest !== 'string' || skillDigest.length === 0) {
    throw invalid('environment binding needs a skillDigest', { key });
  }
  if (!Array.isArray(value.pathEntries)) {
    throw invalid('environment binding pathEntries must be an array', { key });
  }
  const pathEntries: string[] = [];
  for (const entry of value.pathEntries) {
    if (typeof entry !== 'string' || !isAbsolute(entry)) {
      throw invalid('environment binding path entry must be an absolute path', { key });
    }
    const normalized = posix.normalize(entry);
    if (!insideRoot(normalizedRoot, normalized)) {
      throw invalid('environment binding path entry escapes the environment root', { key, entry });
    }
    pathEntries.push(normalized);
  }
  if (!isRecord(value.vars)) throw invalid('environment binding vars must be an object', { key });
  const vars: Record<string, string> = {};
  for (const [name, entry] of Object.entries(value.vars)) {
    if (!ENV_BINDING_VARS.includes(name)) {
      throw invalid(`environment binding variable ${name} is not allowed`, { key, variable: name });
    }
    if (typeof entry !== 'string') {
      throw invalid(`environment binding variable ${name} must be a string`, { key, variable: name });
    }
    if ((name === 'VIRTUAL_ENV' || name === 'CONDA_PREFIX') && !insideRoot(normalizedRoot, posix.normalize(entry))) {
      throw invalid(`environment binding variable ${name} must point inside the environment root`, { key, variable: name });
    }
    vars[name] = entry;
  }
  if (vars.VIRTUAL_ENV !== undefined && vars.CONDA_PREFIX !== undefined) {
    throw invalid('environment binding sets both VIRTUAL_ENV and CONDA_PREFIX', { key });
  }
  let runtimes: EnvBindingRuntimes | undefined;
  if (value.runtimes !== undefined) {
    if (!isRecord(value.runtimes)) throw invalid('environment binding runtimes must be an object', { key });
    for (const field of Object.keys(value.runtimes)) {
      if (field !== 'node' && field !== 'python') {
        throw invalid(`unknown environment binding runtime ${field}`, { key });
      }
      const version = value.runtimes[field];
      if (version !== null && version !== undefined && (typeof version !== 'string' || version.length === 0)) {
        throw invalid('environment binding runtime version must be a non-empty string or null', { key, runtime: field });
      }
    }
    runtimes = Object.freeze({
      node: (value.runtimes.node as string | null | undefined) ?? null,
      python: (value.runtimes.python as string | null | undefined) ?? null,
    });
  }
  return Object.freeze({
    key,
    root: normalizedRoot,
    layout: layout as EnvBindingLayout,
    manifestDigest,
    skillDigest,
    pathEntries: Object.freeze(pathEntries),
    vars: Object.freeze(vars),
    ...(runtimes === undefined ? {} : { runtimes }),
  });
}

/**
 * Resolve the environment a request asks for. A missing resolver, a malformed
 * answer or a skill digest disagreement fails closed; a request never falls
 * back to the host environment.
 */
export function resolveEnvBinding(
  request: unknown,
  resolver: EnvironmentResolver | null | undefined,
): EnvBinding {
  if (!isRecord(request)) throw invalid('environment binding needs a validated request');
  const environment = request.environment;
  if (!isRecord(environment) || typeof environment.key !== 'string' || environment.key.length === 0) {
    throw invalid('request does not name an environment');
  }
  if (resolver === null || resolver === undefined || typeof resolver !== 'object'
    || typeof resolver.resolve !== 'function') {
    throw invalid('an environment resolver is required to serve an environment-bound request');
  }
  let resolved: unknown;
  try {
    resolved = resolver.resolve(environment.key);
  } catch (error) {
    throw invalid(`environment resolver failed: ${(error as Error).message}`, { key: environment.key });
  }
  if (resolved === null || resolved === undefined) {
    throw new SandboxError(SANDBOX_ERRORS.ENV_MISSING, `environment ${environment.key} is not materialized`, {
      key: environment.key,
    });
  }
  const binding = normalizeEnvBinding(resolved, environment.key);
  if (typeof request.skillDigest === 'string' && request.skillDigest !== binding.skillDigest) {
    throw new SandboxError(SANDBOX_ERRORS.ENV_MISMATCH, 'environment skill digest does not match the request', {
      key: binding.key,
      requestSkillDigest: request.skillDigest,
      bindingSkillDigest: binding.skillDigest,
    });
  }
  return binding;
}

/**
 * Compose the environment for one sandbox run. The result holds no host
 * variable: `PATH` is the binding's entries followed by the fixed system list,
 * `HOME` and `TMPDIR` point at the per-run scratch directory, and the Python
 * hygiene variables are always set.
 */
export function buildEnvVars(binding: EnvBinding, scratch: string): Readonly<Record<string, string>> {
  if (!isRecord(binding) || typeof binding.root !== 'string') {
    throw invalid('buildEnvVars needs a normalized environment binding');
  }
  if (typeof scratch !== 'string' || scratch.length === 0 || !isAbsolute(scratch)) {
    throw invalid('buildEnvVars needs an absolute scratch directory', { scratch });
  }
  const path = [...binding.pathEntries, ...ENV_SYSTEM_PATH_ENTRIES].join(':');
  return Object.freeze({
    PATH: path,
    HOME: scratch,
    TMPDIR: scratch,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    ...binding.vars,
  });
}

/**
 * Resolve `argv0` and refuse any executable outside the environment root or
 * the fixed system directories. Bare names are resolved against the binding's
 * `PATH` entries (then the fixed system list) without touching the host path.
 */
export function assertExecutableInside(binding: EnvBinding, argv0: string): string {
  if (!isRecord(binding) || typeof binding.root !== 'string') {
    throw invalid('assertExecutableInside needs a normalized environment binding');
  }
  if (typeof argv0 !== 'string' || argv0.length === 0 || argv0.includes('\0') || argv0.includes('\\')) {
    throw invalid('executable name must be a non-empty string without control characters', { argv0 });
  }
  if (argv0.includes('/')) {
    if (!isAbsolute(argv0)) {
      throw new SandboxError(SANDBOX_ERRORS.ENV_EXEC_OUTSIDE, `relative executable ${argv0} is not allowed`, { argv0 });
    }
    const normalized = posix.normalize(argv0);
    if (strictlyInside(binding.root, normalized) || inSystemDirectory(normalized)) return normalized;
    throw new SandboxError(SANDBOX_ERRORS.ENV_EXEC_OUTSIDE, `executable ${argv0} resolves outside the environment`, {
      argv0, resolved: normalized,
    });
  }
  // Bare names resolve in PATH order; a name that collapses onto a directory
  // itself (`.` / `..`) is not an executable and is refused.
  const entries = [...binding.pathEntries, ...ENV_SYSTEM_PATH_ENTRIES];
  for (const entry of entries) {
    const candidate = posix.normalize(posix.join(entry, argv0));
    if (strictlyInside(entry, candidate) && (insideRoot(binding.root, candidate) || inSystemDirectory(candidate))) {
      return candidate;
    }
  }
  throw new SandboxError(SANDBOX_ERRORS.ENV_EXEC_OUTSIDE, `executable ${argv0} does not resolve inside the environment`, {
    argv0,
  });
}

function strictlyInside(directory: string, candidate: string): boolean {
  const relative = posix.relative(directory, candidate);
  return relative.length > 0 && relative !== '..' && !relative.startsWith('../') && !isAbsolute(relative);
}

function inSystemDirectory(candidate: string): boolean {
  return ENV_SYSTEM_PATH_ENTRIES.some((entry) => {
    const relative = posix.relative(entry, candidate);
    return relative.length > 0 && relative !== '..' && !relative.startsWith('../') && !isAbsolute(relative);
  });
}
