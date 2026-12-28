// Host-neutral memory runtime: an injected provider supplies near (device-local)
// and far (host-controlled) memory; the runtime normalizes, deduplicates,
// orders, caps and digests the merged result. Ticket semantics stay with the
// host: the runtime validates only the versioned reference shape, forwards the
// opaque token, and never merges local items from a rejected ticket.

import {
  AGUI_EVENT_TYPES,
  MEMORY_AGUI,
  MEMORY_ERRORS,
  MEMORY_LIMITS,
  MEMORY_ORIGIN_RANK,
  MEMORY_PROVIDER_CONTRACT,
  MEMORY_PROVIDER_FIELDS,
  MEMORY_PROVIDER_OPTIONAL_METHODS,
  MEMORY_PROVIDER_REQUIRED_METHODS,
  MEMORY_RESERVED_REQUEST_FIELDS,
  MEMORY_SCHEMA_VERSIONS,
  MEMORY_TICKET_ERRORS,
  MEMORY_USABLE_STATES,
} from '@agentix-e/operon-specs';
import type { JsonValue } from '@agentix-e/operon-specs';
import { hash } from './hash.js';

export class MemoryError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
    this.details = details;
  }
}

export type MemoryOrigin = 'local' | 'remote';
export type MemoryLocalStatus = 'disabled' | 'skipped' | 'merged';

export interface MemoryTicketReference {
  readonly schema: 'operon.memory.ticket/1';
  readonly token: string;
}

export interface MemoryRecallRequest {
  readonly contract: 'operon.memory.provider';
  readonly schema: 'operon.memory.request/1';
  readonly scope: MemoryOrigin;
  readonly query: string;
  readonly limit: number;
  readonly ticket: MemoryTicketReference | null;
  readonly owner: string | null;
  readonly deviceId: string | null;
  readonly context: JsonValue;
}

export interface MemoryProposeRequest {
  readonly contract: 'operon.memory.provider';
  readonly schema: 'operon.memory.request/1';
  readonly entry: Readonly<{ id: string | null; text: string }>;
  readonly owner: string | null;
  readonly deviceId: string | null;
  readonly context: JsonValue;
}

export interface MemoryProvider {
  name: string;
  recall(request: MemoryRecallRequest): unknown;
  describe?(): unknown;
  deviceId?(): unknown;
  ownerOf?(): unknown;
  propose?(request: MemoryProposeRequest): unknown;
}

export interface MemoryItem {
  readonly id: string;
  readonly text: string;
  readonly origin: MemoryOrigin;
  readonly score: number;
  readonly state: 'active';
}

export interface MemoryCounts {
  readonly local: number;
  readonly remote: number;
  readonly total: number;
  readonly unusable: number;
  readonly duplicates: number;
  readonly truncated: number;
}

export interface MemoryLocalState {
  readonly status: MemoryLocalStatus;
  readonly code: string | null;
}

export interface MemoryEnvelope {
  readonly ok: true;
  readonly schema: 'operon.memory.envelope/1';
  readonly query: string;
  readonly items: readonly MemoryItem[];
  readonly local: MemoryLocalState;
  readonly counts: MemoryCounts;
  readonly digest: string;
}

export interface MemoryDegraded {
  readonly ok: false;
  readonly degraded: true;
  readonly code: string;
  readonly cause: string | null;
}

export type MemoryRecallOutcome = MemoryEnvelope | MemoryDegraded;

export interface MemoryAudit {
  readonly counts: MemoryCounts;
  readonly digest: string;
}

export interface MemoryEnrichSuccess {
  readonly ok: true;
  readonly request: Readonly<Record<string, unknown>>;
  readonly memory: MemoryEnvelope;
  readonly audit: MemoryAudit;
}

export type MemoryEnrichOutcome = MemoryEnrichSuccess | MemoryDegraded;

export interface MemoryAnswerFrame {
  readonly type: 'cloud.event';
  readonly subject: string;
  readonly data: Readonly<{
    schema: 'operon.memory.answer/1';
    answerId: string;
    answer: JsonValue;
    memory: Readonly<{
      schema: 'operon.memory.envelope/1';
      items: readonly MemoryItem[];
      digest: string;
    }>;
  }>;
}

export interface MemoryAguiIgnored {
  readonly ok: true;
  readonly triggered: false;
  readonly reason: 'ignored-event' | 'duplicate';
  readonly eventId: string;
}

