// AG-UI bridge folding: snapshot first, deltas after, interrupts carried whole.
//
// A delta applied to a state the client never received patches the wrong
// baseline, and no amount of event sorting repairs that. The fold therefore
// refuses a delta that arrives before the single snapshot, refuses a second
// snapshot, and reports the interrupt as the complete question object rather
// than as a fragment the client would have to reassemble.
//
// Nested fork namespaces: an event emitted for a fork branch carries a
// `namespace` path of non-blank segments (for example
// `['outer-local', 'fork.0', 'nested-remote']`). Each namespace owns its own
// snapshot/delta baseline, so the fold tracks one view per path and refuses a
// namespaced delta that arrives before that namespace's snapshot, exactly as
// it does for the root run. Events without a namespace keep the original
// shape, so flat runs serialize and fold exactly as before.

import { AGUI_EVENT_TYPES } from '@agentix-e/operon-specs';
import type { AguiEvent } from './types.js';

export const AGUI_ERRORS = Object.freeze({
  UNKNOWN_EVENT: 'E_AGUI_UNKNOWN_EVENT',
  NO_SNAPSHOT: 'E_AGUI_NO_SNAPSHOT',
  DUPLICATE_SNAPSHOT: 'E_AGUI_DUPLICATE_SNAPSHOT',
  BAD_PATCH: 'E_AGUI_BAD_PATCH',
  BAD_NAMESPACE: 'E_AGUI_BAD_NAMESPACE',
  BAD_SEQ: 'E_AGUI_BAD_SEQ',
  BAD_METADATA: 'E_AGUI_BAD_METADATA',
});

/** Bounds on the fork-path namespace an AG-UI event may carry. */
export const AGUI_NAMESPACE_LIMITS = Object.freeze({ maxSegments: 16, maxSegmentChars: 128 });

/** Bounds on the envelope metadata `annotateAguiEvents` stamps on a stream. */
export const AGUI_METADATA_LIMITS = Object.freeze({ maxNodeChars: 128 });

/**
 * The AG-UI `EventType` names the official SDKs define for the event types
 * Operon projects. `RUN_INTERRUPTED` is an Operon extension: it folds into the
 * interrupt view but is not an official AG-UI wire type, so the interop
 * validator reports it instead of silently accepting it.
 */
export const AGUI_OFFICIAL_EVENT_TYPES = Object.freeze([
  'RUN_STARTED', 'STATE_SNAPSHOT', 'STATE_DELTA', 'TEXT_MESSAGE_CONTENT',
  'CUSTOM', 'RUN_FINISHED',
] as const);

export interface AguiMetadataOptions {
  /** First sequence number stamped on the stream (default 0). */
  readonly startSeq?: number;
  /** Fixed node label, or a function deriving one from the event. */
  readonly node?: string | ((event: Record<string, unknown>) => string) | undefined;
  /** Fixed epoch-millisecond timestamp, or a clock function. */
  readonly timestamp?: number | (() => number) | undefined;
}

export interface AguiInteropReport {
  readonly ok: boolean;
  readonly events: number;
  readonly problems: readonly string[];
}

export class AguiError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AguiError';
    this.code = code;
    this.details = details;
  }
}

const clone = <T>(value: T): T => (value === undefined ? undefined : JSON.parse(JSON.stringify(value))) as T;
const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
// RFC 6901 allows any member name, but a patch path is untrusted input: naming
// a prototype member would rewrite the prototype of every object in the realm.
const PROTOTYPE_TOKENS = new Set(['__proto__', 'prototype', 'constructor']);
const tokens = (path: unknown): string[] | null => {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  return path.slice(1).split('/').map((token) => {
    const decoded = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if (PROTOTYPE_TOKENS.has(decoded)) {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'a patch path may not name a prototype member', { token: decoded });
    }
    return decoded;
  });
};

const arrayIndex = (leaf: string, length: number, allowEnd: boolean, path: unknown): number => {
  const index = leaf === '-' && allowEnd
    ? length
    : (/^(0|[1-9]\d*)$/.test(leaf) ? Number(leaf) : NaN);
  const max = allowEnd ? length : length - 1;
  if (!Number.isInteger(index) || index < 0 || index > max) {
    throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'array index out of range', { path });
  }
  return index;
};

