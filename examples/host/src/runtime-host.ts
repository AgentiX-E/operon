// Example runtime host: the composition root embedded in one host process.
//
// `createOperonRuntime` is host-neutral: its caller supplies the environment.
// This application module is that caller. It opens the node host's digest-
// chained storage, admits its declared isolation tier through the node
// assembly, freezes a sandbox provider registry, opens the workflow journal
// and composes the engines, then mounts the node host's HTTP surface with an
// agent delegate whose executor routes `run` effects through the runtime's
// sandbox port and `tool` effects through the host's tool table.
//
// Nothing here is a second composition layer: the engines come only from
// `createOperonRuntime`, the storage and server come only from the node host,
// and the delegate is the node host's own port over that storage.

import {
  createAssembly, createNodeAgentDelegate, createNodeOakKernelPort, createNodeServer, createNodeStorage,
} from '@agentix-e/operon-node';
import type {
  NodeAgentDelegate, NodeHttpServer, NodeStorage, OperonAssembly,
} from '@agentix-e/operon-node';
import {
  createOperonRuntime, sandbox as __sandbox, workflow as __workflow,
} from '@agentix-e/operon-runtime';
import type { OperonEnvironment, OperonRuntime } from '@agentix-e/operon-runtime';
const { createProviderRegistry, providerTierForIsolation, resolveIsolationAdmission } = __sandbox;
const { createJournal } = __workflow;
import { HOST_ERRORS, fail } from './errors.js';
import { createRuntimeEffectExecutor } from './runtime-effect.js';
import type { RuntimeHostTool } from './runtime-effect.js';

export type RuntimeHostSandboxTier = 'S0' | 'S1' | 'S2' | 'S3' | 'S4';

export interface RuntimeHostSandboxProvider {
  run(request: unknown): Promise<Record<string, unknown>>;
}

export interface RuntimeHostServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly maxBodyBytes?: number;
  readonly tls?: { readonly key: string; readonly cert: string; readonly ca?: string | null } | null;
}

export interface RuntimeHostOptions {
  /** Provider id registered in the sandbox registry and used for `run` effects. */
  readonly providerId: string;
  /** Sandbox provider that executes `run` requests (engine result shape). */
  readonly provider: RuntimeHostSandboxProvider;
  /** Host tools callable by delegated `tool` effects, keyed by tool name. */
  readonly tools?: Readonly<Record<string, RuntimeHostTool>>;
  /** Isolation tier admitted at assembly; defaults to `S2`. */
  readonly sandboxTier?: RuntimeHostSandboxTier;
  /** Provider combinations this host can run; defaults to `['J+D']`. */
  readonly available?: readonly string[];
  /** Sandbox admission profile; defaults to `production`. */
  readonly profile?: 'production' | 'development';
  /** Capability set resolved by the node assembly; defaults to `full`. */
  readonly capabilities?: string | Partial<Record<'agent' | 'gateway' | 'skills' | 'sandbox', boolean>> | null;
  /** Node storage file; null keeps the storage in memory. */
  readonly storageFile?: string | null;
  /** Workflow journal file; null keeps the journal in memory. */
  readonly journalFile?: string | null;
  readonly functions?: OperonEnvironment['functions'];
  readonly memory?: OperonEnvironment['memory'];
  readonly oak?: OperonEnvironment['oak'];
  /** Options for the node host's cortex-backed kernel port; builds `oak` when given. */
  readonly oakCortex?: unknown;
  readonly skills?: OperonEnvironment['skills'];
  readonly limits?: OperonEnvironment['limits'];
  /** Host pipeline hook registry handed to the composed runtime; omitted means no hooks. */
  readonly hooks?: OperonEnvironment['hooks'];
  /** Host telemetry port or sink handed to the composed runtime; omitted means no export. */
  readonly telemetry?: OperonEnvironment['telemetry'];
  /** Listener override for the node HTTP server. */
  readonly server?: RuntimeHostServerOptions;
}

export interface RuntimeHost {
  readonly storage: NodeStorage;
  readonly assembly: OperonAssembly;
  readonly runtime: OperonRuntime;
  readonly agentDelegate: NodeAgentDelegate;
  readonly server: NodeHttpServer;
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

/**
 * Compose the runtime and the node host into one application host. The
 * returned parts are the lifecycle owners: the caller awaits `assembly.ready()`
 * and `server.listen()`, and closes both on shutdown.
 */
export function createRuntimeHost(options: RuntimeHostOptions): RuntimeHost {
  if (!isObject(options)) {
    fail(HOST_ERRORS.INPUT, 'runtime host options must be an object');
  }
  const { providerId, provider } = options as unknown as Record<string, unknown>;
  if (typeof providerId !== 'string' || providerId.length === 0) {
    fail(HOST_ERRORS.INPUT, 'runtime host options need a non-empty providerId');
  }
  if (!isObject(provider) || typeof provider.run !== 'function') {
    fail(HOST_ERRORS.INPUT, 'runtime host options need a provider with run()');
  }
  if (options.oak !== undefined && options.oakCortex !== undefined) {
    fail(HOST_ERRORS.INPUT, 'runtime host takes either an oak port or oakCortex options, not both');
  }
  const oak = options.oakCortex === undefined ? options.oak : createNodeOakKernelPort(options.oakCortex);
  const sandboxTier = options.sandboxTier ?? 'S2';
  const available = [...(options.available ?? ['J+D'])];
  const profile = options.profile ?? 'production';

  const storage = createNodeStorage({ file: options.storageFile ?? null });
  const assembly = createAssembly({
    capabilities: options.capabilities ?? 'full',
    storage,
    sandboxTier,
    sandboxAdmission: { resolve: resolveIsolationAdmission, available, profile },
  });
  const registry = createProviderRegistry();
  registry.register(providerId, provider as unknown as RuntimeHostSandboxProvider);
  registry.freeze();
  const runtime = createOperonRuntime({
    sandbox: {
      registry,
      providerId,
      declaredTier: providerTierForIsolation(sandboxTier),
      available,
      profile,
    },
    journal: createJournal({ file: options.journalFile ?? null }),
    ...(options.functions === undefined ? {} : { functions: options.functions }),
    ...(options.memory === undefined ? {} : { memory: options.memory }),
    ...(oak === undefined ? {} : { oak }),
    ...(options.skills === undefined ? {} : { skills: options.skills }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
  });
  const agentDelegate = createNodeAgentDelegate({
    storage,
    execute: createRuntimeEffectExecutor({
      runtime,
      ...(options.tools === undefined ? {} : { tools: options.tools }),
    }),
  });
  const server = createNodeServer({
    storage,
    agentDelegate,
    ...(options.server ?? {}),
  });
  return { storage, assembly, runtime, agentDelegate, server };
}
