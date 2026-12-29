// Port adapters from the engines to the closed port contracts in specs.
//
// The agent consumes three specs ports: SandboxProvider (run a sandbox
// request), SkillIndex (retrieve skills for a query) and IWorkflowClient
// (supplied by the workflow engine itself). Each adapter keeps the engine's
// own rich surface where it belongs and exposes only the closed contract the
// agent was written against.

import type { SkillEntry, SkillIndex, SandboxProvider } from '@agentix-e/operon-specs';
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

/**
 * Build the specs `SandboxProvider` over the sandbox engine's gateway: the
 * gateway validates the eleven-field request, resolves tier admission and
 * invokes the registered provider; the adapter returns its result unchanged
 * because the two result shapes are the same bytes.
 */
export function createSandboxPort(environment: SandboxEnvironment): SandboxProvider {
  const gateway = createSandboxGateway({
    registry: environment.registry,
    providerId: environment.providerId,
    ...(environment.providers === undefined ? {} : { providers: environment.providers }),
    ...(environment.declaredTier === undefined ? {} : { declaredTier: environment.declaredTier }),
    ...(environment.available === undefined ? {} : { available: environment.available }),
    ...(environment.profile === undefined ? {} : { profile: environment.profile }),
  });
  return {
    run: (request) => gateway.run(request),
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
