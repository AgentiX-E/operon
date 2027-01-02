// Reference container provider for environment-bound sandbox runs.
//
// A container run is the honest way to serve a content-addressed environment
// without leaking host state: the environment root is mounted read-only at
// `/operon/env`, the only writable path is a per-run scratch directory at
// `/work`, the root filesystem is read-only, every capability is dropped, no
// network exists, and the container and scratch directory are removed after
// the run. The Docker client is loaded lazily through the engine seam so a
// host that never runs containers never loads it.

import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { validateRunRequest } from './request.js';
import {
  assertExecutableInside, buildEnvVars, resolveEnvBinding,
} from './env.js';
import type { EnvBinding, EnvironmentResolver } from './env.js';
import type { SandboxProvider } from './registry.js';

export const CONTAINER_PROVIDER_ID = 'container';
export const CONTAINER_ENV_MOUNT = '/operon/env';
export const CONTAINER_WORKDIR = '/work';

export interface ContainerHostConfig {
  readonly Binds: readonly string[];
  readonly ReadonlyRootfs: boolean;
  readonly CapDrop: readonly string[];
  readonly SecurityOpt: readonly string[];
  readonly NetworkDisabled: boolean;
  readonly NetworkMode: 'none';
  readonly Memory?: number;
  readonly PidsLimit?: number;
}

export interface ContainerCreateSpec {
  readonly Image: string;
  readonly Cmd: readonly string[];
  readonly WorkingDir: string;
  readonly Env: readonly string[];
  readonly HostConfig: ContainerHostConfig;
  readonly Tty: boolean;
  readonly OpenStdin: boolean;
  readonly AttachStdout: boolean;
  readonly AttachStderr: boolean;
}

export interface ContainerHandle {
  start(): Promise<unknown>;
  wait(): Promise<{ readonly StatusCode?: number }>;
  logs(options: Record<string, unknown>): Promise<unknown>;
  remove(options?: Record<string, unknown>): Promise<unknown>;
}

/** The seam a host injects to run containers without importing dockerode. */
export interface ContainerEngine {
  createContainer(spec: ContainerCreateSpec): Promise<ContainerHandle>;
  pull?(image: string): Promise<unknown>;
}

export interface ContainerImages {
  readonly default: string;
  readonly python?: Readonly<Record<string, string>>;
  readonly node?: Readonly<Record<string, string>>;
}

export interface ContainerSandboxProviderOptions {
  readonly engine?: ContainerEngine;
  readonly images: ContainerImages;
  readonly envResolver?: EnvironmentResolver;
  /** Only `none` is supported; any other value is refused at construction. */
  readonly network?: 'none';
  readonly pullPolicy?: 'never' | 'ifNotPresent' | 'always';
  readonly memoryBytes?: number;
  readonly pidsLimit?: number;
  /** Directory under which per-run scratch directories are created. */
  readonly scratchRoot?: string;
}

interface DockerApi {
  createContainer(spec: ContainerCreateSpec): Promise<ContainerHandle>;
  pull?(image: string, callback: (error: Error | null, stream?: unknown) => void): void;
  modem?: { followProgress(stream: unknown, done: (error: Error | null) => void): void };
}

async function defaultEngine(): Promise<ContainerEngine> {
  const imported = await import('dockerode');
  const Docker = imported.default as unknown as new () => DockerApi;
  const client = new Docker();
  return {
    createContainer: (spec) => client.createContainer(spec),
    async pull(image) {
      if (typeof client.pull !== 'function' || client.modem === undefined) return;
      await new Promise<void>((resolve, reject) => {
        client.pull!(image, (error, stream) => {
          if (error) {
            reject(error);
            return;
          }
          if (stream === undefined) {
            resolve();
            return;
          }
          client.modem!.followProgress(stream, (done) => {
            if (done) reject(done);
            else resolve();
          });
        });
      });
    },
  };
}

function validateImages(value: unknown): ContainerImages {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('container provider requires an images object');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.default !== 'string' || record.default.length === 0) {
    throw new TypeError('container provider images.default must be a non-empty string');
  }
  const checkMap = (name: 'python' | 'node'): Record<string, string> | undefined => {
    const map = record[name];
    if (map === undefined) return undefined;
    if (map === null || typeof map !== 'object' || Array.isArray(map)) {
      throw new TypeError(`container provider images.${name} must be a map of runtime versions`);
    }
    const entries: Record<string, string> = {};
    for (const [version, image] of Object.entries(map as Record<string, unknown>)) {
      if (!/^\d+\.\d+$/.test(version) || typeof image !== 'string' || image.length === 0) {
        throw new TypeError(`container provider images.${name} entries need a major.minor key and an image name`);
      }
      entries[version] = image;
    }
    return Object.freeze(entries);
  };
  const python = checkMap('python');
  const node = checkMap('node');
  return Object.freeze({
    default: record.default,
    ...(python === undefined ? {} : { python }),
    ...(node === undefined ? {} : { node }),
  });
}