export interface MemoryAguiTriggered {
  readonly ok: true;
  readonly triggered: true;
  readonly eventId: string;
  readonly query: string;
  readonly memory: MemoryEnvelope;
  readonly frame: MemoryAnswerFrame;
}

export type MemoryAguiOutcome = MemoryAguiTriggered | MemoryAguiIgnored | MemoryDegraded;

export interface MemoryProposeSuccess {
  readonly ok: true;
  readonly admitted: boolean;
  readonly id: string | null;
  readonly reason: string | null;
}

export type MemoryProposeOutcome = MemoryProposeSuccess | MemoryDegraded;

export interface MemoryRuntime {
  readonly contract: 'operon.memory.provider';
  readonly providerName: string;
  readonly maxItems: number;
  recall(input: unknown): Promise<MemoryRecallOutcome>;
  enrichRequest(input: unknown): Promise<MemoryEnrichOutcome>;
  propose(input: unknown): Promise<MemoryProposeOutcome>;
  handleAguiEvent(event: unknown, options: unknown): Promise<MemoryAguiOutcome>;
}

export interface ReferenceMemoryTicket {
  token: string;
  query?: string;
  expiresAt?: number;
  used?: boolean;
  deviceId?: string;
}

export interface ReferenceMemoryProviderOptions {
  name?: string;
  remote?: readonly unknown[];
  local?: readonly unknown[];
  localRecall?: boolean;
  deviceId?: string | null;
  owner?: string | null;
  tickets?: readonly ReferenceMemoryTicket[];
  now?: number;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const causeText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function providerFail(cause: string): never {
  throw new MemoryError(MEMORY_ERRORS.PROVIDER_FAILED, 'memory provider failed', { cause });
}

function assertProvider(provider: unknown): asserts provider is MemoryProvider {
  if (!isPlainObject(provider)) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'memory provider must be an object');
  }
  const unknown = Object.keys(provider).filter((key) => !(MEMORY_PROVIDER_FIELDS as readonly string[]).includes(key));
  if (unknown.length > 0) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'memory provider has unknown fields', { unknown });
  }
  const name = provider.name;
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'memory provider needs a non-empty string name');
  }
  for (const method of MEMORY_PROVIDER_REQUIRED_METHODS) {
    const present = Object.hasOwn(provider, method) && provider[method] !== undefined;
    if (!present) {
      throw new MemoryError(MEMORY_ERRORS.PROVIDER_MISSING_METHOD, `memory provider is missing required method: ${method}`, { method });
    }
    if (typeof provider[method] !== 'function') {
      throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, `memory provider.${method} must be a function`, { method });
    }
  }
  for (const method of MEMORY_PROVIDER_OPTIONAL_METHODS) {
    const candidate = provider[method];
    if (candidate !== undefined && typeof candidate !== 'function') {
      throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, `memory provider.${method} must be a function`, { method });
    }
  }
}

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) deepFreeze(record[key]);
    Object.freeze(value);
  }
  return value;
};

const cloneJson = (value: unknown, code: string, label: string): JsonValue => {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch (error) {
    throw new MemoryError(code, `${label} must be JSON-serializable`, { cause: causeText(error) });
  }
};

const invokeProvider = async (label: string, call: () => unknown): Promise<unknown> => {
  try {
    return await call();
  } catch (error) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_FAILED, `memory provider ${label} failed`, { cause: causeText(error) });
  }
};

const degraded = (code: string, cause: string | null): MemoryDegraded =>
  Object.freeze({ ok: false as const, degraded: true as const, code, cause });

const failureOutcome = (error: unknown): MemoryDegraded => {
  if (error instanceof MemoryError && error.code === MEMORY_ERRORS.PROVIDER_FAILED) {
    return degraded(error.code, String(error.details.cause));
  }
  return degraded(MEMORY_ERRORS.PROVIDER_FAILED, causeText(error));
};

const readDescribe = async (provider: MemoryProvider): Promise<{ localRecall: boolean }> => {
  const describe = provider.describe;
  if (typeof describe !== 'function') return { localRecall: false };
  const raw = await invokeProvider('describe', () => describe.call(provider));
  if (!isPlainObject(raw)) providerFail('describe must return an object');
  const flag = raw.localRecall;
  if (flag === undefined) return { localRecall: false };
  if (typeof flag !== 'boolean') providerFail('describe().localRecall must be a boolean');
  return { localRecall: flag as boolean };
};

