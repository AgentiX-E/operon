// Open Workflow Specification `run` task process backends.
//
// Shell and script processes execute on the host through child processes;
// container processes execute through a Docker-compatible engine using
// dockerode, which is imported lazily so hosts that never run containers do
// not load the client and deployment never requires an Operon image or chart.
// Every backend sits behind the OwsProcessRuntime port, so a host can
// substitute its own engine or isolate execution.
//
// A shell or script child never inherits the host environment: it receives
// only the variables named by the runtime's env policy (default `PATH`,
// `LANG`, `TZ`) plus the workflow's declared `environment`, with a private
// temporary `HOME` and `TMPDIR` that is removed once the child exits. A
// container receives the declared environment only, and a bind mount of a
// protected host path must be read-only.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type Dockerode from 'dockerode';
import { WORKFLOW_ERRORS, WorkflowError } from './errors.js';

export interface OwsProcessResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface OwsShellInvocation {
  readonly command: string;
  readonly arguments: readonly string[];
  readonly stdin: string | null;
  readonly directory: string | null;
  readonly environment: Readonly<Record<string, string>>;
}

export type OwsScriptLanguage = 'js' | 'python';

export interface OwsScriptInvocation {
  readonly language: OwsScriptLanguage;
  readonly code: string;
  readonly stdin: string | null;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly environment: Readonly<Record<string, string>>;
}

export type OwsPullPolicy = 'ifNotPresent' | 'always' | 'never';

export type OwsContainerCleanup = 'always' | 'never' | 'eventually';

/**
 * A bind mount target: a host path with an optional `:ro` / `:rw` suffix, or
 * an explicit `{ hostPath, readOnly }` object. A binding of a protected host
 * path (system directories, the user's home and credential directories) is
 * refused unless it is read-only.
 */
export type OwsVolumeBinding = string | { readonly hostPath: string; readonly readOnly?: boolean };

export interface OwsContainerInvocation {
  readonly image: string;
  readonly name: string;
  readonly command: string | null;
  readonly arguments: readonly string[];
  readonly stdin: string | null;
  readonly environment: Readonly<Record<string, string>>;
  /** Container port to host port mappings, keyed by container port. */
  readonly ports: Readonly<Record<string, string>>;
  /** Container path to host path bind mounts, keyed by container path. */
  readonly volumes: Readonly<Record<string, OwsVolumeBinding>>;
  readonly pullPolicy: OwsPullPolicy;
  readonly cleanup: OwsContainerCleanup;
  /** Delay before an `eventually` cleanup removes the container; 0 otherwise. */
  readonly cleanupAfterMs: number;
}

const PROTECTED_HOST_ROOTS: readonly string[] = [
  '/etc', '/root', '/home', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/boot', '/var', '/proc', '/sys', '/dev',
];
const PROTECTED_PATH_SEGMENTS: readonly string[] = [
  '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.netrc', '.npmrc', '.git-credentials',
];

export interface OwsProcessRuntime {
  shell(invocation: OwsShellInvocation): Promise<OwsProcessResult>;
  script(invocation: OwsScriptInvocation): Promise<OwsProcessResult>;
  container(invocation: OwsContainerInvocation): Promise<OwsProcessResult>;
}

export type OwsProcessOverrides = Partial<OwsProcessRuntime>;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Names that would shadow the script prelude or are reserved in either
// supported language. Rejecting them at compile time keeps a variable
// declaration from turning into a syntax error at runtime.
const RESERVED_NAMES = new Set([
  'readLine', 'console', 'process', 'global', 'globalThis', 'require', 'module', 'exports',
  'import', 'class', 'def', 'lambda', 'return', 'yield', 'await', 'async', 'function', 'const',
  'let', 'var', 'if', 'else', 'for', 'while', 'try', 'except', 'catch', 'finally', 'raise',
  'throw', 'with', 'as', 'from', 'pass', 'break', 'continue', 'true', 'false', 'none', 'null',
]);

/** A script argument map key must be a portable variable name. */
export function isScriptArgumentName(name: string): boolean {
  return IDENTIFIER.test(name) && !RESERVED_NAMES.has(name.toLowerCase());
}

export type OwsEnvInheritance = 'allowlist' | 'all' | 'none';

/**
 * Which host variables a shell or script child may see. `allowlist` (default)
 * forwards only the named host variables; `all` forwards the whole host
 * environment (legacy behavior, never the default); `none` forwards nothing.
 * The workflow's declared `environment` is always applied on top.
 */
export interface OwsEnvPolicy {
  readonly inherit: OwsEnvInheritance;
  readonly allow?: readonly string[];
}

