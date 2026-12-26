// Durable server-side memory host over the node journal.
//
// The host owns the far (server) side of the dual-memory runtime. Entries,
// single-use recall tickets and ticket redemptions are journal records, so
// they survive a restart and reuse the storage idempotency fold every other
// node write goes through. `provider` satisfies the host-neutral
// `operon.memory.provider` contract structurally — the node package never
// imports the agent runtime — and `issueTicket` stays beside it so a host can
// hand an opaque ticket reference to a browser without exposing the journal.
//
// Ticket semantics are the host's: a ticket may bind a query, a device and an
// expiry instant; redemption is a durable journal append under an intent
// idempotency key, so a concurrent or repeated redemption answers
// `E_MEMORY_TICKET_REPLAYED` instead of releasing the local scope twice.

import { randomUUID } from 'node:crypto';
import {
  MEMORY_ERRORS, MEMORY_LIMITS, MEMORY_PROVIDER_CONTRACT, MEMORY_SCHEMA_VERSIONS,
  createMemoryRecallRanker,
} from '@agentix-e/operon-specs';
import type {
  JsonValue, MemoryEmbedder, MemoryRecallRanker, Position, StoragePort, StorageReceipt,
} from '@agentix-e/operon-specs';
import { NODE_ERRORS, NodeError } from './errors.js';
import { hash } from './hash.js';

export const NODE_MEMORY_KINDS = Object.freeze({
  ENTRY: 'memory.entry',
  TICKET: 'memory.ticket',
  REDEEM: 'memory.ticket.redeem',
} as const);

export interface NodeMemoryTicketReference {
  readonly schema: 'operon.memory.ticket/1';
  readonly token: string;
}

export interface NodeMemoryRecallRequest {
  readonly contract: typeof MEMORY_PROVIDER_CONTRACT;
  readonly schema: 'operon.memory.request/1';
  readonly scope: 'local' | 'remote';
  readonly query: string;
  readonly limit: number;
  readonly ticket: NodeMemoryTicketReference | null;
  readonly owner: string | null;
  readonly deviceId: string | null;
  readonly context: JsonValue;
}

export interface NodeMemoryProposeRequest {
  readonly contract: typeof MEMORY_PROVIDER_CONTRACT;
  readonly schema: 'operon.memory.request/1';
  readonly entry: Readonly<{ id: string | null; text: string }>;
  readonly owner: string | null;
  readonly deviceId: string | null;
  readonly context: JsonValue;
}

export interface NodeMemoryItem {
  readonly id: string;
  readonly text: string;
  readonly score: number;
  readonly state: 'active';
}

export interface NodeMemoryProviderFields {
  readonly name: string;
  recall(request: unknown): Promise<unknown>;
  propose(request: unknown): Promise<unknown>;
  describe(): Readonly<{ localRecall: boolean }>;
  deviceId(): string | null;
  ownerOf(): string | null;
}

export interface NodeMemoryHost {
  readonly provider: NodeMemoryProviderFields;
  issueTicket(input?: unknown): Promise<NodeMemoryTicketReference>;
}

export interface NodeMemoryBackendRecall {
  readonly query: string;
  readonly limit: number;
  readonly owner: string | null;
  readonly deviceId: string | null;
  readonly context: JsonValue;
}

export interface NodeMemoryBackendPropose {
  readonly id: string | null;
  readonly text: string;
  readonly owner: string | null;
  readonly deviceId: string | null;
  readonly context: JsonValue;
}

export interface NodeMemoryDecision {
  readonly admitted: boolean;
  readonly id: string | null;
  readonly reason: string;
}

/**
 * Content backend injected into the node memory host. The host keeps the
 * envelope, ticket authority and journal bookkeeping; the backend stores and
 * ranks the entries themselves (the built-in journal backend, or a host-linked
 * session memory backend).
 */
export interface NodeMemoryBackend {
  recall(request: NodeMemoryBackendRecall): Promise<readonly NodeMemoryItem[]> | readonly NodeMemoryItem[];
  propose(request: NodeMemoryBackendPropose): Promise<NodeMemoryDecision> | NodeMemoryDecision;
}

