// Vision text provider contract (`operon.vision.text/1`) and the provider
// registry live in the host-neutral runtime so every host (browser, node,
// cluster, federation) shares one implementation. This entry re-exports them
// on the browser package surface.

export {
  VisionProviderError, VISION_PROVIDER_DEFAULTS, createVisionProviderRegistry,
  createFlorence2VisionProvider, FLORENCE2_DEFAULTS,
} from '@agentix-e/operon-runtime/browser';
export type {
  VisionProvider, VisionOutcome, VisionResolveRequest, VisionRegistryOptions, VisionRanker,
  VisionRegistryAnnotateOptions, VisionProviderRegistry, Florence2Runner, Florence2RunnerRequest,
  Florence2VisionOptions,
} from '@agentix-e/operon-runtime/browser';
