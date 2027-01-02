// @agentix-e/operon-browser -- browser-side Operon agent runtime.
//
// This is the main entry: an Operon agent host that runs inside a browser tab
// or Web Worker and collaborates with the server-side agent loop. It carries
// no Node builtins. The optional page-control capability (driving an external
// browser over CDP or W3C WebDriver from a Node process) lives behind
// `@agentix-e/operon-browser/page-control`.
//
// Runtime:     createBrowserAgentRuntime
// Memory:      createBrowserMemoryProvider, createWebStorageStore, createHttpMemoryRemote,
//              createBrowserCortexMemoryBackend
// Transport:   createGatewayDelegateTransport
// Errors:      BrowserError, BROWSER_ERRORS

export { BrowserError, BROWSER_ERRORS } from './errors.js';
export { createBrowserAgentRuntime } from './agent.js';
export type {
  BrowserAgentRuntime, BrowserAgentRuntimeOptions, BrowserAgentSession, BrowserPerceiveInput,
  BrowserProactiveOptions, BrowserSessionOptions, BrowserRecallScope,
} from './agent.js';
export { captureSnapshot, diffSnapshots } from './snapshot-diff.js';
export type { BrowserSnapshot, SnapshotControl, SnapshotDiff, DomAccessor } from './snapshot-diff.js';
export { buildEnvelope } from './perception.js';
export type { EnvelopeBuildInput } from './perception.js';
export { dhash, hammingDistance } from './dhash.js';
export type { FrameImage } from './dhash.js';
export { createBrowserMemoryProvider, createWebStorageStore, createHttpMemoryRemote } from './memory.js';
export { VISION_ENV_NAME, VISION_DEFAULTS, resolveVisionSwitch, createBrowserVision } from './vision.js';
export type { BrowserVision, BrowserVisionOptions, VisionCensus } from './vision.js';
export {
  VisionProviderError, VISION_PROVIDER_DEFAULTS, createVisionProviderRegistry,
  createFlorence2VisionProvider, FLORENCE2_DEFAULTS,
} from './vision-provider.js';
export type {
  VisionProvider, VisionOutcome, VisionResolveRequest, VisionRegistryOptions, VisionRanker,
  VisionRegistryAnnotateOptions, VisionProviderRegistry, Florence2Runner, Florence2RunnerRequest,
  Florence2VisionOptions,
} from './vision-provider.js';
export { BROWSER_CORTEX_OAK_DEFAULTS, createBrowserOakKernelPort } from './oak-cortex.js';
export { BROWSER_CORTEX_DEFAULTS, createBrowserCortexMemoryBackend } from './memory-cortex.js';
export type { BrowserCortexMemoryOptions } from './memory-cortex.js';
export type {
  CortexOntologyCompilerLike, CortexOntologyLike, BrowserCortexOakOptions,
} from './oak-cortex.js';
export type {
  BrowserHttpMemoryRemote, BrowserHttpMemoryRemoteOptions, BrowserMemoryProviderOptions, BrowserMemoryRemote,
  BrowserMemoryStore, WebStorageLike,
} from './memory.js';
export {
  MODEL_DOWNLOADER_DEFAULTS, ModelDownloadError, ModelProxyAuthError, ModelChecksumError,
  ModelExtractError, createModelDownloader, createModelLoader, extractZipArchive,
  safeArchiveEntryPath,
} from './model-downloader.js';
export type {
  ModelCache, ModelDownloadProgress, ModelDownloaderOptions, ModelDownloadedFiles,
  ModelCacheReport, ModelDownloader, ModelFactoryInput, ModelFactory, ModelLoader,
} from './model-downloader.js';
export { createGatewayDelegateTransport } from './transport.js';
export type { BrowserDelegate, FetchLike, GatewayTransportOptions } from './transport.js';