const parentOf = (doc: unknown, parts: string[], path: unknown): object => {
  let parent: unknown = doc;
  for (const token of parts.slice(0, -1)) {
    if (Array.isArray(parent)) {
      const array = parent as unknown[];
      parent = array[arrayIndex(token, array.length, false, path)];
    } else if (parent !== null && typeof parent === 'object' && hasOwn(parent, token)) {
      const record = parent as Record<string, unknown>;
      parent = record[token];
    } else {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'path does not exist', { path });
    }
  }
  if (parent === null || typeof parent !== 'object') {
    throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'path traverses a scalar', { path });
  }
  return parent;
};

const writeMember = (parent: object, key: string, value: unknown): void => {
  Object.defineProperty(parent, key, { value, writable: true, enumerable: true, configurable: true });
};

/**
 * RFC 6902 subset: add, replace, remove. Returns a new document; the input is
 * never mutated. Any invalid path or op raises rather than silently skipping.
 * Paths address own members only, refuse prototype member names and require
 * canonical array indices, so a patch cannot reach an inherited prototype.
 */
export function applyJsonPatch<T>(document: T, patch: unknown): T {
  if (!Array.isArray(patch)) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'patch must be an array');
  let doc: unknown = clone(document);
  for (const op of patch as unknown[]) {
    if (op === null || typeof op !== 'object') {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'unsupported patch op', { op: undefined });
    }
    const record = op as Record<string, unknown>;
    const action = record.op;
    if (action !== 'add' && action !== 'replace' && action !== 'remove') {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'unsupported patch op', { op: action });
    }
    const path = record.path;
    const parts = tokens(path);
    if (!parts || parts.length === 0) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'invalid path', { path });
    const leaf = parts[parts.length - 1]!;
    const parent = parentOf(doc, parts, path);
    if (action === 'remove') {
      if (Array.isArray(parent)) {
        const array = parent as unknown[];
        array.splice(arrayIndex(leaf, array.length, false, path), 1);
      } else {
        if (!hasOwn(parent, leaf)) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'path does not exist', { path });
        Reflect.deleteProperty(parent, leaf);
      }
      continue;
    }
    const value = record.value;
    if (value === undefined) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'add/replace needs a value', { path });
    if (Array.isArray(parent)) {
      const array = parent as unknown[];
      if (action === 'add') {
        array.splice(arrayIndex(leaf, array.length, true, path), 0, clone(value));
      } else {
        array[arrayIndex(leaf, array.length, false, path)] = clone(value);
      }
    } else {
      if (action === 'replace' && !hasOwn(parent, leaf)) {
        throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'replace target does not exist', { path });
      }
      writeMember(parent, leaf, clone(value));
    }
  }
  return doc as T;
}

/** Return why a namespace is not a fork path, or null when it is usable. */
function namespaceProblem(namespace: unknown): string | null {
  if (!Array.isArray(namespace)) return 'namespace must be an array of path segments';
  if (namespace.length === 0 || namespace.length > AGUI_NAMESPACE_LIMITS.maxSegments) {
    return `namespace needs between 1 and ${AGUI_NAMESPACE_LIMITS.maxSegments} segments`;
  }
  for (const segment of namespace as unknown[]) {
    if (typeof segment !== 'string' || segment.trim().length === 0) return 'namespace segments must be non-blank strings';
    if (segment.length > AGUI_NAMESPACE_LIMITS.maxSegmentChars) return 'namespace segment exceeds the length limit';
  }
  return null;
}

/** One namespaced child view: a fork branch path plus the view rendered under it. */
export interface AguiForkView {
  readonly namespace: readonly string[];
  readonly view: unknown;
}

