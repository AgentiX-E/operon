// Example host wiring for the Playground audit/replay surface.
//
// The host owns the audit trails it exposes: each one is a trail exported by
// the product audit (`exportWorkflowAudit`) for one run. The surface imports
// every trail through the product importer at construction, so a trail whose
// export shape is malformed fails the host before it serves a request, while a
// trail whose entries were tampered with is still served and reported broken
// with the exact sequence position and reason the product verifier computes.
// The surface never verifies, re-hashes or replays anything itself: it
// projects `all()`, `verify()` and `trace(runId)` over the five-key envelope.

import { workflow as W } from '@agentix-e/operon-runtime';
import { HOST_ERRORS, fail } from './errors.js';

const { importWorkflowAudit } = W;

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export interface AuditTrailInput {
  /** The run whose trail this is; also the address segment of the trail. */
  readonly runId: string;
  /** A trail as `exportWorkflowAudit` returned it, or the same JSON parsed. */
  readonly trail: string | Readonly<Record<string, unknown>>;
}

export interface AuditSurfaceHostOptions {
  readonly trails: readonly AuditTrailInput[];
}

export interface AuditSurfaceRequest {
  readonly method?: string | undefined;
  readonly path?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
}

export interface AuditSurfaceReply {
  readonly status: number;
  readonly body: unknown;
}

export interface AuditSurfaceHost {
  handle(request: AuditSurfaceRequest): AuditSurfaceReply;
}

interface StoredTrail {
  readonly runId: string;
  readonly audit: ReturnType<typeof importWorkflowAudit>;
}

const envelope = (result: unknown): AuditSurfaceReply => Object.freeze({
  status: 200,
  body: Object.freeze({
    results: Object.freeze([result]),
    applied: 1,
    degraded: false,
    checks: Object.freeze({ ok: true }),
    explain: Object.freeze({}),
  }),
});

const refusal = (status: number, code: string, message: string): AuditSurfaceReply => Object.freeze({
  status,
  body: Object.freeze({ code, message, retryable: false }),
});

function parsePath(raw: string): string {
  const at = raw.indexOf('?');
  return at === -1 ? raw : raw.slice(0, at);
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(HOST_ERRORS.INPUT, `${what} must be a non-empty string`, { what });
  }
  return value;
}

function parseTrail(raw: unknown, index: number, seen: Set<string>): StoredTrail {
  if (!isObject(raw)) fail(HOST_ERRORS.INPUT, `trails[${index}] must be an object`);
  const runId = text(raw.runId, `trails[${index}].runId`);
  if (seen.has(runId)) fail(HOST_ERRORS.INPUT, 'trail run ids must be unique', { runId });
  const trail = raw.trail;
  if (typeof trail !== 'string' && !isObject(trail)) {
    fail(HOST_ERRORS.INPUT, `trails[${index}].trail must be an export string or a parsed export object`);
  }
  let audit: ReturnType<typeof importWorkflowAudit>;
  try {
    audit = importWorkflowAudit(trail);
  } catch (error) {
    const code = isObject(error) || error instanceof Error ? (error as { code?: unknown }).code : undefined;
    fail(HOST_ERRORS.INPUT, `trails[${index}].trail is not a readable audit export`, {
      runId,
      reason: typeof code === 'string' ? code : 'E_WORKFLOW_AUDIT_INVALID',
    });
  }
  seen.add(runId);
  // A trail that carries no entry of the run it is filed under cannot be
  // traced; refuse it at construction instead of serving an empty trail.
  if (!audit.all().some((entry) => entry.runId === runId)) {
    fail(HOST_ERRORS.INPUT, `trails[${index}].trail carries no entry for its run`, { runId });
  }
  return Object.freeze({ runId, audit });
}

function summaryOf(trail: StoredTrail): Readonly<Record<string, unknown>> {
  const verification = trail.audit.verify();
  return Object.freeze({
    runId: trail.runId,
    entries: trail.audit.all().length,
    verify: verification,
    head: trail.audit.head().seq,
    status: trail.audit.trace(trail.runId).status,
  });
}

function detailOf(trail: StoredTrail): Readonly<Record<string, unknown>> {
  return Object.freeze({
    runId: trail.runId,
    entries: trail.audit.all(),
    verify: trail.audit.verify(),
    trace: trail.audit.trace(trail.runId),
  });
}

/**
 * Build the audit/replay surface of the example host. Every option is
 * validated once at construction so a misconfigured host fails before serving
 * a request.
 */
export function createAuditSurfaceHost(options: AuditSurfaceHostOptions): AuditSurfaceHost {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'audit surface host options must be an object');
  if (!Array.isArray(options.trails) || options.trails.length === 0) {
    fail(HOST_ERRORS.INPUT, 'trails must be a non-empty array');
  }
  const seen = new Set<string>();
  const byId = new Map<string, StoredTrail>();
  for (let index = 0; index < options.trails.length; index += 1) {
    const trail = parseTrail(options.trails[index], index, seen);
    byId.set(trail.runId, trail);
  }

  return Object.freeze({
    handle(request: AuditSurfaceRequest): AuditSurfaceReply {
      const method = request?.method ?? 'GET';
      const path = parsePath(request?.path ?? '');
      if (method === 'GET' && path === '/audit/trails') {
        const trails = [...byId.values()].map((trail) => summaryOf(trail))
          .sort((left, right) => String(left.runId).localeCompare(String(right.runId)));
        return envelope(Object.freeze({ trails: Object.freeze(trails) }));
      }
      const detail = /^\/audit\/trails\/([^/]+)$/.exec(path);
      if (method === 'GET' && detail !== null) {
        const runId = decodeSegment(detail[1]!);
        const trail = runId === null ? undefined : byId.get(runId);
        if (trail === undefined) return refusal(404, HOST_ERRORS.INPUT, 'unknown audit trail');
        return envelope(detailOf(trail));
      }
      return refusal(404, HOST_ERRORS.INPUT, 'unknown route');
    },
  });
}
