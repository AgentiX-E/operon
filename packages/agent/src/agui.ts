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
});

/** Bounds on the fork-path namespace an AG-UI event may carry. */
export const AGUI_NAMESPACE_LIMITS = Object.freeze({ maxSegments: 16, maxSegmentChars: 128 });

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
  namespace: readonly string[] | null,
): AguiEvent[] {
  const events: AguiEvent[] = [
    stamped({ type: 'RUN_STARTED', runId }, namespace),
    stamped({ type: 'STATE_SNAPSHOT', runId, snapshot: clone(view.state ?? {}) }, namespace),
  ];
  for (const delta of (view.patches as readonly unknown[] | undefined) ?? []) {
    events.push(stamped({ type: 'STATE_DELTA', runId, delta: clone(delta) }, namespace));
  }
  for (const child of parseForkViews(view.forks)) {
    const childNamespace = namespace === null ? child.namespace : [...namespace, ...child.namespace];
    events.push(...projectView(child.view, runId, childNamespace));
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
    events.push(stamped({ type: 'RUN_FINISHED', runId, status: view.status ?? 'completed' }, namespace));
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
  return projectView(record, record.runId, null);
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
  const knownType = AGUI_EVENT_TYPES.find((known) => known === record.type);
  if (knownType === undefined) {
    throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'unknown event type', { type: record.type });
  }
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
  for (const event of events as unknown[]) {
    if (event === null || typeof event !== 'object') {
      throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'unknown event type', { type: undefined });
    }
    const record = event as Record<string, unknown>;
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