function parseForkViews(
  raw: unknown,
): Array<{ readonly namespace: readonly string[]; readonly view: Record<string, unknown> }> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new AguiError(AGUI_ERRORS.BAD_NAMESPACE, 'forks must be an array of namespaced views');
  const seen = new Set<string>();
  const children: Array<{ readonly namespace: readonly string[]; readonly view: Record<string, unknown> }> = [];
  for (const entry of raw as unknown[]) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new AguiError(AGUI_ERRORS.BAD_NAMESPACE, 'each fork view must be an object');
    }
    const record = entry as Record<string, unknown>;
    const problem = namespaceProblem(record.namespace);
    if (problem !== null) throw new AguiError(AGUI_ERRORS.BAD_NAMESPACE, problem);
    const namespace = [...(record.namespace as string[])];
    const key = JSON.stringify(namespace);
    if (seen.has(key)) throw new AguiError(AGUI_ERRORS.BAD_NAMESPACE, 'duplicate fork namespace', { namespace });
    seen.add(key);
    const view = record.view;
    if (view === null || typeof view !== 'object' || Array.isArray(view)) {
      throw new AguiError(AGUI_ERRORS.BAD_NAMESPACE, 'fork view must be an object', { namespace });
    }
    children.push({ namespace, view: view as Record<string, unknown> });
  }
  return children;
}

const stamped = (event: AguiEvent, namespace: readonly string[] | null): AguiEvent =>
  namespace === null ? event : { ...event, namespace: [...namespace] };

function projectView(
  view: Record<string, unknown>,
  runId: string,
  threadId: string | null,
  namespace: readonly string[] | null,
): AguiEvent[] {
  const thread = threadId === null ? {} : { threadId };
  const events: AguiEvent[] = [
    stamped({ type: 'RUN_STARTED', runId, ...thread }, namespace),
    stamped({ type: 'STATE_SNAPSHOT', runId, snapshot: clone(view.state ?? {}) }, namespace),
  ];
  for (const delta of (view.patches as readonly unknown[] | undefined) ?? []) {
    events.push(stamped({ type: 'STATE_DELTA', runId, delta: clone(delta) }, namespace));
  }
  for (const child of parseForkViews(view.forks)) {
    const childNamespace = namespace === null ? child.namespace : [...namespace, ...child.namespace];
    events.push(...projectView(child.view, runId, threadId, childNamespace));
  }
  for (const message of (view.messages as readonly unknown[] | undefined) ?? []) {
    const item = message as Record<string, unknown>;
    events.push(stamped({
      type: 'TEXT_MESSAGE_CONTENT',
      runId,
      messageId: item.id ?? 'm-0',
      role: item.role ?? 'assistant',
      delta: item.content ?? '',
    }, namespace));
  }
  if (view.interrupt) {
    events.push(stamped({ type: 'CUSTOM', runId, name: 'on_interrupt', value: clone(view.interrupt) }, namespace));
  }
  if (view.finished) {
    events.push(stamped({
      type: 'RUN_FINISHED', runId, ...thread, status: view.status ?? 'completed',
    }, namespace));
  }
  return events;
}

/**
 * Build the event sequence for one run view:
 *   RUN_STARTED -> STATE_SNAPSHOT (exactly one) -> STATE_DELTA* ->
 *   fork child views (each stamped with its path namespace) ->
 *   TEXT_MESSAGE_CONTENT* -> CUSTOM on_interrupt? -> RUN_FINISHED?
 *
 * `run.forks` is an optional array of `{ namespace, view }` children; a child
 * view is a run view itself and may carry deeper `forks`, whose namespaces are
 * suffixed to the parent's. Root events keep the exact shape they had before
 * namespaces existed, so flat runs serialize byte-for-byte as before.
 */
export function toEvents(run: unknown): AguiEvent[] {
  if (run === null || typeof run !== 'object') {
    throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'run needs a runId');
  }
  const record = run as Record<string, unknown>;
  if (typeof record.runId !== 'string') {
    throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'run needs a runId');
  }
  let threadId: string | null = null;
  if (record.threadId !== undefined) {
    if (typeof record.threadId !== 'string' || record.threadId.trim().length === 0
      || record.threadId.length > AGUI_METADATA_LIMITS.maxNodeChars) {
      throw new AguiError(AGUI_ERRORS.BAD_METADATA, 'threadId must be a non-blank bounded string');
    }
    threadId = record.threadId;
  }
  return projectView(record, record.runId, threadId, null);
}