export interface NodeMemoryHostOptions {
  readonly storage: Pick<StoragePort, 'append' | 'read'>;
  readonly backend?: NodeMemoryBackend;
  // Optional embedding provider for the built-in journal backend: when present
  // recall fuses BM25 with cosine similarity through RRF.
  readonly embedder?: MemoryEmbedder;
  readonly epoch?: number;
  readonly name?: string;
  readonly owner?: string | null;
  readonly deviceId?: string | null;
  readonly now?: () => number;
  readonly token?: () => string;
}

interface MemoryHostConfig {
  readonly storage: Pick<StoragePort, 'append' | 'read'>;
  readonly backend: NodeMemoryBackend | null;
  readonly ranker: MemoryRecallRanker;
  readonly epoch: number;
  readonly name: string;
  readonly owner: string | null;
  readonly deviceId: string | null;
  readonly now: () => number;
  readonly token: () => string;
}

interface LoadedEntry {
  readonly id: string;
  readonly text: string;
}

interface LoadedTicket {
  readonly query: string | null;
  readonly deviceId: string | null;
  readonly expiresAt: number | null;
}

interface MemoryJournal {
  readonly byId: Map<string, LoadedEntry>;
  readonly byText: Map<string, LoadedEntry>;
  readonly tickets: Map<string, LoadedTicket>;
  readonly redeemed: Set<string>;
}

const OPTION_KEYS = Object.freeze([
  'backend', 'embedder', 'storage', 'epoch', 'name', 'owner', 'deviceId', 'now', 'token',
] as const);
const RECALL_KEYS = Object.freeze([
  'context', 'contract', 'deviceId', 'limit', 'owner', 'query', 'schema', 'scope', 'ticket',
] as const);
const PROPOSE_KEYS = Object.freeze([
  'context', 'contract', 'deviceId', 'entry', 'owner', 'schema',
] as const);
const ENTRY_KEYS = Object.freeze(['id', 'text'] as const);
const TICKET_REQUEST_KEYS = Object.freeze(['deviceId', 'expiresAt', 'query'] as const);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const configError = (message: string, details: Record<string, unknown> = {}): NodeError =>
  new NodeError(NODE_ERRORS.CONFIG, message, details);

function isBoundedText(value: unknown, max: number): value is string {
  if (typeof value !== 'string') return false;
  return value.trim().length > 0 && value.length <= max;
}

const isOptionalText = (value: unknown): value is string | null =>
  value === null || isBoundedText(value, 1024);

function hasClosedKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(record);
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

function ticketReferenceOk(value: unknown): boolean {
  if (value === null) return true;
  if (!isPlainObject(value)) return false;
  if (!hasClosedKeys(value, ['schema', 'token'])) return false;
  return value.schema === MEMORY_SCHEMA_VERSIONS.TICKET
    && isBoundedText(value.token, MEMORY_LIMITS.maxTicketChars);
}

/** Validate a closed `operon.memory.request/1` recall envelope. */
export function nodeMemoryRecallRequestInvalid(request: unknown): string | null {
  if (!isPlainObject(request)) return 'memory recall request must be an object';
  if (!hasClosedKeys(request, RECALL_KEYS)) {
    return 'memory recall request carries contract, schema, scope, query, limit, ticket, owner, deviceId and context';
  }
  if (request.contract !== MEMORY_PROVIDER_CONTRACT) return 'memory recall contract must be operon.memory.provider';
  if (request.schema !== MEMORY_SCHEMA_VERSIONS.REQUEST) return 'memory recall schema must be operon.memory.request/1';
  if (request.scope !== 'local' && request.scope !== 'remote') return 'memory recall scope must be local or remote';
  if (!isBoundedText(request.query, MEMORY_LIMITS.maxQueryChars)) {
    return 'memory recall needs a non-empty bounded query';
  }
  if (typeof request.limit !== 'number' || !Number.isInteger(request.limit)
    || request.limit < 1 || request.limit > MEMORY_LIMITS.maxItems) {
    return `memory recall limit must be an integer between 1 and ${MEMORY_LIMITS.maxItems}`;
  }
  if (!isOptionalText(request.owner)) return 'memory recall owner must be a non-empty string or null';
  if (!isOptionalText(request.deviceId)) return 'memory recall deviceId must be a non-empty string or null';
  if (!ticketReferenceOk(request.ticket)) {
    return 'memory recall ticket must be null or an operon.memory.ticket/1 reference';
  }
  return null;
}

