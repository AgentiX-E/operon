// Vision text provider contract (`operon.vision.text/1`) and the provider
// registry. No inference framework is imported here: providers receive their
// inference entry (a Florence-2 runner, an HTTP client or a host callback)
// through options. Every failure is a closed outcome - `absent` for loading
// problems and `degraded` for annotation problems - so a host never loses its
// observation to a broken vision model.

import {
  VISION_ANNOTATION_SCHEMA, VISION_CAPABILITIES, VISION_PROVIDER_ERRORS, VISION_TEXT_CONTRACT,
  normalizeVisionAnnotation, normalizeVisionInput, normalizeVisionRequest,
} from '@agentix-e/operon-specs';
import type {
  VisionAnnotation, VisionCapability, VisionImageInput, VisionInput, VisionOcrItem,
  VisionRegion, VisionRequest,
} from '@agentix-e/operon-specs';

export class VisionProviderError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'VisionProviderError';
    this.code = code;
    this.details = details;
  }
}

export const VISION_PROVIDER_DEFAULTS = Object.freeze({
  loadTimeoutMs: 30000,
  taskTimeoutMs: 30000,
});

export interface VisionProvider {
  readonly id: string;
  readonly contract?: string;
  readonly modelId?: string;
  readonly kind?: 'local' | 'remote' | 'custom';
  readonly capabilities?: readonly VisionCapability[];
  load?(): unknown;
  annotate(input: VisionInput, request?: VisionRequest): unknown;
}

export interface VisionOutcome {
  readonly status: 'disabled' | 'absent' | 'ready' | 'degraded';
  readonly providerId: string | null;
  readonly reason: string | null;
  readonly annotation: VisionAnnotation | null;
}

export interface VisionResolveRequest {
  readonly providerId?: string;
  readonly tasks?: readonly VisionCapability[];
}

export type VisionRanker = (
  candidates: readonly VisionProvider[],
  request: VisionRequest,
) => readonly VisionProvider[];

export interface VisionRegistryOptions {
  readonly loadTimeoutMs?: number;
  readonly taskTimeoutMs?: number;
  readonly ranker?: VisionRanker;
}

export interface VisionRegistryAnnotateOptions {
  readonly providerId?: string;
}

export interface VisionProviderRegistry {
  list(): readonly VisionProvider[];
  register(provider: unknown): VisionProvider;
  resolve(request?: unknown): VisionProvider | null;
  annotate(input: unknown, request?: unknown, options?: unknown): Promise<VisionOutcome>;
}

const KIND_ORDER = Object.freeze(['local', 'custom', 'remote'] as const);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function providerFail(code: string, message: string): VisionProviderError {
  return new VisionProviderError(code, message);
}

function validateCapabilities(raw: unknown): readonly VisionCapability[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, 'vision provider capabilities must be a non-empty array');
  }
  if (raw.length > VISION_CAPABILITIES.length) {
    throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, 'vision provider capabilities has too many items');
  }
  const caps: VisionCapability[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !(VISION_CAPABILITIES as readonly string[]).includes(item)) {
      throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, `unknown vision capability ${String(item)}`);
    }
    if (caps.includes(item as VisionCapability)) {
      throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, `duplicate vision capability ${item}`);
    }
    caps.push(item as VisionCapability);
  }
  return Object.freeze(caps);
}

function validateProvider(raw: unknown): VisionProvider {
  if (!isPlainObject(raw)) {
    throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, 'vision provider must be an object');
  }
  const id = raw.id;
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128) {
    throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, 'vision provider needs a non-empty id');
  }
  if (typeof raw.annotate !== 'function') {
    throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, 'vision provider needs an annotate function');
  }
  if (raw.contract !== undefined && raw.contract !== VISION_TEXT_CONTRACT) {
    throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, `vision provider contract must be ${VISION_TEXT_CONTRACT}`);
  }
  if (raw.modelId !== undefined && (typeof raw.modelId !== 'string' || raw.modelId.trim().length === 0)) {
    throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, 'vision provider modelId must be a non-empty string');
  }
  if (raw.load !== undefined && typeof raw.load !== 'function') {
    throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, 'vision provider load must be a function');
  }
  if (raw.kind !== undefined && raw.kind !== 'local' && raw.kind !== 'custom' && raw.kind !== 'remote') {
    throw providerFail(VISION_PROVIDER_ERRORS.SHAPE, 'vision provider kind must be local, custom or remote');
  }
  if (raw.capabilities !== undefined) validateCapabilities(raw.capabilities);
  return raw as unknown as VisionProvider;
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function positiveLimit(value: unknown, fallback: number, what: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 600000) {
    throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, `${what} must be an integer in [1, 600000]`);
  }
  return value as number;
}