const knownTypeOf = (record: Record<string, unknown>): string => {
  const known = AGUI_EVENT_TYPES.find((type) => type === record.type);
  if (known === undefined) {
    throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'unknown event type', { type: record.type });
  }
  return known;
};

const nonBlankBounded = (value: unknown, maxChars: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= maxChars;

/**
 * Stamp envelope metadata on an AG-UI event stream without touching any
 * event payload. Every event gains a dense, strictly increasing `seq` (from
 * `startSeq`), a non-decreasing epoch-millisecond `timestamp`, and a `node`
 * routing label (the explicit option, or the last namespace segment, or
 * `root`). The input array and its events are never mutated.
 *
 * The closed option set is validated up front, so a bad clock or node label
 * raises `E_AGUI_BAD_METADATA` before any event is stamped.
 */
export function annotateAguiEvents(events: unknown, options: AguiMetadataOptions = {}): AguiEvent[] {
  if (!Array.isArray(events)) {
    throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'events must be an array');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new AguiError(AGUI_ERRORS.BAD_METADATA, 'metadata options must be an object');
  }
  const raw = options as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== 'startSeq' && key !== 'node' && key !== 'timestamp') {
      throw new AguiError(AGUI_ERRORS.BAD_METADATA, 'metadata has unknown fields', { key });
    }
  }
  const startSeq = raw.startSeq === undefined ? 0 : raw.startSeq;
  if (typeof startSeq !== 'number' || !Number.isInteger(startSeq) || startSeq < 0) {
    throw new AguiError(AGUI_ERRORS.BAD_METADATA, 'startSeq must be a non-negative integer');
  }
  const nodeOption = raw.node;
  if (nodeOption !== undefined && typeof nodeOption !== 'function'
    && !nonBlankBounded(nodeOption, AGUI_METADATA_LIMITS.maxNodeChars)) {
    throw new AguiError(AGUI_ERRORS.BAD_METADATA, 'node must be a non-blank bounded string or a function');
  }
  const timestampOption = raw.timestamp;
  if (timestampOption !== undefined && typeof timestampOption !== 'function'
    && (typeof timestampOption !== 'number' || !Number.isInteger(timestampOption) || timestampOption < 0)) {
    throw new AguiError(AGUI_ERRORS.BAD_METADATA, 'timestamp must be a non-negative integer or a function');
  }
  const holder = options as { readonly node?: unknown; readonly timestamp?: unknown };
  const out: AguiEvent[] = [];
  let previousTimestamp = -1;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'unknown event type', { type: undefined });
    }
    const record = event as Record<string, unknown>;
    knownTypeOf(record);
    const rawTimestamp = typeof holder.timestamp === 'function'
      ? (holder.timestamp as () => unknown)()
      : holder.timestamp === undefined ? Date.now() : holder.timestamp;
    if (typeof rawTimestamp !== 'number' || !Number.isInteger(rawTimestamp) || rawTimestamp < 0) {
      throw new AguiError(AGUI_ERRORS.BAD_METADATA, 'timestamp clock must return a non-negative integer');
    }
    const timestamp = Math.max(previousTimestamp, rawTimestamp);
    previousTimestamp = timestamp;
    let node: unknown;
    if (typeof holder.node === 'function') node = (holder.node as (event: unknown) => unknown)(record);
    else if (holder.node !== undefined) node = holder.node;
    else if (Array.isArray(record.namespace) && record.namespace.length > 0) {
      node = record.namespace[record.namespace.length - 1];
    } else node = 'root';
    if (!nonBlankBounded(node, AGUI_METADATA_LIMITS.maxNodeChars)) {
      throw new AguiError(AGUI_ERRORS.BAD_METADATA, 'node must be a non-blank bounded string');
    }
    const annotated: AguiEvent = { ...record, type: record.type as string, seq: startSeq + index, timestamp, node };
    out.push(Object.freeze(annotated));
  }
  return Object.freeze(out) as AguiEvent[];
}

