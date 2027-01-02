// just-bash provider: the `J` language layer as a SandboxProvider.
//
// The interpreter parses bash instead of eval-ing JavaScript, has no Node or
// Python runtime, and only sees the virtual filesystem it is given. A host
// directory, when configured, is mounted through OverlayFs: reads fall through
// to the host, writes stay in the overlay's memory layer, and symlinks that
// would escape the root are refused. Every run is a fresh interpreter and a
// fresh filesystem view, so two identical requests produce identical bytes.

import { Bash, InMemoryFs, OverlayFs } from 'just-bash';
import type { BashOptions, NetworkConfig } from 'just-bash';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { validateRunRequest } from './request.js';
import type { SandboxProvider } from './registry.js';

export const JUST_BASH_PROVIDER_ID = 'just-bash';

export const JUST_BASH_DEFAULT_CAPABILITIES: readonly string[] = Object.freeze(['shell', 'fs']);

type JustBashLimits = NonNullable<BashOptions['executionLimits']>;

export const JUST_BASH_DEFAULT_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  maxCommandCount: 1000,
  maxLoopIterations: 1000,
  maxExecutionTimeMs: 10_000,
  maxCallDepth: 64,
});

const LIMIT_KEYS = [
  'maxCommandCount', 'maxLoopIterations', 'maxAwkIterations', 'maxSedIterations',
  'maxJqIterations', 'maxCallDepth', 'maxExecDepth', 'maxExecutionTimeMs',
  'maxFileSystemBytes', 'maxLiveBytes', 'maxSourceBytes',
] as const;

export interface JustBashProviderOptions {
  /** Virtual path of the working directory (default `/workspace`). */
  readonly cwd?: string;
  /** Initial in-memory files keyed by absolute virtual path. */
  readonly files?: Readonly<Record<string, string>>;
  /** Host directory mounted read-through at `mountPoint` through OverlayFs. */
  readonly rootDir?: string;
  /** Virtual mount point of `rootDir` (default `/workspace`). */
  readonly mountPoint?: string;
  /** Fixed environment for every run; the host environment is never inherited. */
  readonly env?: Readonly<Record<string, string>>;
  /** Default execution limits; request limits override per key. */
  readonly limits?: Readonly<Record<string, number>>;
  /** Network allowlist configuration; absent means no network commands exist. */
  readonly network?: NetworkConfig;
  /** Capabilities this provider can honour (default `['shell', 'fs']`). */
  readonly capabilities?: readonly string[];
}

const SAFE_ARG = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** Quote one argv element so the shell sees it as a single literal word. */
export function shellJoin(argv: readonly string[]): string {
  return argv.map((arg) => (arg.length > 0 && SAFE_ARG.test(arg)
    ? arg
    : `'${arg.replaceAll("'", "'\\''")}'`)).join(' ');
}

/**
 * Derive the command line: `bash -c <script>` and `sh -c <script>` pass the
 * script through unchanged (quotes and expansions preserved); any other argv
 * is quoted element by element.
 */
export function justBashCommandLine(command: readonly string[]): string {
  if (command.length >= 3 && (command[0] === 'bash' || command[0] === 'sh') && command[1] === '-c') {
    return command[2] as string;
  }
  if (command.length === 2 && command[0] === '-c') return command[1] as string;
  return shellJoin(command);
}

/** Copy the closed limit vocabulary from the request onto just-bash limits. */
export function justBashLimits(
  requestLimits: Readonly<Record<string, unknown>>,
  defaults: Readonly<Record<string, number>>,
): JustBashLimits {
  const limits: Record<string, number> = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (typeof value === 'number' && Number.isFinite(value)) limits[key] = value;
  }
  for (const key of LIMIT_KEYS) {
    const value = requestLimits[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) limits[key] = value;
  }
  const wallMs = requestLimits.wallMs;
  if (typeof wallMs === 'number' && Number.isFinite(wallMs) && wallMs > 0) {
    limits.maxExecutionTimeMs = wallMs;
  }
  return limits as JustBashLimits;
}

const textOf = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return '';
};

interface VirtualFs {
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ isDirectory: boolean }>;
  readFileBuffer(path: string): Promise<Uint8Array>;
}