function defaultRank(candidates: readonly VisionProvider[]): readonly VisionProvider[] {
  const keyOf = (provider: VisionProvider): string => {
    const kind = provider.kind ?? 'custom';
    const caps = provider.capabilities === undefined ? 1 : provider.capabilities.length;
    return `${KIND_ORDER.indexOf(kind)}:${String(999 - caps).padStart(3, '0')}:${provider.id}`;
  };
  return [...candidates].sort((left, right) => keyOf(left).localeCompare(keyOf(right)));
}

function supports(provider: VisionProvider, tasks: readonly VisionCapability[]): boolean {
  const capabilities = provider.capabilities ?? ['caption'];
  return tasks.every((task) => capabilities.includes(task));
}

function outcome(
  status: VisionOutcome['status'],
  providerId: string | null,
  reason: string | null,
  annotation: VisionAnnotation | null,
): VisionOutcome {
  return Object.freeze({ status, providerId, reason, annotation });
}

export function createVisionProviderRegistry(
  initialProviders: unknown = [],
  options: unknown = {},
): VisionProviderRegistry {
  if (!isPlainObject(options)) {
    throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'vision registry options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'loadTimeoutMs' && key !== 'taskTimeoutMs' && key !== 'ranker') {
      throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, `vision registry options carry unknown field ${key}`);
    }
  }
  const loadTimeoutMs = positiveLimit(options.loadTimeoutMs, VISION_PROVIDER_DEFAULTS.loadTimeoutMs, 'loadTimeoutMs');
  const taskTimeoutMs = positiveLimit(options.taskTimeoutMs, VISION_PROVIDER_DEFAULTS.taskTimeoutMs, 'taskTimeoutMs');
  if (options.ranker !== undefined && typeof options.ranker !== 'function') {
    throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'vision registry ranker must be a function');
  }
  const ranker = (options.ranker ?? defaultRank) as VisionRanker;
  if (!Array.isArray(initialProviders)) {
    throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'vision registry providers must be an array');
  }
  const providers = new Map<string, VisionProvider>();

  const register = (raw: unknown): VisionProvider => {
    const provider = validateProvider(raw);
    if (providers.has(provider.id)) {
      throw providerFail(VISION_PROVIDER_ERRORS.DUPLICATE, `vision provider ${provider.id} is already registered`);
    }
    providers.set(provider.id, provider);
    return provider;
  };

  for (const provider of initialProviders) register(provider);

  const resolve = (raw?: unknown): VisionProvider | null => {
    let tasks: readonly VisionCapability[] = Object.freeze(['caption'] as VisionCapability[]);
    let providerId: string | undefined;
    if (raw !== undefined && raw !== null) {
      if (!isPlainObject(raw)) {
        throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'vision resolve request must be an object');
      }
      for (const key of Object.keys(raw)) {
        if (key !== 'providerId' && key !== 'tasks') {
          throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, `vision resolve request carries unknown field ${key}`);
        }
      }
      try {
        const request = normalizeVisionRequest(raw.tasks === undefined ? undefined : { tasks: raw.tasks });
        tasks = request.tasks;
      } catch (error) {
        throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, `invalid vision resolve request: ${errorMessage(error)}`);
      }
      if (raw.providerId !== undefined) {
        if (typeof raw.providerId !== 'string' || raw.providerId.trim().length === 0) {
          throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'vision resolve providerId must be a non-empty string');
        }
        providerId = raw.providerId;
      }
    }
    if (providerId !== undefined) {
      const exact = providers.get(providerId);
      return exact !== undefined && supports(exact, tasks) ? exact : null;
    }
    const capable = [...providers.values()].filter((provider) => supports(provider, tasks));
    if (capable.length === 0) return null;
    const ordered = ranker(capable, { tasks });
    if (!Array.isArray(ordered)) {
      throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'vision registry ranker must return an array');
    }
    const chosen = ordered[0] as VisionProvider | undefined;
    return chosen === undefined ? null : chosen;
  };

  const annotate = async (
    rawInput: unknown,
    rawRequest?: unknown,
    rawOptions?: unknown,
  ): Promise<VisionOutcome> => {
    let providerId: string | undefined;
    if (rawOptions !== undefined) {
      if (!isPlainObject(rawOptions)) {
        throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'vision annotate options must be an object');
      }
      for (const key of Object.keys(rawOptions)) {
        if (key !== 'providerId') {
          throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, `vision annotate options carry unknown field ${key}`);
        }
      }
      if (rawOptions.providerId !== undefined) {
        if (typeof rawOptions.providerId !== 'string' || rawOptions.providerId.trim().length === 0) {
          throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'vision annotate providerId must be a non-empty string');
        }
        providerId = rawOptions.providerId;
      }
    }
    let input: VisionInput;
    let request: VisionRequest;
    try {
      input = normalizeVisionInput(rawInput);
      request = normalizeVisionRequest(rawRequest);
    } catch (error) {
      throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, `invalid vision input: ${errorMessage(error)}`);
    }
    const provider = resolve(providerId === undefined ? { tasks: request.tasks } : { providerId, tasks: request.tasks });
    if (provider === null) return outcome('absent', null, 'no-provider', null);
    const kind = provider.kind ?? 'custom';
    if (kind === 'local' && provider.load === undefined) {
      return outcome('absent', provider.id, 'no-loader', null);
    }
    if (provider.load !== undefined) {
      try {
        await withTimeout(Promise.resolve().then(() => provider.load!()), loadTimeoutMs, 'vision loader');
      } catch (error) {
        return outcome('absent', provider.id, `load-failed:${errorMessage(error)}`, null);
      }
    }
    let raw: unknown;
    try {
      raw = await withTimeout(
        Promise.resolve().then(() => provider.annotate(input, request)),
        taskTimeoutMs,
        'vision annotation',
      );
    } catch (error) {
      return outcome('degraded', provider.id, `task-failed:${errorMessage(error)}`, null);
    }
    try {
      return outcome('ready', provider.id, null, normalizeVisionAnnotation(raw));
    } catch (error) {
      return outcome('degraded', provider.id, errorMessage(error), null);
    }
  };

  return Object.freeze({
    list: (): readonly VisionProvider[] => Object.freeze([...providers.values()]),
    register,
    resolve,
    annotate,
  });
}