/**
 * Project a committed host outcome into namespaced fork views.
 *
 * Each fork branch becomes a child view whose namespace is its enclosing fork
 * path (`[...forkPath, branch.id]`): top-level branches are `[id]`, and a
 * nested fork inside a local branch appends `fork.<index>` before the nested
 * branch id. The view state carries the recorded branch value, so
 * `toEvents({ runId, ..., forks: forkViews(outcome) })` replays branch progress
 * as namespaced AG-UI events in declaration order.
 */
export function forkViews(outcome: unknown): AguiForkView[] {
  if (outcome === null || typeof outcome !== 'object') return [];
  const trace = (outcome as Record<string, unknown>).trace;
  if (!Array.isArray(trace)) return [];
  const views: AguiForkView[] = [];
  const walkRemote = (aggregate: unknown, prefix: readonly string[]): void => {
    if (aggregate === null || typeof aggregate !== 'object') return;
    const branches = (aggregate as Record<string, unknown>).branches;
    if (!Array.isArray(branches)) return;
    for (let index = 0; index < branches.length; index += 1) {
      const branch = branches[index] as Record<string, unknown>;
      const namespace = [...prefix, `fork.${index}`, branch.id as string];
      views.push({ namespace, view: { state: branch, finished: true, status: 'completed' } });
      walkRemote(branch.value, namespace);
    }
  };
  const walk = (aggregate: unknown, prefix: readonly string[]): void => {
    if (aggregate === null || typeof aggregate !== 'object') return;
    const branches = (aggregate as Record<string, unknown>).branches;
    if (!Array.isArray(branches)) return;
    for (const entry of branches as unknown[]) {
      if (entry === null || typeof entry !== 'object') continue;
      const branch = entry as Record<string, unknown>;
      const id = branch.id;
      if (typeof id !== 'string' || id.trim().length === 0) continue;
      const namespace = [...prefix, id];
      views.push({ namespace, view: { state: branch, finished: true, status: 'completed' } });
      if (branch.side === 'remote') {
        walkRemote(branch.value, namespace);
        continue;
      }
      const value = branch.value;
      if (value === null || typeof value !== 'object') continue;
      const values = (value as Record<string, unknown>).values;
      if (values === null || typeof values !== 'object') continue;
      for (const [key, nested] of Object.entries(values as Record<string, unknown>)) {
        if (/^fork\.(0|[1-9]\d*)$/.test(key)) walk(nested, [...namespace, key]);
      }
    }
  };
  for (const entry of trace as unknown[]) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (record.route !== 'fork') continue;
    walk(record.value, []);
  }
  return views;
}

export interface FoldedMessage {
  messageId: unknown;
  role: unknown;
  content: unknown;
}

/** One folded child namespace: the path segment and the view folded under it. */
export interface FoldedNamespace {
  readonly namespace: readonly string[];
  readonly view: FoldedAgUiView;
}

export interface FoldedAgUiView {
  runId: unknown;
  snapshot: unknown;
  messages: FoldedMessage[];
  interrupt: unknown;
  finished: boolean;
  status: unknown;
  deltaCount: number;
  namespaces: FoldedNamespace[];
}

interface FoldState {
  runId: unknown;
  snapshot: unknown;
  messages: FoldedMessage[];
  interrupt: unknown;
  finished: boolean;
  status: unknown;
  deltaCount: number;
  children: Map<string, { namespace: readonly string[]; state: FoldState }>;
}

function emptyFold(): FoldState {
  return {
    runId: null,
    snapshot: null,
    messages: [],
    interrupt: null,
    finished: false,
    status: null,
    deltaCount: 0,
    children: new Map(),
  };
}

function stateAt(root: FoldState, namespace: readonly string[]): FoldState {
  let current = root;
  for (const segment of namespace) {
    const existing = current.children.get(segment);
    if (existing !== undefined) {
      current = existing.state;
      continue;
    }
    const state = emptyFold();
    current.children.set(segment, { namespace: [segment], state });
    current = state;
  }
  return current;
}