export const OWS_ENV_DEFAULT_ALLOW = Object.freeze(['PATH', 'LANG', 'TZ'] as const);

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface ResolvedEnvPolicy {
  readonly inherit: OwsEnvInheritance;
  readonly allow: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveEnvPolicy(value: unknown): ResolvedEnvPolicy {
  if (value === undefined) return { inherit: 'allowlist', allow: OWS_ENV_DEFAULT_ALLOW };
  if (!isRecord(value)) {
    throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'envPolicy must be an object', {});
  }
  const inherit = value.inherit;
  if (inherit !== 'allowlist' && inherit !== 'all' && inherit !== 'none') {
    throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'envPolicy.inherit must be allowlist, all or none', {
      inherit: typeof inherit === 'string' ? inherit : null,
    });
  }
  if (inherit !== 'allowlist') return { inherit, allow: [] };
  const raw = value.allow;
  if (raw === undefined) return { inherit, allow: OWS_ENV_DEFAULT_ALLOW };
  if (!Array.isArray(raw) || raw.some((name) => typeof name !== 'string' || ENV_NAME.test(name) === false)) {
    throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'envPolicy.allow must list environment variable names', {});
  }
  const allow: string[] = [];
  for (const name of raw as readonly string[]) if (!allow.includes(name)) allow.push(name);
  return { inherit, allow };
}

function inheritedEnvironment(policy: ResolvedEnvPolicy): Record<string, string> {
  const out: Record<string, string> = {};
  if (policy.inherit === 'none') return out;
  if (policy.inherit === 'all') {
    for (const [name, value] of Object.entries(process.env)) if (typeof value === 'string') out[name] = value;
    return out;
  }
  for (const name of policy.allow) {
    const value = process.env[name];
    if (typeof value === 'string') out[name] = value;
  }
  return out;
}

