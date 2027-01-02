// Monty provider: the `M` language layer as a SandboxProvider.
//
// Monty is a crash-isolated Python bytecode VM with no ambient authority: no
// filesystem, sockets, environment or subprocesses unless a host callback is
// installed. This provider installs none of them, pins the session clock and
// random seed so identical snippets yield identical bytes, and maps Monty's
// resource limits onto the closed request's `limits` record. The native addon
// is imported lazily, so a host where Monty is not installed still boots and
// receives a named `E_SANDBOX_CAPABILITY_MISSING` (reason `monty-unavailable`)
// instead of a module-load crash.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { validateRunRequest } from './request.js';
import type { SandboxProvider } from './registry.js';

export const MONTY_PROVIDER_ID = 'monty';

export const MONTY_DEFAULT_CAPABILITIES: readonly string[] = Object.freeze(['python', 'python-runtime']);

export const MONTY_DEFAULT_LIMITS = Object.freeze({
  maxFeedDurationSecs: 10,
  maxMemory: 256 * 1024 * 1024,
  maxRecursionDepth: 256,
  maxSuspensions: 64,
  maxTotalSleepSecs: 1,
});

export interface MontySessionLike {
  feedRun(code: string, options?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

export interface MontyPoolLike {
  checkout(options?: Record<string, unknown>): Promise<MontySessionLike>;
  close(): Promise<void>;
}

export interface MontyProviderOptions {
  readonly maxProcesses?: number;
  readonly minProcesses?: number;
  readonly requestTimeout?: number;
  /** Pin datetime/random/sleep/process-time (default true). */
  readonly deterministic?: boolean;
  readonly fixedEpochMs?: number;
  readonly randomSeed?: number;
  readonly limits?: Readonly<Record<string, number>>;
  readonly capabilities?: readonly string[];
  /** Injection seam for tests and alternative Monty transports. */
  readonly createPool?: (options: MontyProviderOptions) => Promise<MontyPoolLike>;
}

export interface MontySandboxProvider extends SandboxProvider {
  close(): Promise<void>;
}

const MONTY_LIMIT_KEYS = [
  'maxFeedDurationSecs', 'maxTurnDurationSecs', 'maxMemory', 'maxRecursionDepth',
  'maxSuspensions', 'maxTotalSleepSecs',
] as const;

/** Map the closed request's limits onto Monty ResourceLimits. */
export function montyLimits(
  requestLimits: Readonly<Record<string, unknown>>,
  defaults: Readonly<Record<string, number>>,
): Record<string, number> {
  const limits: Record<string, number> = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (Number.isFinite(value) && value > 0) limits[key] = value;
  }
  for (const key of MONTY_LIMIT_KEYS) {
    const value = requestLimits[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) limits[key] = value;
  }
  const wallMs = requestLimits.wallMs;
  if (typeof wallMs === 'number' && Number.isFinite(wallMs) && wallMs > 0) {
    limits.maxFeedDurationSecs = wallMs / 1000;
  }
  const memoryBytes = requestLimits.memoryBytes ?? requestLimits.maxMemory;
  if (typeof memoryBytes === 'number' && Number.isFinite(memoryBytes) && memoryBytes > 0) {
    limits.maxMemory = memoryBytes;
  }
  return limits;
}

/** Extract the Python source from an argv command. */
export function montySourceOf(command: readonly string[]): string {
  if (command.length >= 3 && (command[0] === 'python' || command[0] === 'python3') && command[1] === '-c') {
    return command[2] as string;
  }
  if (command.length === 2 && command[0] === '-c') return command[1] as string;
  if (command.length === 1) return command[0] as string;
  throw new SandboxError(
    SANDBOX_ERRORS.REQUEST_INVALID,
    'monty executes one python source string: pass ["python3","-c",code], ["-c",code] or [code]',
    { command: [...command] },
  );
}

async function defaultPool(options: MontyProviderOptions): Promise<MontyPoolLike> {
  const module = await import('@pydantic/monty');
  const pool = await module.Monty.create({
    maxProcesses: options.maxProcesses ?? 1,
    minProcesses: options.minProcesses ?? 0,
    requestTimeout: options.requestTimeout ?? 30,
  });
  return {
    checkout: (checkoutOptions) => pool.checkout(checkoutOptions as never) as Promise<MontySessionLike>,
    close: () => pool.close(),
  };
}

function osPolicyOf(options: MontyProviderOptions): Record<string, unknown> {
  return {
    datetime: new Date(options.fixedEpochMs ?? 0),
    timezone: 'utc',
    sleep: 'zero',
    randomStart: { seed: options.randomSeed ?? 42 },
    processTime: 'zero',
  };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : 'Error';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Build the Monty provider. The pool is created lazily on the first run and
 * shared across runs; `close()` releases it. Pool creation failures surface
 * as `E_SANDBOX_CAPABILITY_MISSING` with `reason: 'monty-unavailable'`, never
 * as an unclassified crash.
 */
export function createMontyProvider(options: MontyProviderOptions = {}): MontySandboxProvider {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('monty provider options must be an object');
  }
  const capabilities = Object.freeze([...(options.capabilities ?? MONTY_DEFAULT_CAPABILITIES)]);
  const defaults = Object.freeze({ ...MONTY_DEFAULT_LIMITS, ...(options.limits ?? {}) });
  const deterministic = options.deterministic ?? true;
  const createPool = options.createPool ?? defaultPool;
  let poolPromise: Promise<MontyPoolLike> | null = null;

  const pool = async (): Promise<MontyPoolLike> => {
    if (poolPromise === null) {
      const created = createPool(options).catch((error: unknown) => {
        poolPromise = null;
        throw new SandboxError(SANDBOX_ERRORS.CAPABILITY_MISSING, 'monty is unavailable', {
          missing: 'python-runtime',
          suggestedTier: 'J+D',
          reason: 'monty-unavailable',
          providerId: MONTY_PROVIDER_ID,
          cause: errorMessage(error),
        });
      });
      poolPromise = created;
      return created;
    }
    return poolPromise;
  };

  return {
    describe() {
      return Object.freeze({
        providerId: MONTY_PROVIDER_ID,
        capabilities,
        filesystem: 'memory' as const,
        envBinding: false,
        network: false,
      });
    },
    async run(request: unknown): Promise<Record<string, unknown>> {
      const validated = validateRunRequest(request);
      for (const capability of validated.capabilities as string[]) {
        if (!capabilities.includes(capability)) {
          throw new SandboxError(SANDBOX_ERRORS.CAPABILITY_MISSING, `monty cannot honour capability ${capability}`, {
            missing: capability,
            reason: 'provider-capability',
            providerId: MONTY_PROVIDER_ID,
          });
        }
      }
      if ((validated.mounts as unknown[]).length > 0) {
        throw new SandboxError(SANDBOX_ERRORS.MOUNT_UNKNOWN, 'monty has no host mounts configured', {
          mounts: [...(validated.mounts as unknown[])],
          available: [],
        });
      }
      if (validated.network !== 'none') {
        throw new SandboxError(SANDBOX_ERRORS.NETWORK_UNSUPPORTED, 'monty has no network capability', {
          requested: validated.network,
        });
      }
      const source = montySourceOf(validated.command as string[]);
      const activePool = await pool();
      const checkoutOptions: Record<string, unknown> = {
        limits: montyLimits(validated.limits as Record<string, unknown>, defaults),
        ...(deterministic ? { osPolicy: osPolicyOf(options) } : {}),
      };
      let session: MontySessionLike;
      try {
        session = await activePool.checkout(checkoutOptions);
      } catch (error) {
        const timeout = errorMessage(error).toLowerCase().includes('timeout');
        return {
          exitCode: timeout ? 124 : 1,
          stdout: '',
          stderr: `${errorName(error)}: ${errorMessage(error)}`,
          artifacts: [],
          sbomDigest: hash([]),
          attestation: hash({ providerId: MONTY_PROVIDER_ID, opId: validated.opId, exitCode: timeout ? 124 : 1 }),
        };
      }
      const stdout: string[] = [];
      const stderr: string[] = [];
      let exitCode = 0;
      try {
        await session.feedRun(source, {
          printCallback: (stream: 'stdout' | 'stderr', text: string) => {
            (stream === 'stderr' ? stderr : stdout).push(text);
          },
        });
      } catch (error) {
        const message = errorMessage(error);
        const timedOut = errorName(error) === 'MontyRuntimeError' && /TimeoutError/.test(message);
        exitCode = timedOut ? 124 : 1;
        stderr.push(`${errorName(error)}: ${message}`);
      } finally {
        try {
          await session.close();
        } catch {
          // Closing returns the worker to the pool; a failed close is a pool
          // health detail, not a change to the already observed result.
        }
      }
      const stdoutText = stdout.join('');
      const stderrText = stderr.join('');
      return {
        exitCode,
        stdout: stdoutText,
        stderr: stderrText,
        artifacts: [],
        sbomDigest: hash([]),
        attestation: hash({
          providerId: MONTY_PROVIDER_ID,
          opId: validated.opId,
          exitCode,
          stdout: stdoutText,
          stderr: stderrText,
        }),
      };
    },
    async close(): Promise<void> {
      const pending = poolPromise;
      poolPromise = null;
      if (pending === null) return;
      try {
        const active = await pending;
        await active.close();
      } catch {
        // A pool that never started or already stopped has nothing to release.
      }
    },
  };
}