const readOptionalIdentity = async (provider: MemoryProvider, method: 'ownerOf' | 'deviceId'): Promise<string | null> => {
  const reader = provider[method];
  if (typeof reader !== 'function') return null;
  const raw = await invokeProvider(method, () => reader.call(provider));
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') providerFail(`${method} must return a string or null`);
  const text = raw as string;
  return text.trim().length === 0 ? null : text;
};

type TicketState =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'valid'; ref: MemoryTicketReference };

const classifyTicket = (raw: unknown): TicketState => {
  if (raw === undefined || raw === null) return { kind: 'missing' };
  if (!isPlainObject(raw)) return { kind: 'invalid' };
  const keys = Object.keys(raw);
  if (keys.some((key) => key !== 'schema' && key !== 'token')) return { kind: 'invalid' };
  if (raw.schema !== MEMORY_SCHEMA_VERSIONS.TICKET) return { kind: 'invalid' };
  const token = raw.token;
  if (typeof token !== 'string' || token.trim().length === 0 || token.length > MEMORY_LIMITS.maxTicketChars) {
    return { kind: 'invalid' };
  }
  return { kind: 'valid', ref: Object.freeze({ schema: MEMORY_SCHEMA_VERSIONS.TICKET, token }) };
};

interface ParsedRecallInput {
  query: string;
  ticket: unknown;
  context: JsonValue;
}

const parseRecallInput = (input: unknown): ParsedRecallInput => {
  if (!isPlainObject(input)) {
    throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'memory recall input must be an object');
  }
  const unknown = Object.keys(input).filter((key) => key !== 'query' && key !== 'ticket' && key !== 'context');
  if (unknown.length > 0) {
    throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'memory recall input has unknown fields', { unknown });
  }
  const query = input.query;
  if (typeof query !== 'string' || query.trim().length === 0 || query.length > MEMORY_LIMITS.maxQueryChars) {
    throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'memory recall needs a non-empty bounded query');
  }
  const context = deepFreeze(cloneJson(input.context, MEMORY_ERRORS.REQUEST_INVALID, 'context'));
  return { query, ticket: input.ticket, context };
};

interface NormalizedItems {
  items: MemoryItem[];
  unusable: number;
}

const normalizeItems = (rawItems: unknown, origin: MemoryOrigin): NormalizedItems => {
  if (!Array.isArray(rawItems)) providerFail('provider recall items must be an array');
  const items: MemoryItem[] = [];
  let unusable = 0;
  for (const raw of rawItems as readonly unknown[]) {
    if (!isPlainObject(raw)) providerFail('provider memory item must be an object');
    const record = raw as Record<string, unknown>;
    const id = record.id;
    if (typeof id !== 'string') providerFail('provider memory item id must be a string');
    const text = record.text;
    if (typeof text !== 'string') providerFail('provider memory item text must be a string');
    const state = record.state;
    if (state !== undefined && typeof state !== 'string') providerFail('provider memory item state must be a string');
    const score = record.score;
    if (score !== undefined && (typeof score !== 'number' || !Number.isFinite(score))) {
      providerFail('provider memory item score must be a finite number');
    }
    const usableState = state === undefined || (MEMORY_USABLE_STATES as readonly string[]).includes(state as string);
    const idOk = (id as string).trim().length > 0 && (id as string).length <= MEMORY_LIMITS.maxIdChars;
    const textOk = (text as string).trim().length > 0 && (text as string).length <= MEMORY_LIMITS.maxTextChars;
    if (!usableState || !idOk || !textOk) {
      unusable += 1;
      continue;
    }
    items.push(Object.freeze({
      id: id as string,
      text: text as string,
      origin,
      score: (score as number | undefined) ?? 0,
      state: 'active' as const,
    }));
  }
  return { items, unusable };
};

