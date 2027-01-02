// Example host wiring for a custom vision model.
//
// The host injects one or more vision provider objects (a local Florence-2
// provider, an OpenAI-compatible endpoint or a test provider) and gets a
// frozen surface that lists provider ids and annotates an image input with the
// product vision registry semantics. No network happens at construction.

import { createVisionProviderRegistry } from '@agentix-e/operon-runtime';
import type { VisionOutcome, VisionProviderRegistry } from '@agentix-e/operon-runtime';
import { HOST_ERRORS, fail } from './errors.js';

const OPTION_KEYS = ['providers', 'loadTimeoutMs', 'taskTimeoutMs', 'ranker'];

export interface VisionHostOptions {
  readonly providers?: readonly unknown[];
  readonly loadTimeoutMs?: number;
  readonly taskTimeoutMs?: number;
  readonly ranker?: unknown;
}

export interface VisionHost {
  readonly providerIds: readonly string[];
  annotate(input: unknown, request?: unknown, options?: unknown): Promise<VisionOutcome>;
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

/** Build the frozen vision host over injected providers. */
export function createVisionHost(options: VisionHostOptions = {}): VisionHost {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'vision host options must be an object');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.includes(key)) fail(HOST_ERRORS.INPUT, `vision host options carry unknown field ${key}`);
  }
  const providers = options.providers === undefined ? [] : options.providers;
  if (!Array.isArray(providers)) fail(HOST_ERRORS.INPUT, 'vision host providers must be an array');
  let registry: VisionProviderRegistry;
  try {
    registry = createVisionProviderRegistry(providers, {
      ...(options.loadTimeoutMs === undefined ? {} : { loadTimeoutMs: options.loadTimeoutMs }),
      ...(options.taskTimeoutMs === undefined ? {} : { taskTimeoutMs: options.taskTimeoutMs }),
      ...(options.ranker === undefined ? {} : { ranker: options.ranker }),
    });
  } catch (error) {
    fail(HOST_ERRORS.INPUT, error instanceof Error ? error.message : 'invalid vision host providers');
  }
  const providerIds = Object.freeze(registry.list().map((provider) => provider.id));
  const annotate = async (input: unknown, request?: unknown, options2?: unknown): Promise<VisionOutcome> =>
    registry.annotate(input, request, options2);
  return Object.freeze({ providerIds, annotate });
}