function spawnProcess(
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd: string | null;
    readonly env: Readonly<Record<string, string>>;
    readonly stdin: string | null;
    readonly label: string;
  },
): Promise<OwsProcessResult> {
  return new Promise((resolve, reject) => {
    const spawned = spawn(executable, [...args], {
      env: options.env,
      ...(options.cwd === null ? {} : { cwd: options.cwd }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    spawned.stdout.on('data', (chunk: Buffer) => { stdout.push(chunk); });
    spawned.stderr.on('data', (chunk: Buffer) => { stderr.push(chunk); });
    spawned.on('error', (error: NodeJS.ErrnoException) => {
      const missing = error.code === 'ENOENT';
      reject(new WorkflowError(
        WORKFLOW_ERRORS.OWS_RUNTIME,
        missing ? `${options.label} is not available on this host` : `${options.label} could not be started: ${error.message}`,
        { executable: options.label, reason: missing ? 'missing-executable' : 'spawn-failed' },
      ));
    });
    spawned.on('close', (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
    if (options.stdin !== null) spawned.stdin.write(options.stdin);
    spawned.stdin.end();
  });
}

interface ChildCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly label: string;
  readonly cwd: string | null;
  readonly environment: Readonly<Record<string, string>>;
  readonly stdin: string | null;
}

// Every child runs with a fresh scratch directory as HOME and TMPDIR so a task
// cannot read the operator's home directory or clobber shared temporary state;
// the directory is removed whether the child succeeds, fails or never starts.
async function runIsolatedChild(command: ChildCommand, policy: ResolvedEnvPolicy): Promise<OwsProcessResult> {
  const scratch = await mkdtemp(join(tmpdir(), 'operon-ows-'));
  const home = join(scratch, 'home');
  const temporary = join(scratch, 'tmp');
  await mkdir(home);
  await mkdir(temporary);
  try {
    const env: Record<string, string> = {
      ...inheritedEnvironment(policy),
      HOME: home,
      TMPDIR: temporary,
      ...command.environment,
    };
    return await spawnProcess(command.executable, command.args, {
      cwd: command.cwd, env, stdin: command.stdin, label: command.label,
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function runShell(invocation: OwsShellInvocation, policy: ResolvedEnvPolicy): Promise<OwsProcessResult> {
  return runIsolatedChild({
    executable: '/bin/sh',
    args: ['-c', invocation.command, 'operon', ...invocation.arguments],
    label: '/bin/sh',
    cwd: invocation.directory,
    environment: invocation.environment,
    stdin: invocation.stdin,
  }, policy);
}

const JS_PRELUDE = [
  'import { readFileSync as __operonReadFileSync } from "node:fs";',
  'let __operonStdin = null;',
  'const readLine = () => {',
  '  if (__operonStdin === null) __operonStdin = __operonReadFileSync(0, "utf8");',
  '  const end = __operonStdin.indexOf("\\n");',
  '  if (end === -1) { const line = __operonStdin; __operonStdin = ""; return line; }',
  '  const line = __operonStdin.slice(0, end); __operonStdin = __operonStdin.slice(end + 1); return line;',
  '};',
].join('\n');

const PYTHON_PRELUDE = [
  'import json as __operon_json',
  'import sys as __operon_sys',
  'def readLine():',
  '    return __operon_sys.stdin.readline().rstrip("\\n")',
].join('\n');

function scriptSource(invocation: OwsScriptInvocation): string {
  const bindings: string[] = [];
  for (const [name, value] of Object.entries(invocation.arguments)) {
    if (invocation.language === 'js') {
      bindings.push(`const ${name} = ${JSON.stringify(value) ?? 'null'};`);
    } else {
      bindings.push(`${name} = __operon_json.loads(${JSON.stringify(JSON.stringify(value ?? null))})`);
    }
  }
  const prelude = invocation.language === 'js' ? JS_PRELUDE : PYTHON_PRELUDE;
  return `${prelude}\n${bindings.join('\n')}\n${invocation.code}`;
}

function runScript(invocation: OwsScriptInvocation, policy: ResolvedEnvPolicy): Promise<OwsProcessResult> {
  const source = scriptSource(invocation);
  const javascript = invocation.language === 'js';
  return runIsolatedChild({
    executable: javascript ? process.execPath : 'python3',
    args: javascript ? ['--input-type=module', '--eval', source] : ['-c', source],
    label: javascript ? 'node' : 'python3',
    cwd: null,
    environment: invocation.environment,
    stdin: invocation.stdin,
  }, policy);
}

export interface OwsProcessOptions {
  /** Docker client used for container tasks; defaults to a lazily created local client. */
  readonly docker?: Dockerode;
  /** Which host environment variables shell and script children may inherit. */
  readonly envPolicy?: OwsEnvPolicy;
}

function imageReference(image: string): string {
  const lastSegment = image.slice(image.lastIndexOf('/') + 1);
  return /[:@]/.test(lastSegment) ? image : `${image}:latest`;
}

async function pullImage(docker: Dockerode, image: string): Promise<void> {
  const stream = await docker.pull(imageReference(image));
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(stream, (error) => {
      if (error === null) resolve();
      else reject(error);
    });
  });
}

async function ensureImage(docker: Dockerode, image: string, policy: OwsPullPolicy): Promise<void> {
  if (policy === 'always') {
    await pullImage(docker, image);
    return;
  }
  if (policy === 'never') return;
  try {
    await docker.getImage(imageReference(image)).inspect();
  } catch {
    await pullImage(docker, image);
  }
}

function normalizeBoundPath(value: string, role: 'host' | 'container'): string {
  if (!value.startsWith('/')) {
    throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, `volume ${role} path must be absolute`, { path: value });
  }
  const normalized = posix.normalize(value);
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function parseVolumeBinding(spec: unknown): { readonly hostPath: string; readonly readOnly: boolean } {
  if (typeof spec === 'string') {
    if (spec.endsWith(':ro')) return { hostPath: spec.slice(0, -3), readOnly: true };
    if (spec.endsWith(':rw')) return { hostPath: spec.slice(0, -3), readOnly: false };
    return { hostPath: spec, readOnly: false };
  }
  if (isRecord(spec) && typeof spec.hostPath === 'string'
    && (spec.readOnly === undefined || typeof spec.readOnly === 'boolean')) {
    return { hostPath: spec.hostPath, readOnly: spec.readOnly === true };
  }
  throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'volume must be a host path or a { hostPath, readOnly } object', {});
}

function isProtectedHostPath(path: string): boolean {
  if (path === '/') return true;
  const home = homedir();
  if (home !== '' && (path === home || path.startsWith(`${home}/`))) return true;
  for (const root of PROTECTED_HOST_ROOTS) {
    if (path === root || path.startsWith(`${root}/`)) return true;
  }
  return path.split('/').some((segment) => PROTECTED_PATH_SEGMENTS.includes(segment));
}

function volumeBinds(volumes: Readonly<Record<string, OwsVolumeBinding>>): string[] {
  const binds: string[] = [];
  for (const [rawContainerPath, spec] of Object.entries(volumes)) {
    const containerPath = normalizeBoundPath(rawContainerPath, 'container');
    const binding = parseVolumeBinding(spec);
    const hostPath = normalizeBoundPath(binding.hostPath, 'host');
    if (!binding.readOnly && isProtectedHostPath(hostPath)) {
      throw new WorkflowError(
        WORKFLOW_ERRORS.OWS_RUNTIME,
        `volume bind on protected host path ${hostPath} must be read-only`,
        { hostPath, containerPath },
      );
    }
    binds.push(`${hostPath}:${containerPath}:${binding.readOnly ? 'ro' : 'rw'}`);
  }
  return binds;
}

function containerCreateOptions(invocation: OwsContainerInvocation): Dockerode.ContainerCreateOptions {
  const hasStdin = invocation.stdin !== null;
  const exposedPorts: Record<string, Record<string, never>> = {};
  const portBindings: Record<string, Array<{ HostPort: string }>> = {};
  for (const [containerPort, hostPort] of Object.entries(invocation.ports)) {
    const key = `${containerPort}/tcp`;
    exposedPorts[key] = {};
    portBindings[key] = [{ HostPort: hostPort }];
  }
  const binds = volumeBinds(invocation.volumes);
  const hostConfig: Dockerode.HostConfig = {};
  if (Object.keys(portBindings).length > 0) hostConfig.PortBindings = portBindings;
  if (binds.length > 0) hostConfig.Binds = binds;
  const options: Dockerode.ContainerCreateOptions = {
    Image: invocation.image,
    name: invocation.name,
    AttachStdout: true,
    AttachStderr: true,
    AttachStdin: hasStdin,
    OpenStdin: hasStdin,
    StdinOnce: hasStdin,
    Tty: false,
    Env: Object.entries(invocation.environment).map(([key, value]) => `${key}=${value}`),
  };
  if (invocation.command !== null) {
    options.Cmd = ['/bin/sh', '-c', invocation.command, 'operon', ...invocation.arguments];
  }
  if (Object.keys(exposedPorts).length > 0) options.ExposedPorts = exposedPorts;
  if (Object.keys(hostConfig).length > 0) options.HostConfig = hostConfig;
  return options;
}

function demuxDockerLogs(buffer: Buffer): { readonly stdout: string; readonly stderr: string } {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const streamType = buffer[offset]!;
    const size = buffer.readUInt32BE(offset + 4);
    const start = offset + 8;
    const chunk = buffer.subarray(start, start + size);
    (streamType === 1 ? stdout : stderr).push(chunk);
    offset = start + size;
  }
  return {
    stdout: Buffer.concat(stdout).toString('utf8'),
    stderr: Buffer.concat(stderr).toString('utf8'),
  };
}

async function scheduleContainerCleanup(
  container: Dockerode.Container,
  cleanup: OwsContainerCleanup,
  afterMs: number,
): Promise<void> {
  if (cleanup === 'never') return;
  if (cleanup === 'eventually') {
    const timer = setTimeout(() => {
      void container.remove({ force: true }).catch(() => undefined);
    }, afterMs);
    timer.unref();
    return;
  }
  await container.remove({ force: true });
}

async function runContainer(
  invocation: OwsContainerInvocation,
  connect: () => Promise<Dockerode>,
): Promise<OwsProcessResult> {
  const docker = await connect();
  await ensureImage(docker, invocation.image, invocation.pullPolicy);
  const container = await docker.createContainer(containerCreateOptions(invocation));
  try {
    const stdin = invocation.stdin;
    const attached = stdin === null
      ? null
      : await container.attach({ stream: true, stdin: true, stdout: true, stderr: true, hijack: true });
    await container.start();
    if (attached !== null) {
      attached.write(stdin as string);
      attached.end();
      attached.resume();
    }
    const status = await container.wait() as { StatusCode: number };
    const logs = await container.logs({ stdout: true, stderr: true, follow: false });
    const decoded = demuxDockerLogs(logs);
    return { code: status.StatusCode, stdout: decoded.stdout, stderr: decoded.stderr };
  } finally {
    await scheduleContainerCleanup(container, invocation.cleanup, invocation.cleanupAfterMs);
  }
}

/** Create the default process runtime: host shell, host scripts and Docker. */
export function createProcessRuntime(options: OwsProcessOptions = {}): OwsProcessRuntime {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'createProcessRuntime expects an options object', {});
  }
  const policy = resolveEnvPolicy(options.envPolicy);
  let client: Dockerode | undefined = options.docker;
  const connect = async (): Promise<Dockerode> => {
    if (client === undefined) {
      const imported = await import('dockerode');
      client = new imported.default();
    }
    return client;
  };
  return {
    shell: (invocation) => runShell(invocation, policy),
    script: (invocation) => runScript(invocation, policy),
    container: (invocation) => runContainer(invocation, connect),
  };
}