function parseRecallResult(raw: unknown, scope: 'remote'): { kind: 'items'; items: unknown };
function parseRecallResult(raw: unknown, scope: MemoryOrigin): { kind: 'items'; items: unknown } | { kind: 'skipped'; code: string };
function parseRecallResult(raw: unknown, scope: MemoryOrigin): { kind: 'items'; items: unknown } | { kind: 'skipped'; code: string } {
  if (!isPlainObject(raw)) providerFail('provider recall result must be an object');
  const hasItems = Object.hasOwn(raw, 'items') && raw.items !== undefined;
  const hasSkipped = Object.hasOwn(raw, 'skipped') && raw.skipped !== undefined;
  if (hasItems === hasSkipped) providerFail('provider recall result needs exactly one of items or skipped');
  if (hasItems) return { kind: 'items', items: raw.items };
  if (scope === 'remote') providerFail('remote recall cannot skip items');
  const skipped = raw.skipped;
  if (!isPlainObject(skipped)) providerFail('provider skipped result must be an object');
  const keys = Object.keys(skipped);
  if (keys.some((key) => key !== 'code' && key !== 'cause')) providerFail('provider skipped result has unknown fields');
  const code = skipped.code;
  if (typeof code !== 'string' || !(MEMORY_TICKET_ERRORS as readonly string[]).includes(code)) {
    providerFail('provider skipped code must be a ticket failure code');
  }
  const cause = skipped.cause;
  if (cause !== undefined && typeof cause !== 'string') providerFail('provider skipped cause must be a string');
  return { kind: 'skipped', code: code as string };
}

const compareItems = (left: MemoryItem, right: MemoryItem): number => {
  if (right.score !== left.score) return right.score - left.score;
  const rank = MEMORY_ORIGIN_RANK[left.origin] - MEMORY_ORIGIN_RANK[right.origin];
  if (rank !== 0) return rank;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  if (left.text !== right.text) return left.text < right.text ? -1 : 1;
  return 0;
};

const mergeItems = (
  remote: NormalizedItems,
  local: NormalizedItems | null,
  maxItems: number,
): { items: readonly MemoryItem[]; counts: MemoryCounts } => {
  const combined = [...remote.items, ...(local === null ? [] : local.items)];
  combined.sort(compareItems);
  const kept: MemoryItem[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  for (const item of combined) {
    if (seen.has(item.id)) {
      duplicates += 1;
      continue;
    }
    seen.add(item.id);
    kept.push(item);
  }
  const items = Object.freeze(kept.slice(0, maxItems));
  const truncated = kept.length - items.length;
  const localCount = items.filter((item) => item.origin === 'local').length;
  const counts = Object.freeze({
    local: localCount,
    remote: items.length - localCount,
    total: items.length,
    unusable: remote.unusable + (local === null ? 0 : local.unusable),
    duplicates,
    truncated,
  });
  return { items, counts };
};

interface MemoryRuntimeConfig {
  provider: MemoryProvider;
  maxItems: number;
}

const parseRuntimeOptions = (options: unknown): MemoryRuntimeConfig => {
  if (!isPlainObject(options)) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'createMemoryRuntime needs an options object');
  }
  const unknown = Object.keys(options).filter((key) => key !== 'provider' && key !== 'maxItems');
  if (unknown.length > 0) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'createMemoryRuntime options have unknown fields', { unknown });
  }
  const provider = options.provider;
  assertProvider(provider);
  const rawMax = options.maxItems;
  if (rawMax !== undefined && (typeof rawMax !== 'number' || !Number.isInteger(rawMax)
    || rawMax < 1 || rawMax > MEMORY_LIMITS.maxItems)) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, `maxItems must be an integer between 1 and ${MEMORY_LIMITS.maxItems}`);
  }
  return { provider, maxItems: (rawMax as number | undefined) ?? MEMORY_LIMITS.defaultMaxItems };
};

const providerRequest = (
  contract: typeof MEMORY_PROVIDER_CONTRACT,
  query: string,
  scope: MemoryOrigin,
  limit: number,
  ticket: MemoryTicketReference | null,
  owner: string | null,
  deviceId: string | null,
  context: JsonValue,
): MemoryRecallRequest => deepFreeze({
  contract,
  schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
  scope,
  query,
  limit,
  ticket,
  owner,
  deviceId,
  context,
}) as MemoryRecallRequest;

/**
 * Create a host-neutral memory runtime around an injected provider. Provider
 * shape errors throw at construction; provider runtime failures fail closed
 * (no partial items), while malformed caller input throws `E_MEMORY_REQUEST_INVALID`.
 */