function decodeLogs(raw: unknown): { stdout: string; stderr: string } {
  const buffer = Buffer.isBuffer(raw) ? raw
    : typeof raw === 'string' ? Buffer.from(raw, 'utf8')
      : raw instanceof Uint8Array ? Buffer.from(raw)
        : Buffer.alloc(0);
  // Docker multiplexes stdout/stderr frames behind an 8-byte header
  // `[stream, 0, 0, 0, size(4 BE)]`; a plain buffer passes through as stdout.
  const multiplexed = buffer.length >= 8 && buffer[1] === 0 && buffer[2] === 0 && buffer[3] === 0
    && buffer[0] !== undefined && buffer[0] >= 0 && buffer[0] <= 2;
  if (!multiplexed) return { stdout: buffer.toString('utf8'), stderr: '' };
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const stream = buffer[offset]!;
    const size = buffer.readUInt32BE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > buffer.length) return { stdout: buffer.toString('utf8'), stderr: '' };
    (stream === 2 ? err : out).push(buffer.subarray(start, end));
    offset = end;
  }
  if (offset !== buffer.length) return { stdout: buffer.toString('utf8'), stderr: '' };
  return { stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
}

function containerPath(binding: EnvBinding, candidate: string): string {
  const relative = posix.relative(binding.root, candidate);
  if (relative === '') return CONTAINER_ENV_MOUNT;
  if (relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative)) {
    return posix.join(CONTAINER_ENV_MOUNT, relative);
  }
  return candidate;
}

function containerVars(binding: EnvBinding | null): Readonly<Record<string, string>> {
  if (binding === null) {
    return Object.freeze({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: CONTAINER_WORKDIR,
      TMPDIR: CONTAINER_WORKDIR,
      LANG: 'C.UTF-8',
      TZ: 'UTC',
    });
  }
  const hostVars = buildEnvVars(binding, CONTAINER_WORKDIR);
  const vars: Record<string, string> = {};
  for (const [name, value] of Object.entries(hostVars)) {
    if (name === 'PATH') {
      vars.PATH = value.split(':').map((entry) => containerPath(binding, entry)).join(':');
    } else if (name === 'VIRTUAL_ENV' || name === 'CONDA_PREFIX') {
      vars[name] = containerPath(binding, value);
    } else {
      vars[name] = value;
    }
  }
  return Object.freeze(vars);
}

function selectImage(images: ContainerImages, binding: EnvBinding | null): string {
  if (binding === null) return images.default;
  const venvBound = binding.layout === 'venv' || (binding.layout === 'mixed' && binding.vars.VIRTUAL_ENV !== undefined);
  if (!venvBound) return images.default;
  const version = binding.runtimes?.python ?? null;
  const image = version === null ? undefined : images.python?.[version];
  if (typeof version !== 'string' || image === undefined) {
    throw new SandboxError(
      SANDBOX_ERRORS.ENV_MISMATCH,
      `container provider needs a python image matching the environment runtime ${version ?? 'unknown'}`,
      { key: binding.key, python: version },
    );
  }
  return image;
}

/**
 * Build the reference container provider over a Docker-compatible engine. The
 * engine is resolved lazily on first run unless injected.
 */
