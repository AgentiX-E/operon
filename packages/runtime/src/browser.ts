// @agentix-e/operon-runtime/browser -- the browser-safe product entry.
//
// Only the browser-safe engines are reachable from here: the compiled semantic
// kernel (oak core, without the Node HTTP adapter) and the agent kernel. This
// module graph must stay free of Node builtins and must never import the
// server-side engines (skills, workflow, sandbox, gateway); the import gate
// walks this entry and enforces both.

export * as oak from './oak/index.js';
export * as agent from './agent/index.js';
export * as observability from './observability/index.js';

// Vision text provider contract (`operon.vision.text/1`) and registry: pure
// provider mechanics shared by every host, free of Node builtins.
export {
  VisionProviderError, VISION_PROVIDER_DEFAULTS, createVisionProviderRegistry,
  createFlorence2VisionProvider, FLORENCE2_DEFAULTS,
} from './vision-provider.js';
export type {
  VisionProvider, VisionOutcome, VisionResolveRequest, VisionRegistryOptions, VisionRanker,
  VisionRegistryAnnotateOptions, VisionProviderRegistry, Florence2Runner, Florence2RunnerRequest,
  Florence2VisionOptions,
} from './vision-provider.js';