export function createMemoryRuntime(options: unknown): MemoryRuntime {
  const { provider, maxItems } = parseRuntimeOptions(options);
  const seenAguiEvents = new Set<string>();

  const recallInternal = async (parsed: ParsedRecallInput): Promise<MemoryEnvelope> => {
    const described = await readDescribe(provider);
    const owner = await readOptionalIdentity(provider, 'ownerOf');
    const deviceId = await readOptionalIdentity(provider, 'deviceId');
    const localEnabled = described.localRecall && deviceId !== null;
    const ticket = classifyTicket(parsed.ticket);

    const remoteRequest = providerRequest(
      MEMORY_PROVIDER_CONTRACT, parsed.query, 'remote', maxItems, null, owner, deviceId, parsed.context,
    );
    const remoteRaw = await invokeProvider('recall', () => provider.recall.call(provider, remoteRequest));
    const remoteParsed = parseRecallResult(remoteRaw, 'remote');
    const remoteItems = normalizeItems(remoteParsed.items, 'remote');

    let localState: MemoryLocalState = Object.freeze({ status: 'disabled', code: null });
    let localItems: NormalizedItems | null = null;
    if (localEnabled) {
      if (ticket.kind === 'missing') {
        localState = Object.freeze({ status: 'skipped', code: MEMORY_ERRORS.TICKET_MISSING });
      } else if (ticket.kind === 'invalid') {
        localState = Object.freeze({ status: 'skipped', code: MEMORY_ERRORS.TICKET_INVALID });
      } else {
        const localRequest = providerRequest(
          MEMORY_PROVIDER_CONTRACT, parsed.query, 'local', maxItems, ticket.ref, owner, deviceId, parsed.context,
        );
        const localRaw = await invokeProvider('recall', () => provider.recall.call(provider, localRequest));
        const parsedLocal = parseRecallResult(localRaw, 'local');
        if (parsedLocal.kind === 'skipped') {
          localState = Object.freeze({ status: 'skipped', code: parsedLocal.code });
        } else {
          localItems = normalizeItems(parsedLocal.items, 'local');
          localState = Object.freeze({ status: 'merged', code: null });
        }
      }
    }

    const merged = mergeItems(remoteItems, localItems, maxItems);
    const digest = hash({ schema: MEMORY_SCHEMA_VERSIONS.ENVELOPE, query: parsed.query, items: merged.items });
    return Object.freeze({
      ok: true as const,
      schema: MEMORY_SCHEMA_VERSIONS.ENVELOPE,
      query: parsed.query,
      items: merged.items,
      local: localState,
      counts: merged.counts,
      digest,
    });
  };

  const runRecall = async (rawInput: unknown): Promise<MemoryRecallOutcome> => {
    const parsed = parseRecallInput(rawInput);
    try {
      return await recallInternal(parsed);
    } catch (error) {
      return failureOutcome(error);
    }
  };

  const parseEnrichInput = (input: unknown): { request: Record<string, unknown>; recall: ParsedRecallInput } => {
    if (!isPlainObject(input)) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'memory enrich input must be an object');
    }
    const unknown = Object.keys(input).filter((key) => key !== 'request' && key !== 'query' && key !== 'ticket' && key !== 'context');
    if (unknown.length > 0) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'memory enrich input has unknown fields', { unknown });
    }
    const request = input.request;
    if (!isPlainObject(request)) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'memory enrich input needs a request object');
    }
    const reserved = Object.keys(request).filter((key) => (MEMORY_RESERVED_REQUEST_FIELDS as readonly string[]).includes(key));
    if (reserved.length > 0) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'host request may not assert identity or memory', { fields: reserved });
    }
    const recall = parseRecallInput({ query: input.query, ticket: input.ticket, context: input.context });
    return { request, recall };
  };

  const enrichRequest = async (input: unknown): Promise<MemoryEnrichOutcome> => {
    const parsed = parseEnrichInput(input);
    let memory: MemoryEnvelope;
    try {
      memory = await recallInternal(parsed.recall);
    } catch (error) {
      return failureOutcome(error);
    }
    const original = deepFreeze(cloneJson(parsed.request, MEMORY_ERRORS.REQUEST_INVALID, 'request')) as Record<string, unknown>;
    const enriched = deepFreeze({
      ...original,
      memory: Object.freeze({
        schema: MEMORY_SCHEMA_VERSIONS.ENVELOPE,
        items: memory.items,
        digest: memory.digest,
      }),
    }) as Readonly<Record<string, unknown>>;
    return Object.freeze({
      ok: true as const,
      request: enriched,
      memory,
      audit: Object.freeze({ counts: memory.counts, digest: memory.digest }),
    });
  };

  const propose = async (input: unknown): Promise<MemoryProposeOutcome> => {
    if (!isPlainObject(input)) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'memory proposal input must be an object');
    }
    const unknown = Object.keys(input).filter((key) => key !== 'text' && key !== 'id' && key !== 'context');
    if (unknown.length > 0) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'memory proposal input has unknown fields', { unknown });
    }
    const text = input.text;
    if (typeof text !== 'string' || text.trim().length === 0 || text.length > MEMORY_LIMITS.maxTextChars) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'memory proposal needs non-empty bounded text');
    }
    const rawId = input.id;
    if (rawId !== undefined && rawId !== null
      && (typeof rawId !== 'string' || rawId.trim().length === 0 || rawId.length > MEMORY_LIMITS.maxIdChars)) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'memory proposal id must be a non-empty bounded string');
    }
    const id = (rawId as string | null | undefined) ?? null;
    const context = deepFreeze(cloneJson(input.context, MEMORY_ERRORS.REQUEST_INVALID, 'context'));
    const proposeFn = provider.propose;
    if (typeof proposeFn !== 'function') {
      return degraded(MEMORY_ERRORS.PROVIDER_MISSING_METHOD, 'memory provider has no propose method');
    }
    try {
      const owner = await readOptionalIdentity(provider, 'ownerOf');
      const deviceId = await readOptionalIdentity(provider, 'deviceId');
      const request = deepFreeze({
        contract: MEMORY_PROVIDER_CONTRACT,
        schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
        entry: Object.freeze({ id, text }),
        owner,
        deviceId,
        context,
      }) as MemoryProposeRequest;
      const raw = await invokeProvider('propose', () => proposeFn.call(provider, request));
      if (!isPlainObject(raw)) providerFail('provider propose result must be an object');
      const record = raw as Record<string, unknown>;
      const extra = Object.keys(record).filter((key) => key !== 'admitted' && key !== 'id' && key !== 'reason');
      if (extra.length > 0) providerFail('provider propose result has unknown fields');
      const admitted = record.admitted;
      if (typeof admitted !== 'boolean') providerFail('provider propose result needs a boolean admitted');
      const rawResultId = record.id;
      if (rawResultId !== undefined && rawResultId !== null && typeof rawResultId !== 'string') {
        providerFail('provider propose result id must be a string or null');
      }
      const rawReason = record.reason;
      if (rawReason !== undefined && rawReason !== null && typeof rawReason !== 'string') {
        providerFail('provider propose result reason must be a string or null');
      }
      return Object.freeze({
        ok: true as const,
        admitted: admitted as boolean,
        id: (rawResultId as string | null | undefined) ?? null,
        reason: (rawReason as string | null | undefined) ?? null,
      });
    } catch (error) {
      return failureOutcome(error);
    }
  };

  const handleAguiEvent = async (event: unknown, options: unknown): Promise<MemoryAguiOutcome> => {
    if (!isPlainObject(event)) {
      throw new MemoryError(MEMORY_ERRORS.EVENT_INVALID, 'AG-UI event must be an object');
    }
    const type = event.type;
    if (typeof type !== 'string' || !(AGUI_EVENT_TYPES as readonly string[]).includes(type)) {
      throw new MemoryError(MEMORY_ERRORS.EVENT_INVALID, 'AG-UI event type is not known', { type });
    }
    const name = event.name;
    const value = event.value;
    const eventId = hash({
      schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
      runId: event.runId ?? null,
      type,
      name: name ?? null,
      value: value ?? null,
    }).slice(0, 24);
    if (type !== 'CUSTOM' || name !== MEMORY_AGUI.TRIGGER_NAME) {
      return Object.freeze({ ok: true as const, triggered: false as const, reason: 'ignored-event' as const, eventId });
    }
    if (!isPlainObject(value)) {
      throw new MemoryError(MEMORY_ERRORS.EVENT_INVALID, 'on_interrupt event needs an object value');
    }
    const query = value.query;
    if (typeof query !== 'string' || query.trim().length === 0 || query.length > MEMORY_LIMITS.maxQueryChars) {
      throw new MemoryError(MEMORY_ERRORS.EVENT_INVALID, 'on_interrupt event needs a non-empty bounded query');
    }
    if (!isPlainObject(options)) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'AG-UI answer options must be an object');
    }
    const unknown = Object.keys(options).filter((key) =>
      key !== 'subject' && key !== 'answerId' && key !== 'answer' && key !== 'ticket' && key !== 'context');
    if (unknown.length > 0) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'AG-UI answer options have unknown fields', { unknown });
    }
    const subject = options.subject;
    const answerId = options.answerId;
    if (typeof subject !== 'string' || subject.trim().length === 0) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'AG-UI answer options need a non-empty subject');
    }
    if (typeof answerId !== 'string' || answerId.trim().length === 0) {
      throw new MemoryError(MEMORY_ERRORS.REQUEST_INVALID, 'AG-UI answer options need a non-empty answerId');
    }
    if (seenAguiEvents.has(eventId)) {
      return Object.freeze({ ok: true as const, triggered: false as const, reason: 'duplicate' as const, eventId });
    }
    const outcome = await runRecall({ query, ticket: options.ticket, context: options.context });
    seenAguiEvents.add(eventId);
    if (!outcome.ok) return Object.freeze({ ...outcome, eventId });
    const frame = fromAnswer({
      subject,
      answerId,
      answer: options.answer,
      memory: outcome,
    });
    return Object.freeze({
      ok: true as const,
      triggered: true as const,
      eventId,
      query,
      memory: outcome,
      frame,
    });
  };

  return Object.freeze({
    contract: MEMORY_PROVIDER_CONTRACT,
    providerName: provider.name,
    maxItems,
    recall: runRecall,
    enrichRequest,
    propose,
    handleAguiEvent,
  });
}

