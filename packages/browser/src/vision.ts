// Browser-side vision surface: a switchable, provider-agnostic annotation
// port. When the switch is off it performs zero provider or loader calls; when
// on, a plugin (Florence-2 over an injected runner, or a custom provider)
// returns `operon.vision.annotation/1` and every failure degrades to a closed
// outcome so the caller keeps its observation unchanged.

import { VISION_CAPABILITIES, VISION_TEXT_CONTRACT } from '@agentix-e/operon-specs';
import type { VisionCapability } from '@agentix-e/operon-specs';
import { createModelDownloader, createModelLoader } from './model-downloader.js';
import { BROWSER_ERRORS, BrowserError } from './errors.js';
import {
  createFlorence2VisionProvider, createVisionProviderRegistry,
} from './vision-provider.js';
import type { VisionOutcome, VisionProviderRegistry, VisionRanker } from './vision-provider.js';

export const VISION_ENV_NAME = 'OPERON_VISION';
export const VISION_DEFAULTS = Object.freeze({
  loadTimeoutMs: 30000,
  taskTimeoutMs: 30000,
});

export interface VisionCensus {
  readonly disabled: number;
  readonly absent: number;
  readonly ready: number;
  readonly degraded: number;
  readonly total: number;
}

export interface BrowserVisionOptions {
  readonly enabled?: unknown;
  readonly providers?: readonly unknown[];
  readonly provider?: unknown;
  readonly registry?: VisionProviderRegistry;
  readonly providerId?: string;
  readonly model?: string;
  readonly loader?: () => unknown;
  readonly downloader?: unknown;
  readonly modelFactory?: unknown;
  readonly modelDescriptor?: unknown;
  readonly sources?: unknown;
  readonly annotate?: (input: unknown, request?: unknown) => unknown;
  readonly capabilities?: readonly VisionCapability[];
  readonly florence?: unknown;
  readonly ranker?: VisionRanker;
  readonly loadTimeoutMs?: number;
  readonly taskTimeoutMs?: number;
}

export interface BrowserVision {
  readonly registry: VisionProviderRegistry;
  status(): boolean;
  setEnabled(value: unknown): boolean;
  annotate(input: unknown, request?: unknown): Promise<VisionOutcome>;
  census(): VisionCensus;
}

const OPTION_KEYS = Object.freeze([
  'enabled', 'providers', 'provider', 'registry', 'providerId', 'model', 'loader',
  'downloader', 'modelFactory', 'modelDescriptor', 'sources', 'annotate', 'capabilities',
  'florence', 'ranker',
  'loadTimeoutMs', 'taskTimeoutMs',
] as const);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function visionConfigFail(message: string): never {
  throw new BrowserError(BROWSER_ERRORS.VISION_CONFIG, message);
}

/** Resolve a vision switch value: boolean, 0/1 or yes/no/on/off (case-insensitive). */
export function resolveVisionSwitch(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 1) return true;
  if (value === 0) return false;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') return true;
    if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') return false;
  }
  visionConfigFail('vision switch must be a boolean, 0/1 or yes/no/on/off');
}

function buildRegistry(options: Record<string, unknown>): VisionProviderRegistry {
  const registryOptions: Record<string, unknown> = {};
  if (options.loadTimeoutMs !== undefined) registryOptions.loadTimeoutMs = options.loadTimeoutMs;
  if (options.taskTimeoutMs !== undefined) registryOptions.taskTimeoutMs = options.taskTimeoutMs;
  if (options.ranker !== undefined) registryOptions.ranker = options.ranker;
  const registry = createVisionProviderRegistry([], registryOptions);
  if (options.provider !== undefined) registry.register(options.provider);
  if (options.providers !== undefined) {
    if (!Array.isArray(options.providers)) visionConfigFail('vision providers must be an array');
    for (const provider of options.providers) registry.register(provider);
  }
  if (options.florence !== undefined) {
    registry.register(createFlorence2VisionProvider(options.florence));
  }
  const model = options.model;
  if (model === undefined) {
    if (options.annotate !== undefined || options.loader !== undefined || options.capabilities !== undefined) {
      visionConfigFail('vision model is required when annotate, loader or capabilities are configured');
    }
    return registry;
  }
  if (typeof model !== 'string' || model.trim().length === 0 || model.length > 128) {
    visionConfigFail('vision model must be a non-empty string');
  }
  if (typeof options.annotate !== 'function') {
    visionConfigFail('vision model requires an annotate function');
  }
  if (options.loader !== undefined && typeof options.loader !== 'function') {
    visionConfigFail('vision loader must be a function');
  }
  const provider: Record<string, unknown> = {
    id: model,
    contract: VISION_TEXT_CONTRACT,
    kind: 'local',
    capabilities: options.capabilities ?? VISION_CAPABILITIES,
    annotate: options.annotate,
  };
  if (options.loader !== undefined) provider.load = options.loader;
  registry.register(provider);
  return registry;
}