export function createContainerSandboxProvider(options: ContainerSandboxProviderOptions): SandboxProvider {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('container sandbox provider options must be an object');
  }
  const images = validateImages(options.images);
  if (options.network !== undefined && options.network !== 'none') {
    throw new TypeError('container sandbox provider only supports network none');
  }
  const pullPolicy = options.pullPolicy ?? 'never';
  if (pullPolicy !== 'never' && pullPolicy !== 'ifNotPresent' && pullPolicy !== 'always') {
    throw new TypeError('container sandbox provider pullPolicy is not a known policy');
  }
  for (const [name, value] of [['memoryBytes', options.memoryBytes], ['pidsLimit', options.pidsLimit]] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
      throw new TypeError(`container sandbox provider ${name} must be a positive integer`);
    }
  }
  if (options.engine !== undefined
    && (options.engine === null || typeof options.engine !== 'object'
      || typeof options.engine.createContainer !== 'function')) {
    throw new TypeError('container sandbox provider engine must implement createContainer');
  }
  const envResolver = options.envResolver;
  if (envResolver !== undefined
    && (envResolver === null || typeof envResolver !== 'object' || typeof envResolver.resolve !== 'function')) {
    throw new TypeError('container sandbox provider envResolver must implement resolve');
  }
  const scratchRoot = options.scratchRoot ?? tmpdir();
  if (typeof scratchRoot !== 'string' || scratchRoot.length === 0) {
    throw new TypeError('container sandbox provider scratchRoot must be a non-empty path');
  }
  const abilities = Object.freeze(['shell', 'fs']);
  let enginePromise: Promise<ContainerEngine> | null = null;
  const engineFor = async (): Promise<ContainerEngine> => {
    if (options.engine !== undefined) return options.engine;
    if (enginePromise === null) {
      enginePromise = defaultEngine().catch((error: unknown) => {
        enginePromise = null;
        throw new SandboxError(SANDBOX_ERRORS.ENGINE_UNAVAILABLE, `container engine is unavailable: ${(error as Error).message}`, {
          providerId: CONTAINER_PROVIDER_ID,
        });
      });
    }
    return enginePromise;
  };

  return {
    describe() {
      return Object.freeze({
        providerId: CONTAINER_PROVIDER_ID,
        capabilities: abilities,
        filesystem: 'rootfs' as const,
        envBinding: true,
        network: false,
      });
    },
    async run(request: unknown): Promise<Record<string, unknown>> {
      const validated = validateRunRequest(request);
      if (validated.network !== 'none') {
        throw new SandboxError(SANDBOX_ERRORS.NETWORK_UNSUPPORTED, 'container sandbox provider has no network', {
          providerId: CONTAINER_PROVIDER_ID, network: validated.network,
        });
      }
      const binding = validated.environment === null ? null : resolveEnvBinding(validated, envResolver);
      const image = selectImage(images, binding);
      const command = [...(validated.command as string[])];
      if (binding !== null) {
        const executable = assertExecutableInside(binding, command[0]!);
        command[0] = containerPath(binding, executable);
      }
      const vars = containerVars(binding);
      let scratch: string | null = null;
      let handle: ContainerHandle | null = null;
      try {
        scratch = await mkdtemp(join(scratchRoot, 'operon-sandbox-'));
        // The container runs as root with every capability dropped (no
        // DAC_OVERRIDE), so a 0700 scratch owned by a non-root host user is
        // not writable inside the container. The unique per-run directory is
        // made traversable and writable for the run and removed afterwards.
        await chmod(scratch, 0o777);
        const engine = await engineFor();
        if (pullPolicy !== 'never' && typeof engine.pull === 'function') {
          await engine.pull(image);
        }
        const binds = binding === null
          ? [`${scratch}:${CONTAINER_WORKDIR}:rw`]
          : [`${binding.root}:${CONTAINER_ENV_MOUNT}:ro`, `${scratch}:${CONTAINER_WORKDIR}:rw`];
        handle = await engine.createContainer({
          Image: image,
          Cmd: command,
          WorkingDir: CONTAINER_WORKDIR,
          Env: Object.entries(vars).map(([name, value]) => `${name}=${value}`),
          // Docker's API expects mounts and isolation flags inside HostConfig;
          // top-level keys are silently ignored, which would leave the run with
          // no environment mount, a writable rootfs, all capabilities and
          // networking enabled.
          HostConfig: {
            Binds: binds,
            ReadonlyRootfs: true,
            CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges'],
            NetworkDisabled: true,
            NetworkMode: 'none',
            ...(options.memoryBytes === undefined ? {} : { Memory: options.memoryBytes }),
            ...(options.pidsLimit === undefined ? {} : { PidsLimit: options.pidsLimit }),
          },
          Tty: false,
          OpenStdin: false,
          AttachStdout: false,
          AttachStderr: false,
        });
        await handle.start();
        const waited = await handle.wait();
        const logs = decodeLogs(await handle.logs({ stdout: true, stderr: true, follow: false }));
        return {
          exitCode: typeof waited?.StatusCode === 'number' ? waited.StatusCode : 1,
          stdout: logs.stdout,
          stderr: logs.stderr,
        };
      } catch (error) {
        if (error instanceof SandboxError) throw error;
        throw new SandboxError(SANDBOX_ERRORS.ENGINE_UNAVAILABLE, `container run failed: ${(error as Error).message}`, {
          providerId: CONTAINER_PROVIDER_ID,
        });
      } finally {
        if (handle !== null) {
          try {
            await handle.remove({ force: true });
          } catch {
            // Cleanup failure does not replace the run's own verdict.
          }
        }
        if (scratch !== null) {
          try {
            await rm(scratch, { recursive: true, force: true });
          } catch {
            // Best-effort scratch removal.
          }
        }
      }
    },
  };
}