/**
 * Build the `cloud.event` answer frame from an answer and a normalized memory
 * envelope: `{ type, subject, data: { schema, answerId, answer, memory } }`.
 * Invalid input throws `E_MEMORY_ANSWER_INVALID`.
 */
export function fromAnswer(input: unknown): MemoryAnswerFrame {
  if (!isPlainObject(input)) {
    throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame input must be an object');
  }
  const unknown = Object.keys(input).filter((key) =>
    key !== 'subject' && key !== 'answerId' && key !== 'answer' && key !== 'memory');
  if (unknown.length > 0) {
    throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame input has unknown fields', { unknown });
  }
  const subject = input.subject;
  const answerId = input.answerId;
  if (typeof subject !== 'string' || subject.trim().length === 0) {
    throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame needs a non-empty subject');
  }
  if (typeof answerId !== 'string' || answerId.trim().length === 0) {
    throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame needs a non-empty answerId');
  }
  const memory = input.memory;
  if (!isPlainObject(memory)) {
    throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame needs a memory envelope');
  }
  if (memory.schema !== MEMORY_SCHEMA_VERSIONS.ENVELOPE) {
    throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame memory schema is not supported');
  }
  const digest = memory.digest;
  if (typeof digest !== 'string' || digest.length === 0) {
    throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame memory needs a digest');
  }
  const rawItems = memory.items;
  if (!Array.isArray(rawItems)) {
    throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame memory items must be an array');
  }
  const items: MemoryItem[] = [];
  for (const raw of rawItems as readonly unknown[]) {
    if (!isPlainObject(raw)) {
      throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame memory item must be an object');
    }
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== 'string' || typeof item.text !== 'string') {
      throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame memory item needs id and text');
    }
    if (item.origin !== 'local' && item.origin !== 'remote') {
      throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame memory item origin is not supported');
    }
    if (typeof item.score !== 'number' || !Number.isFinite(item.score) || item.state !== 'active') {
      throw new MemoryError(MEMORY_ERRORS.ANSWER_INVALID, 'answer frame memory item is not normalized');
    }
    items.push(Object.freeze({
      id: item.id,
      text: item.text,
      origin: item.origin,
      score: item.score,
      state: 'active' as const,
    }));
  }
  const answer = cloneJson(input.answer, MEMORY_ERRORS.ANSWER_INVALID, 'answer');
  return Object.freeze({
    type: MEMORY_AGUI.ANSWER_TYPE,
    subject,
    data: Object.freeze({
      schema: MEMORY_SCHEMA_VERSIONS.ANSWER,
      answerId,
      answer,
      memory: Object.freeze({
        schema: MEMORY_SCHEMA_VERSIONS.ENVELOPE,
        items: Object.freeze(items),
        digest,
      }),
    }),
  });
}