/** Create the browser vision controller; disabled by default. */
export function createBrowserVision(options: unknown = {}): BrowserVision {
  if (!isPlainObject(options)) visionConfigFail('browser vision options must be an object');
  for (const key of Object.keys(options)) {
    if (!(OPTION_KEYS as readonly string[]).includes(key)) {
      visionConfigFail(`browser vision options carry unknown field ${key}`);
    }
  }
  let enabled = false;
  if (options.enabled !== undefined) {
    try {
      enabled = resolveVisionSwitch(options.enabled);
    } catch (error) {
      visionConfigFail(error instanceof Error ? error.message : String(error));
    }
  }
  let providerId: string | undefined;
  if (options.providerId !== undefined) {
    if (typeof options.providerId !== 'string' || options.providerId.trim().length === 0) {
      visionConfigFail('vision providerId must be a non-empty string');
    }
    providerId = options.providerId;
  }
  let modelOptions: Record<string, unknown> = options;
  const managedModel = options.downloader !== undefined || options.modelFactory !== undefined
    || options.sources !== undefined || options.modelDescriptor !== undefined;
  if (managedModel) {
    if (options.loader !== undefined) {
      visionConfigFail('vision loader cannot be combined with downloader and modelFactory');
    }
    if (options.model === undefined) {
      visionConfigFail('vision model is required when downloader and modelFactory are configured');
    }
    if (options.modelFactory === undefined) {
      visionConfigFail('vision downloader and modelFactory must be provided together');
    }
    const declarative = options.sources !== undefined || options.modelDescriptor !== undefined;
    if (declarative && (options.sources === undefined || options.modelDescriptor === undefined)) {
      visionConfigFail('vision sources and modelDescriptor must be provided together');
    }
    if (declarative && options.downloader !== undefined) {
      visionConfigFail('vision sources cannot be combined with downloader');
    }
    if (!declarative && options.downloader === undefined) {
      visionConfigFail('vision downloader and modelFactory must be provided together');
    }
    let loader: () => unknown;
    try {
      const downloader = declarative
        ? createModelDownloader({ descriptor: options.modelDescriptor, sources: options.sources })
        : options.downloader;
      const model = createModelLoader({ downloader, modelFactory: options.modelFactory });
      loader = () => model.load();
    } catch (error) {
      visionConfigFail(error instanceof Error ? error.message : String(error));
    }
    modelOptions = { ...options, loader };
  }
  let registry: VisionProviderRegistry;
  if (options.registry !== undefined) {
    const conflicts = [
      'providers', 'provider', 'florence', 'model', 'loader', 'annotate',
      'downloader', 'modelFactory', 'modelDescriptor', 'sources', 'capabilities', 'ranker',
      'loadTimeoutMs', 'taskTimeoutMs',
    ].filter((key) => options[key] !== undefined);
    if (conflicts.length > 0) {
      visionConfigFail(`vision registry cannot be combined with ${conflicts.join(', ')}`);
    }
    const raw = options.registry;
    if (!isPlainObject(raw) || typeof raw.register !== 'function' || typeof raw.resolve !== 'function'
      || typeof raw.annotate !== 'function') {
      visionConfigFail('vision registry must implement register, resolve and annotate');
    }
    registry = raw as unknown as VisionProviderRegistry;
  } else {
    registry = buildRegistry(modelOptions);
  }

  const counts = { disabled: 0, absent: 0, ready: 0, degraded: 0, total: 0 };

  const annotate = async (input: unknown, request?: unknown): Promise<VisionOutcome> => {
    counts.total += 1;
    if (!enabled) {
      counts.disabled += 1;
      return Object.freeze({ status: 'disabled', providerId: null, reason: 'switch-off', annotation: null });
    }
    const result = await registry.annotate(
      input,
      request,
      providerId === undefined ? undefined : { providerId },
    );
    if (result.status === 'absent') counts.absent += 1;
    else if (result.status === 'ready') counts.ready += 1;
    else if (result.status === 'degraded') counts.degraded += 1;
    return result;
  };

  return Object.freeze({
    registry,
    status: (): boolean => enabled,
    setEnabled: (value: unknown): boolean => {
      enabled = resolveVisionSwitch(value);
      return enabled;
    },
    annotate,
    census: (): VisionCensus => Object.freeze({ ...counts }),
  });
}
