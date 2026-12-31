// What the gateway is allowed to show, and how it must show it.
//
// A view is a descriptor plus a projection, not a template string:
//
//   dispatch    which views exist right now is a predicate over the run state,
//               so the gateway asks every registered descriptor whether it
//               applies and renders what answers yes.
//   projection  a snapshot is a pure function of (state, lsn). Equal arguments
//               produce the same digest and the state is not mutated.
//   redaction   a descriptor declares which of its own fields may not leave the
//               process. Removal happens on a copy, and the removed paths travel
//               with the snapshot so redaction is auditable.

import { digestOf } from './hash.js';
import { gatewayError as fail } from './errors.js';

export const VIEW_ERRORS = Object.freeze({
  DESCRIPTOR: 'E_GATEWAY_DESCRIPTOR_INVALID',
  UNKNOWN: 'E_GATEWAY_VIEW_UNKNOWN',
  REDACTION: 'E_GATEWAY_REDACTION_INVALID',
} as const);

export interface ProjectInput {
  state: unknown;
  lsn: number;
}

export interface ViewDescriptor {
  viewId: string;
  kind: string;
  applicable: (state: unknown) => boolean;
  project: (input: ProjectInput) => unknown;
  redact: string[];
}

export interface ViewRegistration {
  viewId?: unknown;
  kind?: unknown;
  applicable?: unknown;
  project?: unknown;
  redact?: unknown;
}

export interface ViewSnapshot {
  viewId: string;
  lsn: number;
  payload: unknown;
  digest: string;
  omitted?: string[];
}

export interface SnapshotInput {
  viewId: string;
  state: unknown;
  lsn: number;
}

/** Deep copy of the JSON-shaped part of a value. Functions and symbols do not travel. */
const copy = (value: unknown): unknown => JSON.parse(String(JSON.stringify(value)));

/** Remove one dotted path from a copy. Returns true when it was there. */
function removePath(target: unknown, dotted: string): boolean {
  const parts = dotted.split('.');
  const last = parts.pop() as string;
  let cursor: unknown = target;
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object' || !(part in cursor)) return false;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  if (!cursor || typeof cursor !== 'object' || !(last in cursor)) return false;
  delete (cursor as Record<string, unknown>)[last];
  return true;
}

export class ViewRegistry {
  #views = new Map<string, ViewDescriptor>();

  /**
   * Register a descriptor. `project` is required at registration rather than
   * checked at render time: a descriptor without a projection would register
   * fine, apply to some state, and fail inside a render.
   */
  register(input: ViewRegistration = {}): ViewDescriptor {
    const { viewId, kind, applicable = () => true, project, redact = [] } = input;
    if (typeof viewId !== 'string' || viewId.length === 0) throw fail(VIEW_ERRORS.DESCRIPTOR, 'a view needs an id', { viewId });
    if (typeof project !== 'function') throw fail(VIEW_ERRORS.DESCRIPTOR, `view ${String(viewId)} has no projection`, { viewId });
    if (typeof applicable !== 'function') throw fail(VIEW_ERRORS.DESCRIPTOR, `view ${String(viewId)} has a non-function applicability predicate`, { viewId });
    if (!Array.isArray(redact) || (redact as unknown[]).some((path) => typeof path !== 'string' || path.length === 0)) {
      throw fail(VIEW_ERRORS.REDACTION, `view ${String(viewId)} declares redaction paths that are not strings`, { viewId, redact });
    }
    if (this.#views.has(viewId)) throw fail(VIEW_ERRORS.DESCRIPTOR, `view ${viewId} is already registered`, { viewId });
    const descriptor: ViewDescriptor = {
      viewId,
      kind: (kind ?? 'card') as string,
      applicable: applicable as (state: unknown) => boolean,
      project: project as (input: ProjectInput) => unknown,
      redact: [...(redact as string[])],
    };
    this.#views.set(viewId, descriptor);
    return descriptor;
  }

  get size(): number { return this.#views.size; }

  /** Sorted by id: two gateways with the same descriptors dispatch in the same order. */
  descriptors(): ViewDescriptor[] {
    return [...this.#views.values()].sort((a, b) => (a.viewId < b.viewId ? -1 : 1));
  }

  dispatch(state: unknown): ViewDescriptor[] {
    return this.descriptors().filter((descriptor) => {
      try { return descriptor.applicable(state) !== false; } catch { return false; }
    });
  }

  /**
   * One view at one lsn. The projection gets `{ state, lsn }` and may not keep
   * a reference to either: the payload is copied out before returning.
   */
  snapshot({ viewId, state, lsn }: SnapshotInput): ViewSnapshot {
    const descriptor = this.#views.get(viewId);
    if (!descriptor) throw fail(VIEW_ERRORS.UNKNOWN, `no view registered as ${viewId}`, { viewId, registered: [...this.#views.keys()] });
    const forwarded = { state, lsn };
    const payload = copy(descriptor.project(forwarded));

    const omitted: string[] = [];
    for (const dotted of descriptor.redact) {
      if (removePath(payload, dotted)) omitted.push(dotted);
      else throw fail(VIEW_ERRORS.REDACTION, `view ${viewId} declares redaction of ${dotted}, which is not in its payload`, { viewId, path: dotted });
    }

    return {
      viewId,
      lsn,
      payload,
      digest: digestOf({ viewId, lsn, payload }),
      ...(omitted.length ? { omitted } : {}),
    };
  }
}