function foldEvent(view: FoldState, record: Record<string, unknown>): void {
  const knownType = knownTypeOf(record);
  switch (knownType) {
    case 'RUN_STARTED':
      view.runId = record.runId;
      break;
    case 'STATE_SNAPSHOT':
      if (view.snapshot !== null) throw new AguiError(AGUI_ERRORS.DUPLICATE_SNAPSHOT, 'snapshot arrived twice');
      view.snapshot = clone(record.snapshot);
      break;
    case 'STATE_DELTA':
      if (view.snapshot === null) throw new AguiError(AGUI_ERRORS.NO_SNAPSHOT, 'delta arrived before snapshot');
      view.snapshot = applyJsonPatch(view.snapshot, record.delta);
      view.deltaCount += 1;
      break;
    case 'TEXT_MESSAGE_CONTENT':
      view.messages.push({ messageId: record.messageId, role: record.role, content: record.delta });
      break;
    case 'CUSTOM':
      if (record.name === 'on_interrupt') view.interrupt = clone(record.value);
      break;
    case 'RUN_INTERRUPTED':
      view.interrupt = clone(record.value ?? record.question ?? null);
      break;
    case 'RUN_FINISHED':
      view.finished = true;
      view.status = record.status ?? 'completed';
      break;
  }
}

function materialize(state: FoldState): FoldedAgUiView {
  const namespaces: FoldedNamespace[] = [];
  for (const child of state.children.values()) {
    namespaces.push({ namespace: [...child.namespace], view: materialize(child.state) });
  }
  return {
    runId: state.runId,
    snapshot: state.snapshot,
    messages: state.messages,
    interrupt: state.interrupt,
    finished: state.finished,
    status: state.status,
    deltaCount: state.deltaCount,
    namespaces,
  };
}

/** Fold an event sequence back into a client-visible state, one view per namespace. */
export function foldAgUiEvents(events: unknown): FoldedAgUiView {
  if (!Array.isArray(events)) throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'events must be an array');
  const root = emptyFold();
  let previousSeq = -1;
  for (const event of events as unknown[]) {
    if (event === null || typeof event !== 'object') {
      throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'unknown event type', { type: undefined });
    }
    const record = event as Record<string, unknown>;
    if (record.seq !== undefined) {
      if (typeof record.seq !== 'number' || !Number.isInteger(record.seq) || record.seq < 0) {
        throw new AguiError(AGUI_ERRORS.BAD_SEQ, 'seq must be a non-negative integer');
      }
      if (record.seq <= previousSeq) {
        throw new AguiError(AGUI_ERRORS.BAD_SEQ, 'seq must be strictly increasing', { seq: record.seq });
      }
      previousSeq = record.seq;
    }
    if (record.timestamp !== undefined
      && (typeof record.timestamp !== 'number' || !Number.isInteger(record.timestamp) || record.timestamp < 0)) {
      throw new AguiError(AGUI_ERRORS.BAD_METADATA, 'timestamp must be a non-negative integer');
    }
    let target = root;
    if (record.namespace !== undefined) {
      const problem = namespaceProblem(record.namespace);
      if (problem !== null) throw new AguiError(AGUI_ERRORS.BAD_NAMESPACE, problem);
      target = stateAt(root, record.namespace as readonly string[]);
    }
    foldEvent(target, record);
  }
  return materialize(root);
}

const JSON_PATCH_OPS = new Set(['add', 'remove', 'replace', 'move', 'copy', 'test']);

/**
 * Check an event stream against the official AG-UI wire schema for the event
 * types Operon emits. Structural mistakes (non-array, non-object event,
 * unknown type) still throw `AguiError` because they cannot be inspected;
 * everything else is reported as a human-readable problem string, including
 * the Operon-only `RUN_INTERRUPTED` type and a missing `threadId` on
 * `RUN_STARTED`/`RUN_FINISHED`, which the official schema requires.
 */
