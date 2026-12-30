// Port adapters from the engines to the closed port contracts in specs.
//
// The agent consumes three specs ports: SandboxProvider (run a sandbox
// request), SkillIndex (retrieve skills for a query) and IWorkflowClient
// (supplied by the workflow engine itself). Each adapter keeps the engine's
// own rich surface where it belongs and exposes only the closed contract the
// agent was written against.

import type { SkillEntry, SkillIndex, SandboxProvider } from '@agentix-e/operon-specs';
import type { Observability } from '../observability/emit.js';
import { safeAttributeCode } from '../observability/attributes.js';
import { SandboxError } from '../sandbox/errors.js';
import { createSandboxGateway } from '../sandbox/gateway.js';
import type { ProviderCandidate } from '../sandbox/tiers.js';
import type { ProviderRegistry } from '../sandbox/registry.js';
import { createSkillDispatcher } from '../skills/dispatch.js';
import type { SkillWiki } from '../skills/wiki.js';

export interface SandboxEnvironment {
  readonly registry: ProviderRegistry;
  readonly providerId: string;
  /** Optional candidate providers with tiers for provider admission. */
  readonly providers?: readonly ProviderCandidate[];
  readonly declaredTier?: string;
  readonly available?: string[];
  readonly profile?: 'production' | 'development';
}

export interface SandboxPortOptions {
  /** Observability facade; when present each run emits hook events and sandbox metrics. */
  readonly observability?: Observability | null;
}

type SandboxOutcome = 'ok' | 'error';

function recordSandboxRun(
  obs: Observability,
  provider: string,
  outcome: SandboxOutcome,
  durationSeconds: number,
  errorCode?: string,
): void {
  obs.event('sandbox.run.after', {
    'operon.provider': provider,
    'operon.outcome': outcome,
    ...(errorCode === undefined ? {} : { 'operon.error_code': errorCode }),
  });
  obs.metric('operon.sandbox.runs', 1, { 'operon.provider': provider, 'operon.outcome': outcome });
  obs.metric('operon.tool.calls', 1, { 'operon.tool.source': 'sandbox', 'operon.outcome': outcome });
  obs.metric('operon.tool.duration', durationSeconds, {
    'operon.tool.source': 'sandbox', 'operon.outcome': outcome,
  });
}

/**
 * Build the specs `SandboxProvider` over the sandbox engine's gateway: the
 * gateway validates the eleven-field request, resolves tier admission and
 * invokes the registered provider; the adapter returns its result unchanged
 * because the two result shapes are the same bytes. With an observability
 * facade the adapter also exposes the vetoable `sandbox.run.before` hook.
 */
export function createSandboxPort(
  environment: SandboxEnvironment,
  options: SandboxPortOptions = {},
): SandboxProvider {
  const gateway = createSandboxGateway({
    registry: environment.registry,
    providerId: environment.providerId,
    ...(environment.providers === undefined ? {} : { providers: environment.providers }),
    ...(environment.declaredTier === undefined ? {} : { declaredTier: environment.declaredTier }),
    ...(environment.available === undefined ? {} : { available: environment.available }),
    ...(environment.profile === undefined ? {} : { profile: environment.profile }),
  });
  const obs = options.observability ?? null;
  if (obs === null) return { run: (request) => gateway.run(request) };
  const provider = safeAttributeCode(environment.providerId);
  return {
    async run(request) {
      const verdict = obs.veto('sandbox.run.before', { 'operon.provider': provider });
      if (!verdict.allow) {
        const code = safeAttributeCode(verdict.code, 'E_HOOK_DENIED');
        recordSandboxRun(obs, provider, 'error', 0, code);
        throw new SandboxError(code, verdict.reason ?? 'sandbox run denied by hook');
      }
      const startedAt = obs.now();
      try {
        const result = await gateway.run(request);
        const resolved = safeAttributeCode(result.providerId, provider);
        recordSandboxRun(obs, resolved, 'ok', Math.max(0, obs.now() - startedAt) / 1000);
        return result;
      } catch (error) {
        const code = safeAttributeCode((error as { code?: unknown }).code, 'E_SANDBOX_FAILED');
        recordSandboxRun(obs, provider, 'error', Math.max(0, obs.now() - startedAt) / 1000, code);
        throw error;
      }
    },
  };
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * Adapt a skills `SkillWiki` to the specs `SkillIndex` port: retrieval keeps
 * the wiki's deterministic BM25 + path ordering, and each hit is expanded to
 * the full skill entry (id, path, JSON steps) the agent can execute.
 */
export function createSkillIndexPort(wiki: SkillWiki): SkillIndex {
  const dispatcher = createSkillDispatcher(wiki);
  return {
    retrieve(query: string, options: { topK?: number } = {}): SkillEntry[] {
      return dispatcher.retrieve(query, options).map((hit) => {
        // A hit is produced from this wiki's own node list, so the node exists.
        const node = wiki.get(hit.digest)!;
        return {
          id: node.digest,
          path: [...node.path],
          steps: clone(node.steps) as unknown as SkillEntry['steps'],
        };
      });
    },
  };
}