/** Validate a closed `operon.memory.request/1` proposal envelope. */
export function nodeMemoryProposeRequestInvalid(request: unknown): string | null {
  if (!isPlainObject(request)) return 'memory propose request must be an object';
  if (!hasClosedKeys(request, PROPOSE_KEYS)) {
    return 'memory propose request carries contract, schema, entry, owner, deviceId and context';
  }
  if (request.contract !== MEMORY_PROVIDER_CONTRACT) return 'memory propose contract must be operon.memory.provider';
  if (request.schema !== MEMORY_SCHEMA_VERSIONS.REQUEST) return 'memory propose schema must be operon.memory.request/1';
  const entry = request.entry;
  if (!isPlainObject(entry) || !hasClosedKeys(entry, ENTRY_KEYS)) {
    return 'memory propose entry carries id and text';
  }
  if (entry.id !== null && !isBoundedText(entry.id, MEMORY_LIMITS.maxIdChars)) {
    return 'memory propose id must be a non-empty bounded string or null';
  }
  if (!isBoundedText(entry.text, MEMORY_LIMITS.maxTextChars)) {
    return 'memory propose needs non-empty bounded text';
  }
  if (!isOptionalText(request.owner)) return 'memory propose owner must be a non-empty string or null';
  if (!isOptionalText(request.deviceId)) return 'memory propose deviceId must be a non-empty string or null';
  return null;
}

/** Validate the optional bindings of a ticket request. */
export function nodeMemoryTicketRequestInvalid(input: unknown): string | null {
  if (!isPlainObject(input)) return 'memory ticket request must be an object';
  if (Object.keys(input).some((key) => !(TICKET_REQUEST_KEYS as readonly string[]).includes(key))) {
    return 'memory ticket request only carries query, deviceId and expiresAt';
  }
  if (input.query !== undefined && !isBoundedText(input.query, MEMORY_LIMITS.maxQueryChars)) {
    return 'memory ticket query must be a non-empty bounded string';
  }
  if (input.deviceId !== undefined && !isBoundedText(input.deviceId, MEMORY_LIMITS.maxIdChars)) {
    return 'memory ticket deviceId must be a non-empty bounded string';
  }
  if (input.expiresAt !== undefined
    && (typeof input.expiresAt !== 'number' || !Number.isFinite(input.expiresAt) || input.expiresAt < 0)) {
    return 'memory ticket expiresAt must be a non-negative finite number';
  }
  return null;
}

function parseOptions(options: unknown): MemoryHostConfig {
  if (!isPlainObject(options)) throw configError('node memory host options must be an object');
  const unknown = Object.keys(options).filter((key) => !(OPTION_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) throw configError('node memory host options have unknown fields', { unknown });
  const storage = options.storage;
  if (!isPlainObject(storage) || typeof storage.append !== 'function' || typeof storage.read !== 'function') {
    throw configError('node memory host needs a storage with append() and read()');
  }
  const epoch = options.epoch ?? 0;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) {
    throw configError('node memory host epoch must be a non-negative integer');
  }
  const name = options.name ?? 'node-memory';
  if (!isBoundedText(name, 128)) throw configError('node memory host name must be a non-empty bounded string');
  const owner = options.owner ?? null;
  if (!isOptionalText(owner)) throw configError('node memory host owner must be a non-empty string or null');
  const deviceId = options.deviceId ?? null;
  if (!isOptionalText(deviceId)) throw configError('node memory host deviceId must be a non-empty string or null');
  const now = options.now ?? (() => Date.now());
  if (typeof now !== 'function') throw configError('node memory host now must be a function');
  const token = options.token ?? (() => `tkt-${randomUUID()}`);
  if (typeof token !== 'function') throw configError('node memory host token must be a function');
  const backend = options.backend ?? null;
  if (backend !== null && (!isPlainObject(backend)
    || typeof backend.recall !== 'function' || typeof backend.propose !== 'function')) {
    throw configError('node memory host backend provides recall(request) and propose(request)');
  }
  if (backend !== null && options.embedder !== undefined && options.embedder !== null) {
    throw configError('node memory host embedder applies to the built-in journal backend');
  }
  let ranker: MemoryRecallRanker;
  try {
    ranker = createMemoryRecallRanker(options.embedder === undefined ? undefined : { embedder: options.embedder });
  } catch (error) {
    throw configError('node memory host embedder must provide embed(texts)', { cause: String(error) });
  }
  return {
    storage: storage as Pick<StoragePort, 'append' | 'read'>,
    backend: backend as NodeMemoryBackend | null,
    ranker,
    epoch,
    name,
    owner,
    deviceId,
    now: now as () => number,
    token: token as () => string,
  };
}