export function validateAguiEvents(events: unknown): AguiInteropReport {
  if (!Array.isArray(events)) {
    throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'events must be an array');
  }
  const problems: string[] = [];
  const states = new Map<string, { started: boolean; finished: boolean; snapshot: boolean }>();
  const stateOf = (key: string) => {
    let state = states.get(key);
    if (state === undefined) {
      state = { started: false, finished: false, snapshot: false };
      states.set(key, state);
    }
    return state;
  };
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'unknown event type', { type: undefined });
    }
    const record = event as Record<string, unknown>;
    const type = knownTypeOf(record);
    const label = `[${index}] ${type}`;
    const key = record.namespace === undefined ? '' : JSON.stringify(record.namespace);
    const state = stateOf(key);
    if ((AGUI_OFFICIAL_EVENT_TYPES as readonly string[]).includes(type) === false) {
      problems.push(`${label}: not an official AG-UI EventType`);
    }
    if (record.threadId !== undefined && !nonBlankBounded(record.threadId, AGUI_METADATA_LIMITS.maxNodeChars)) {
      problems.push(`${label}: threadId must be a non-blank bounded string`);
    }
    if (record.runId !== undefined && typeof record.runId !== 'string') {
      problems.push(`${label}: runId must be a string`);
    }
    if (state.finished) problems.push(`${label}: event follows RUN_FINISHED`);
    switch (type) {
      case 'RUN_STARTED':
        if (state.started) problems.push(`${label}: duplicate RUN_STARTED`);
        state.started = true;
        if (!nonBlankBounded(record.threadId, AGUI_METADATA_LIMITS.maxNodeChars)) {
          problems.push(`${label}: RUN_STARTED requires threadId`);
        }
        if (!nonBlankBounded(record.runId, Number.MAX_SAFE_INTEGER)) {
          problems.push(`${label}: RUN_STARTED requires runId`);
        }
        break;
      case 'STATE_SNAPSHOT':
        if (!state.started) problems.push(`${label}: snapshot before RUN_STARTED`);
        if (hasOwn(record, 'snapshot') === false || record.snapshot === undefined) {
          problems.push(`${label}: STATE_SNAPSHOT requires snapshot`);
          break;
        }
        if (state.snapshot) problems.push(`${label}: duplicate STATE_SNAPSHOT`);
        state.snapshot = true;
        break;
      case 'STATE_DELTA':
        if (!state.started) problems.push(`${label}: delta before RUN_STARTED`);
        if (state.snapshot === false) problems.push(`${label}: delta before STATE_SNAPSHOT`);
        if (!Array.isArray(record.delta)) {
          problems.push(`${label}: STATE_DELTA requires a delta array`);
        } else if ((record.delta as unknown[]).some((op) => op === null || typeof op !== 'object'
          || Array.isArray(op)
          || JSON_PATCH_OPS.has((op as Record<string, unknown>).op as string) === false
          || typeof (op as Record<string, unknown>).path !== 'string')) {
          problems.push(`${label}: STATE_DELTA operations need op and path`);
        }
        break;
      case 'TEXT_MESSAGE_CONTENT':
        if (!state.started) problems.push(`${label}: message before RUN_STARTED`);
        if (!nonBlankBounded(record.messageId, AGUI_METADATA_LIMITS.maxNodeChars)) {
          problems.push(`${label}: TEXT_MESSAGE_CONTENT requires messageId`);
        }
        if (typeof record.delta !== 'string' || record.delta.length === 0) {
          problems.push(`${label}: TEXT_MESSAGE_CONTENT requires a non-empty delta`);
        }
        break;
      case 'CUSTOM':
        if (!nonBlankBounded(record.name, AGUI_METADATA_LIMITS.maxNodeChars)) {
          problems.push(`${label}: CUSTOM requires name`);
        }
        if (hasOwn(record, 'value') === false) problems.push(`${label}: CUSTOM requires value`);
        break;
      case 'RUN_INTERRUPTED':
        if (!state.started) problems.push(`${label}: interrupt before RUN_STARTED`);
        break;
      case 'RUN_FINISHED':
        if (!state.started) problems.push(`${label}: RUN_FINISHED before RUN_STARTED`);
        state.finished = true;
        if (!nonBlankBounded(record.threadId, AGUI_METADATA_LIMITS.maxNodeChars)) {
          problems.push(`${label}: RUN_FINISHED requires threadId`);
        }
        if (!nonBlankBounded(record.runId, Number.MAX_SAFE_INTEGER)) {
          problems.push(`${label}: RUN_FINISHED requires runId`);
        }
        break;
    }
  }
  return Object.freeze({
    ok: problems.length === 0,
    events: events.length,
    problems: Object.freeze(problems),
  });
}