const optionalText = (value: unknown, label: string): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, `reference memory provider ${label} must be a string or null`);
  return value;
};

/**
 * Minimal host-agnostic reference provider for conformance tests and examples.
 * It holds items in memory and redeems single-use host tickets; production
 * providers replace it without touching the runtime contract.
 */
export function createReferenceMemoryProvider(options: unknown = {}): MemoryProvider {
  if (!isPlainObject(options)) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory provider options must be an object');
  }
  const allowed = ['name', 'remote', 'local', 'localRecall', 'deviceId', 'owner', 'tickets', 'now'];
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory provider options have unknown fields', { unknown });
  }
  const rawName = options.name;
  const name = rawName === undefined ? 'reference-memory' : rawName;
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory provider name must be non-empty');
  }
  const remote = options.remote === undefined ? [] : options.remote;
  if (!Array.isArray(remote)) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory provider remote must be an array');
  }
  const local = options.local === undefined ? [] : options.local;
  if (!Array.isArray(local)) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory provider local must be an array');
  }
  const localRecall = options.localRecall === undefined ? false : options.localRecall;
  if (typeof localRecall !== 'boolean') {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory provider localRecall must be a boolean');
  }
  const deviceId = optionalText(options.deviceId, 'deviceId');
  const owner = optionalText(options.owner, 'owner');
  const now = options.now === undefined ? 0 : options.now;
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory provider now must be a finite number');
  }
  const rawTickets = options.tickets === undefined ? [] : options.tickets;
  if (!Array.isArray(rawTickets)) {
    throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory provider tickets must be an array');
  }
  const tickets = new Map<string, { query?: string; expiresAt?: number; used: boolean; deviceId?: string }>();
  for (const rawTicket of rawTickets as readonly unknown[]) {
    if (!isPlainObject(rawTicket)) {
      throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory ticket must be an object');
    }
    const ticket = rawTicket as Record<string, unknown>;
    const token = ticket.token;
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory ticket needs a non-empty token');
    }
    const query = ticket.query;
    if (query !== undefined && typeof query !== 'string') {
      throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory ticket query must be a string');
    }
    const expiresAt = ticket.expiresAt;
    if (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))) {
      throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory ticket expiresAt must be a finite number');
    }
    const used = ticket.used;
    if (used !== undefined && typeof used !== 'boolean') {
      throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory ticket used must be a boolean');
    }
    const boundDevice = ticket.deviceId;
    if (boundDevice !== undefined && (typeof boundDevice !== 'string' || boundDevice.trim().length === 0)) {
      throw new MemoryError(MEMORY_ERRORS.PROVIDER_INVALID, 'reference memory ticket deviceId must be a non-empty string');
    }
    tickets.set(token, {
      ...(query !== undefined ? { query: query as string } : {}),
      ...(expiresAt !== undefined ? { expiresAt: expiresAt as number } : {}),
      used: (used as boolean | undefined) ?? false,
      ...(boundDevice !== undefined ? { deviceId: boundDevice as string } : {}),
    });
  }
  let nextProposalId = 0;
  return {
    name,
    recall(request: MemoryRecallRequest): unknown {
      const scope = isPlainObject(request) ? request.scope : null;
      if (scope === 'remote') return { items: [...remote] };
      if (scope !== 'local') return { skipped: { code: MEMORY_ERRORS.TICKET_INVALID } };
      const ticket: unknown = request.ticket;
      if (ticket === null || ticket === undefined) return { skipped: { code: MEMORY_ERRORS.TICKET_MISSING } };
      if (!isPlainObject(ticket) || typeof ticket.token !== 'string' || ticket.token.length === 0) {
        return { skipped: { code: MEMORY_ERRORS.TICKET_INVALID } };
      }
      const entry = tickets.get(ticket.token);
      if (entry === undefined) return { skipped: { code: MEMORY_ERRORS.TICKET_INVALID } };
      if (entry.deviceId !== undefined && entry.deviceId !== deviceId) {
        return { skipped: { code: MEMORY_ERRORS.TICKET_INVALID } };
      }
      if (entry.query !== undefined && entry.query !== request.query) {
        return { skipped: { code: MEMORY_ERRORS.TICKET_INVALID } };
      }
      if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
        return { skipped: { code: MEMORY_ERRORS.TICKET_EXPIRED } };
      }
      if (entry.used) return { skipped: { code: MEMORY_ERRORS.TICKET_REPLAYED } };
      entry.used = true;
      return { items: [...local] };
    },
    describe(): unknown {
      return { localRecall };
    },
    deviceId(): unknown {
      return deviceId;
    },
    ownerOf(): unknown {
      return owner;
    },
    propose(request: MemoryProposeRequest): unknown {
      if (!isPlainObject(request) || !isPlainObject(request.entry) || typeof request.entry.text !== 'string') {
        return { admitted: false, id: null, reason: 'invalid-entry' };
      }
      const entry = request.entry;
      const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : `reference-memory-${nextProposalId += 1}`;
      return { admitted: true, id, reason: null };
    },
  };
}