export interface Florence2RunnerRequest {
  readonly task: VisionCapability;
  readonly prompt: string;
  readonly input: VisionImageInput;
  readonly maxTokens?: number;
  readonly locale?: string;
}

export interface Florence2Runner {
  run(request: Florence2RunnerRequest): unknown;
  ready?(): unknown;
}

export interface Florence2VisionOptions {
  readonly id?: string;
  readonly modelId?: string;
  readonly kind?: 'local' | 'remote' | 'custom';
  readonly capabilities?: readonly VisionCapability[];
  readonly runner: unknown;
}

export const FLORENCE2_DEFAULTS = Object.freeze({
  id: 'florence-2-base-ft',
  modelId: 'florence-2-base-ft',
});

const FLORENCE_PROMPTS: Record<VisionCapability, string> = Object.freeze({
  caption: '<CAPTION>',
  ocr: '<OCR>',
  labels: '<OD>',
  regions: '<DENSE_REGION_CAPTION>',
  grounding: '<CAPTION_TO_PHRASE_GROUNDING>',
});

function florenceFail(message: string): VisionProviderError {
  return new VisionProviderError(VISION_PROVIDER_ERRORS.FAILED, message);
}

function listOf(result: unknown, key: string): readonly unknown[] {
  let items: readonly unknown[];
  if (Array.isArray(result)) items = result;
  else if (isPlainObject(result) && Array.isArray(result[key])) items = result[key] as readonly unknown[];
  else if (typeof result === 'string') {
    items = result.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  } else if (isPlainObject(result) && typeof result[key] === 'string') {
    items = result[key].split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  } else {
    throw florenceFail(`florence ${key} result must be a string, array or { ${key} }`);
  }
  if (items.length === 0) throw florenceFail(`florence ${key} result is empty`);
  return items;
}

function parseCaption(result: unknown): string {
  let text = '';
  if (typeof result === 'string') text = result.trim();
  else if (isPlainObject(result) && typeof result.caption === 'string') text = result.caption.trim();
  if (text.length === 0) throw florenceFail('florence caption result must be a non-empty string');
  return text;
}

function parseOcr(result: unknown): VisionOcrItem[] {
  return listOf(result, 'ocr').map((item) => {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text.length === 0) throw florenceFail('florence ocr line must not be empty');
      return { text };
    }
    if (isPlainObject(item) && typeof item.text === 'string' && item.text.trim().length > 0) {
      const text = item.text.trim();
      return item.box === undefined ? { text } : { text, box: item.box as NonNullable<VisionOcrItem['box']> };
    }
    throw florenceFail('florence ocr entries must be strings or { text, box? }');
  });
}

