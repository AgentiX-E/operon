// Open Workflow Specification `run` task process backends.
//
// Shell and script processes execute on the host through child processes;
// container processes execute through a Docker-compatible engine using
// dockerode, which is imported lazily so hosts that never run containers do
// not load the client and deployment never requires an Operon image or chart.
// Every backend sits behind the OwsProcessRuntime port, so a host can
// substitute its own engine or isolate execution.

import { spawn } from 'node:child_process';
import type Dockerode from 'dockerode';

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
  readonly volumes: Readonly<Record<string, string>>;
  readonly pullPolicy: OwsPullPolicy;
  readonly cleanup: OwsContainerCleanup;
  /** Delay before an `eventually` cleanup removes the container; 0 otherwise. */
  readonly cleanupAfterMs: number;
}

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

function spawnProcess(
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd: string | null;
    readonly env: Readonly<Record<string, string>>;
    readonly stdin: string | null;
  },
): Promise<OwsProcessResult> {
  return new Promise((resolve, reject) => {
    const spawned = spawn(executable, [...args], {
      env: { ...process.env, ...options.env },
      ...(options.cwd === null ? {} : { cwd: options.cwd }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    spawned.stdout.on('data', (chunk: Buffer) => { stdout.push(chunk); });
    spawned.stderr.on('data', (chunk: Buffer) => { stderr.push(chunk); });
    spawned.on('error', reject);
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

function runShell(invocation: OwsShellInvocation): Promise<OwsProcessResult> {
  return spawnProcess(
    '/bin/sh',
    ['-c', invocation.command, 'operon', ...invocation.arguments],
    { cwd: invocation.directory, env: invocation.environment, stdin: invocation.stdin },
  );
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

function runScript(invocation: OwsScriptInvocation): Promise<OwsProcessResult> {
  const source = scriptSource(invocation);
  if (invocation.language === 'js') {
    return spawnProcess(
      process.execPath,
      ['--input-type=module', '--eval', source],
      { cwd: null, env: invocation.environment, stdin: invocation.stdin },
    );
  }
  return spawnProcess('python3', ['-c', source], { cwd: null, env: invocation.environment, stdin: invocation.stdin });
}

export interface OwsProcessOptions {
  /** Docker client used for container tasks; defaults to a lazily created local client. */
  readonly docker?: Dockerode;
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

function containerCreateOptions(invocation: OwsContainerInvocation): Dockerode.ContainerCreateOptions {
  const hasStdin = invocation.stdin !== null;
  const exposedPorts: Record<string, Record<string, never>> = {};
  const portBindings: Record<string, Array<{ HostPort: string }>> = {};
  for (const [containerPort, hostPort] of Object.entries(invocation.ports)) {
    const key = `${containerPort}/tcp`;
    exposedPorts[key] = {};
    portBindings[key] = [{ HostPort: hostPort }];
  }
  const binds = Object.entries(invocation.volumes).map(([containerPath, hostPath]) => `${hostPath}:${containerPath}`);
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
  let client: Dockerode | undefined = options.docker;
  const connect = async (): Promise<Dockerode> => {
    if (client === undefined) {
      const imported = await import('dockerode');
      client = new imported.default();
    }
    return client;
  };
  return { shell: runShell, script: runScript, container: (invocation) => runContainer(invocation, connect) };
}