/** Walk the virtual filesystem and return sorted content-addressed file entries. */
export async function snapshotVirtualFiles(
  fs: VirtualFs,
  root: string,
): Promise<ReadonlyArray<{ path: string; digest: string }>> {
  const entries: Array<{ path: string; digest: string }> = [];
  const visit = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return;
    }
    for (const name of [...names].sort()) {
      const child = dir === '/' ? `/${name}` : `${dir}/${name}`;
      let stat: { isDirectory: boolean };
      try {
        stat = await fs.stat(child);
      } catch {
        continue;
      }
      if (stat.isDirectory) {
        await visit(child);
      } else {
        try {
          const bytes = await fs.readFileBuffer(child);
          entries.push({ path: child, digest: hash(Array.from(bytes)) });
        } catch {
          entries.push({ path: child, digest: hash(null) });
        }
      }
    }
  };
  await visit(root);
  return Object.freeze(entries);
}

/**
 * Build the just-bash sandbox provider. Construction validates options once;
 * each `run(request)` validates the closed request, enforces declared
 * capabilities and executes in a fresh interpreter over a fresh filesystem.
 */
export function createJustBashProvider(options: JustBashProviderOptions = {}): SandboxProvider {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('just-bash provider options must be an object');
  }
  const mountPoint = options.mountPoint ?? options.cwd ?? '/workspace';
  if (!mountPoint.startsWith('/')) throw new TypeError('just-bash provider mountPoint must be absolute');
  const cwd = options.cwd ?? mountPoint;
  const capabilities = Object.freeze([...(options.capabilities ?? JUST_BASH_DEFAULT_CAPABILITIES)]);
  const env = Object.freeze({ ...(options.env ?? {}) });
  const defaults = Object.freeze({ ...JUST_BASH_DEFAULT_LIMITS, ...(options.limits ?? {}) });

  return {
    describe() {
      return Object.freeze({
        providerId: JUST_BASH_PROVIDER_ID,
        capabilities,
        filesystem: options.rootDir === undefined ? 'memory' as const : 'overlay' as const,
        envBinding: false,
        network: options.network !== undefined,
      });
    },
    async run(request: unknown): Promise<Record<string, unknown>> {
      const validated = validateRunRequest(request);
      for (const capability of validated.capabilities as string[]) {
        if (!capabilities.includes(capability)) {
          const python = capability === 'python' || capability === 'python-runtime';
          throw new SandboxError(SANDBOX_ERRORS.CAPABILITY_MISSING, `just-bash cannot honour capability ${capability}`, {
            missing: capability,
            ...(python
              ? { suggestedTier: 'J+D', reason: 'monty-unavailable' }
              : { reason: 'provider-capability' }),
            providerId: JUST_BASH_PROVIDER_ID,
          });
        }
      }
      const mounts = validated.mounts as string[];
      if (mounts.length > 0) {
        if (options.rootDir === undefined || mounts.some((mount) => mount !== mountPoint)) {
          throw new SandboxError(SANDBOX_ERRORS.MOUNT_UNKNOWN, 'requested mount is not provided by this just-bash host', {
            mounts: [...mounts],
            available: options.rootDir === undefined ? [] : [mountPoint],
          });
        }
      }
      if (validated.network !== 'none' && options.network === undefined) {
        throw new SandboxError(SANDBOX_ERRORS.NETWORK_UNSUPPORTED, 'just-bash has no network allowlist configured', {
          requested: validated.network,
        });
      }

      const fs = options.rootDir === undefined
        ? new InMemoryFs({ ...(options.files ?? {}) })
        : new OverlayFs({ root: options.rootDir, mountPoint, allowSymlinks: false });
      const network = (validated.network === 'none' ? undefined : options.network) as NetworkConfig | undefined;
      const bash = new Bash({
        fs,
        cwd,
        env: { ...env },
        executionLimits: justBashLimits(validated.limits as Record<string, unknown>, defaults),
        ...(network === undefined ? {} : { network }),
      });
      const stdin = textOf(validated.stdinBytes);
      let result: { exitCode: number; stdout: string; stderr: string };
      try {
        const executed = await bash.exec(justBashCommandLine(validated.command as string[]), {
          ...(stdin.length === 0 ? {} : { stdin }),
          cwd,
        });
        result = { exitCode: executed.exitCode, stdout: executed.stdout, stderr: executed.stderr };
      } catch (error) {
        result = {
          exitCode: 126,
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
        };
      }
      const artifacts = await snapshotVirtualFiles(fs as unknown as VirtualFs, mountPoint);
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        artifacts,
        sbomDigest: hash(artifacts),
        attestation: hash({
          providerId: JUST_BASH_PROVIDER_ID,
          opId: validated.opId,
          exitCode: result.exitCode,
          artifacts,
        }),
      };
    },
  };
}