function parseLabels(result: unknown): string[] {
  const labels = listOf(result, 'labels').map((item) => (typeof item === 'string' ? item.trim() : ''));
  if (labels.some((label) => label.length === 0)) {
    throw florenceFail('florence labels result must contain non-empty strings');
  }
  return labels;
}

function parseRegions(result: unknown, task: 'regions' | 'grounding'): VisionRegion[] {
  return listOf(result, task).map((item) => {
    if (!isPlainObject(item) || typeof item.label !== 'string' || item.label.trim().length === 0) {
      throw florenceFail(`florence ${task} entries need a label`);
    }
    const box = item.box !== undefined
      ? item.box
      : { x: item.x, y: item.y, width: item.width, height: item.height };
    return { label: item.label.trim(), box } as VisionRegion;
  });
}

/** Build a FLORENCE-2 provider over an injected inference runner. */
export function createFlorence2VisionProvider(options: unknown = {}): VisionProvider {
  if (!isPlainObject(options)) {
    throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'florence provider needs an options object');
  }
  for (const key of Object.keys(options)) {
    if (!['id', 'modelId', 'kind', 'capabilities', 'runner'].includes(key)) {
      throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, `florence provider carries unknown field ${key}`);
    }
  }
  const id = options.id === undefined ? FLORENCE2_DEFAULTS.id : options.id;
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128) {
    throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'florence provider id must be a non-empty string');
  }
  const modelId = options.modelId === undefined ? id : options.modelId;
  if (typeof modelId !== 'string' || modelId.trim().length === 0 || modelId.length > 128) {
    throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'florence provider modelId must be a non-empty string');
  }
  const kind = options.kind === undefined ? 'local' : options.kind;
  if (kind !== 'local' && kind !== 'remote' && kind !== 'custom') {
    throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'florence provider kind must be local, custom or remote');
  }
  let capabilities: readonly VisionCapability[];
  if (options.capabilities === undefined) capabilities = VISION_CAPABILITIES;
  else {
    try {
      capabilities = validateCapabilities(options.capabilities);
    } catch (error) {
      throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, errorMessage(error));
    }
  }
  if (!isPlainObject(options.runner) || typeof options.runner.run !== 'function') {
    throw providerFail(VISION_PROVIDER_ERRORS.CONFIG, 'florence provider needs a runner with run()');
  }
  const runner = options.runner as unknown as Florence2Runner;

  const annotate = async (rawInput: unknown, rawRequest?: unknown): Promise<VisionAnnotation> => {
    const input = normalizeVisionInput(rawInput);
    const request = normalizeVisionRequest(rawRequest);
    const images = input.kind === 'frames' ? input.frames : [input];
    const captions: string[] = [];
    const ocr: VisionOcrItem[] = [];
    const labels = new Set<string>();
    const regions: VisionRegion[] = [];
    const grounding: VisionRegion[] = [];
    for (const image of images) {
      for (const task of request.tasks) {
        const runRequest: Florence2RunnerRequest = {
          task,
          prompt: FLORENCE_PROMPTS[task],
          input: image,
          ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
          ...(request.locale === undefined ? {} : { locale: request.locale }),
        };
        const result = await Promise.resolve().then(() => runner.run(runRequest));
        if (task === 'caption') captions.push(parseCaption(result));
        else if (task === 'ocr') ocr.push(...parseOcr(result));
        else if (task === 'labels') for (const label of parseLabels(result)) labels.add(label);
        else {
          const parsed = parseRegions(result, task);
          if (task === 'regions') regions.push(...parsed);
          else grounding.push(...parsed);
        }
      }
    }
    const payload: Record<string, unknown> = {
      schema: VISION_ANNOTATION_SCHEMA,
      providerId: id,
      capabilities: request.tasks,
    };
    if (captions.length > 0) payload.caption = captions.join('\n');
    if (ocr.length > 0) payload.ocr = ocr;
    if (labels.size > 0) payload.labels = [...labels];
    if (regions.length > 0) payload.regions = regions;
    if (grounding.length > 0) payload.grounding = grounding;
    return normalizeVisionAnnotation(payload);
  };

  return Object.freeze({
    id,
    contract: VISION_TEXT_CONTRACT,
    modelId,
    kind,
    capabilities,
    load: (): unknown => Promise.resolve().then(
      () => (typeof runner.ready === 'function' ? runner.ready() : runner),
    ),
    annotate,
  });
}