async function appendRecord(
  config: MemoryHostConfig,
  body: Record<string, JsonValue>,
  key: string | null,
): Promise<StorageReceipt> {
  return await config.storage.append({
    epoch: config.epoch,
    expectedPosition: null,
    ...(key === null ? {} : { idempotency: { key, scope: 'intent' as const } }),
    body,
  });
}

async function loadJournal(storage: Pick<StoragePort, 'read'>): Promise<MemoryJournal> {
  const result = await storage.read({ after: 0 as Position });
  const byId = new Map<string, LoadedEntry>();
  const byText = new Map<string, LoadedEntry>();
  const tickets = new Map<string, LoadedTicket>();
  const redeemed = new Set<string>();
  for (const record of result.records) {
    const body = record.body;
    if (!isPlainObject(body)) continue;
    if (body.kind === NODE_MEMORY_KINDS.ENTRY && typeof body.id === 'string' && typeof body.text === 'string') {
      const entry: LoadedEntry = Object.freeze({ id: body.id, text: body.text });
      byId.set(entry.id, entry);
      byText.set(entry.text, entry);
      continue;
    }
    if (body.kind === NODE_MEMORY_KINDS.TICKET && typeof body.token === 'string') {
      tickets.set(body.token, Object.freeze({
        query: typeof body.query === 'string' ? body.query : null,
        deviceId: typeof body.deviceId === 'string' ? body.deviceId : null,
        expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : null,
      }));
      continue;
    }
    if (body.kind === NODE_MEMORY_KINDS.REDEEM && typeof body.token === 'string') {
      redeemed.add(body.token);
    }
  }
  return { byId, byText, tickets, redeemed };
}

const skipped = (code: string): unknown => Object.freeze({ skipped: Object.freeze({ code }) });

/**
 * The built-in journal backend: entries are journal records, recall ranks them
 * with the host recall ranker (lexical, or hybrid when an embedder is
 * injected), and proposals dedupe by text or id before appending.
 */
function journalBackend(config: MemoryHostConfig): NodeMemoryBackend {
  return {
    recall: async (request) => {
      const journal = await loadJournal(config.storage);
      const ranked = await config.ranker.recall(
        [...journal.byId.values()], request.query, request.limit,
      );
      return ranked.map(({ entry, score }) => Object.freeze({
        id: entry.id,
        text: entry.text,
        score,
        state: 'active' as const,
      }));
    },
    propose: async (request) => {
      const journal = await loadJournal(config.storage);
      const text = request.text;
      const sameText = journal.byText.get(text);
      if (sameText !== undefined) return { admitted: false, id: sameText.id, reason: 'duplicate' };
      const id = request.id ?? `mem-${hash({ text, count: journal.byId.size }).slice(0, 16)}`;
      if (journal.byId.has(id)) return { admitted: false, id, reason: 'duplicate' };
      const receipt = await appendRecord(
        config,
        { kind: NODE_MEMORY_KINDS.ENTRY, id, text },
        `memory.entry:${id}`,
      );
      if (receipt.replayed) return { admitted: false, id, reason: 'duplicate' };
      return { admitted: true, id, reason: 'stored' };
    },
  };
}

/** Redeem a local-scope ticket; returns a skipped code or null when release is allowed. */
async function redeemTicket(request: NodeMemoryRecallRequest, config: MemoryHostConfig): Promise<string | null> {
  const ticket = request.ticket;
  if (ticket === null) return MEMORY_ERRORS.TICKET_MISSING;
  const journal = await loadJournal(config.storage);
  const record = journal.tickets.get(ticket.token);
  if (record === undefined) return MEMORY_ERRORS.TICKET_INVALID;
  if (record.deviceId !== null && record.deviceId !== config.deviceId) {
    return MEMORY_ERRORS.TICKET_INVALID;
  }
  if (record.query !== null && record.query !== request.query) {
    return MEMORY_ERRORS.TICKET_INVALID;
  }
  if (record.expiresAt !== null && config.now() >= record.expiresAt) {
    return MEMORY_ERRORS.TICKET_EXPIRED;
  }
  if (journal.redeemed.has(ticket.token)) return MEMORY_ERRORS.TICKET_REPLAYED;
  const receipt = await appendRecord(
    config,
    { kind: NODE_MEMORY_KINDS.REDEEM, token: ticket.token },
    `${NODE_MEMORY_KINDS.REDEEM}:${ticket.token}`,
  );
  if (receipt.replayed) return MEMORY_ERRORS.TICKET_REPLAYED;
  return null;
}

/**
 * Create the server-side memory host. Options validate once at construction;
 * every provider call reads the journal so a fresh host over the same storage
 * observes all previously committed entries, tickets and redemptions. Content
 * is delegated to the injected backend (the journal backend when omitted).
 */
export function createNodeMemoryHost(options: unknown): NodeMemoryHost {
  const config = parseOptions(options);
  const backend = config.backend ?? journalBackend(config);

  const recall = async (raw: unknown): Promise<unknown> => {
    if (nodeMemoryRecallRequestInvalid(raw) !== null) return skipped(MEMORY_ERRORS.TICKET_INVALID);
    const request = raw as NodeMemoryRecallRequest;
    if (request.scope === 'local') {
      const denied = await redeemTicket(request, config);
      if (denied !== null) return skipped(denied);
    }
    try {
      const items = await backend.recall({
        query: request.query,
        limit: request.limit,
        owner: request.owner,
        deviceId: request.deviceId,
        context: request.context,
      });
      return { items };
    } catch {
      return skipped(MEMORY_ERRORS.PROVIDER_FAILED);
    }
  };

  const propose = async (raw: unknown): Promise<unknown> => {
    if (nodeMemoryProposeRequestInvalid(raw) !== null) {
      return { admitted: false, id: null, reason: 'invalid-entry' };
    }
    const request = raw as NodeMemoryProposeRequest;
    try {
      return await backend.propose({
        id: request.entry.id,
        text: request.entry.text,
        owner: request.owner,
        deviceId: request.deviceId,
        context: request.context,
      });
    } catch {
      return { admitted: false, id: request.entry.id, reason: 'provider-failed' };
    }
  };

  const issueTicket = async (input: unknown = {}): Promise<NodeMemoryTicketReference> => {
    const invalid = nodeMemoryTicketRequestInvalid(input);
    if (invalid !== null) throw new NodeError(NODE_ERRORS.MEMORY_INPUT, invalid);
    const request = input as { readonly query?: string; readonly deviceId?: string; readonly expiresAt?: number };
    const token = config.token();
    if (typeof token !== 'string' || token.length === 0) {
      throw configError('node memory host token factory must return a non-empty string');
    }
    await appendRecord(config, {
      kind: NODE_MEMORY_KINDS.TICKET,
      token,
      query: request.query ?? null,
      deviceId: request.deviceId ?? null,
      expiresAt: request.expiresAt ?? null,
    }, null);
    return Object.freeze({ schema: MEMORY_SCHEMA_VERSIONS.TICKET, token });
  };

  const describe = (): Readonly<{ localRecall: boolean }> => Object.freeze({ localRecall: true });
  const deviceId = (): string | null => config.deviceId;
  const ownerOf = (): string | null => config.owner;

  return Object.freeze({
    provider: Object.freeze({ name: config.name, recall, propose, describe, deviceId, ownerOf }),
    issueTicket,
  });
}
