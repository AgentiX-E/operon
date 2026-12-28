// The transport-free router for the compiled-kernel API.
//
// The router owns no socket and no kernel state of its own: it decodes a
// request, calls the injected provider, and returns `{ status, body }`. The
// routes are the compiled-kernel contract:
//
//   POST /oak/kernels
//   GET  /oak/kernels/{kernelId}
//   POST /oak/kernels/{kernelId}/query
//   POST /oak/patches
//   POST /oak/patches/{patchId}/approve
//   GET  /oak/audit/head
//   POST /oak/audit/bundle
//
// Compile and patch-proposal posts accept an `Idempotency-Key` header: the same
// key with the same body replays the original response, the same key with a
// different body is refused with E_OAK_IDEMPOTENCY_CONFLICT. Every refusal is a
// named OakError code; a query refusal is a 200 with a structured verdict (the
// query is read-only evidence, not a transport error).

import { OAK_ERRORS, OakError } from './errors.js';
import { digestOf } from './canonical.js';
import type { OakCompileRequest, OakKernelProvider, OakPatchApproveInput } from './provider.js';
import type { OakDeriveRule } from './graph.js';
import type { OakAnchor, OakApprovalRecord, OakPolicy } from './kernel.js';
import type { OakFunctionSpec, OakTrialOptions } from './functions.js';
import type { OakQuery, OakSchema } from './schema.js';

export interface OakRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
  readonly body?: unknown;
}

export interface OakResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export interface OakRouter {
  handle(request: OakRequest): OakResponse;
  readonly routes: readonly string[];
}

export const OAK_ROUTES = Object.freeze([
  'POST /oak/kernels',
  'GET /oak/kernels/{kernelId}',
  'POST /oak/kernels/{kernelId}/query',
  'POST /oak/patches',
  'POST /oak/patches/{patchId}/approve',
  'GET /oak/audit/head',
  'POST /oak/audit/bundle',
]);

const STATUS: Readonly<Record<string, number>> = Object.freeze({
  [OAK_ERRORS.REQUEST_INVALID]: 400,
  [OAK_ERRORS.QUERY_INVALID]: 400,
  [OAK_ERRORS.INCONSISTENT_ONTOLOGY]: 400,
  [OAK_ERRORS.UNSATISFIABLE_CLASS]: 400,
  [OAK_ERRORS.UNKNOWN_CLASS]: 400,
  [OAK_ERRORS.UNKNOWN_PROPERTY]: 400,
  [OAK_ERRORS.FUNCTION_UNTYPED]: 400,
  [OAK_ERRORS.FUNCTION_DUPLICATE]: 400,
  [OAK_ERRORS.FUNCTION_UNKNOWN]: 400,
  [OAK_ERRORS.UNKNOWN_OPERATOR]: 400,
  [OAK_ERRORS.TRIAL_FAILED]: 400,
  [OAK_ERRORS.DSL_FORBIDDEN_NODE]: 400,
  [OAK_ERRORS.GRAPH_MISSING_FIELD]: 400,
  [OAK_ERRORS.GRAPH_DANGLING]: 400,
  [OAK_ERRORS.GRAPH_DISCONNECTED]: 400,
  [OAK_ERRORS.EVALUATOR_VERSION_MISMATCH]: 400,
  [OAK_ERRORS.KERNEL_NOT_FOUND]: 404,
  [OAK_ERRORS.PATCH_NOT_FOUND]: 404,
  [OAK_ERRORS.ROUTE_UNKNOWN]: 404,
  [OAK_ERRORS.PATCH_NOT_SIGNED]: 403,
  [OAK_ERRORS.KERNEL_FROZEN]: 409,
  [OAK_ERRORS.KERNEL_DIGEST_MISMATCH]: 409,
  [OAK_ERRORS.GENERATION_CAP]: 409,
  [OAK_ERRORS.IDEMPOTENCY_CONFLICT]: 409,
  [OAK_ERRORS.DENOMINATOR_DRIFT]: 409,
  [OAK_ERRORS.METHOD_NOT_ALLOWED]: 405,
  [OAK_ERRORS.CONFIG]: 400,
  [OAK_ERRORS.PROVIDER_CONTRACT]: 400,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const refuse = (status: number, code: string, message: string, details?: Record<string, unknown>): OakResponse => ({
  status,
  body: { ok: false, code, message, ...(details === undefined ? {} : { details }) },
});

const errorResponse = (err: unknown): OakResponse => {
  const details = err as { code?: unknown; message?: unknown; details?: unknown } | null | undefined;
  const code = typeof details?.code === 'string' ? details.code : OAK_ERRORS.CONFIG;
  const message = typeof details?.message === 'string' ? details.message : 'internal error';
  const status = typeof details?.code === 'string' ? (STATUS[details.code] ?? 500) : 500;
  const extra = isRecord(details?.details) ? details.details : undefined;
  return refuse(status, code, message, extra);
};

function assertOptional(body: Record<string, unknown>, key: string, check: (value: unknown) => boolean, label: string): void {
  const value = body[key];
  if (value !== undefined && !check(value)) {
    throw new OakError(OAK_ERRORS.REQUEST_INVALID, `${key} must be ${label}`);
  }
}

const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every((v) => typeof v === 'string');

function parseCompileRequest(body: unknown): OakCompileRequest {
  if (!isRecord(body)) throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'compile body must be a JSON object');
  if (!isRecord(body.schema)) throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'compile needs a schema object');
  if (!Array.isArray(body.records)) throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'compile needs a records array');
  assertOptional(body, 'functions', Array.isArray, 'an array');
  assertOptional(body, 'policy', isRecord, 'an object');
  assertOptional(body, 'evaluator', isRecord, 'an object');
  assertOptional(body, 'deriveRules', Array.isArray, 'an array');
  assertOptional(body, 'chunkSize', (v) => typeof v === 'number', 'a number');
  assertOptional(body, 'toolchain', (v) => typeof v === 'string', 'a string');
  assertOptional(body, 'generation', (v) => typeof v === 'number', 'a number');
  assertOptional(body, 'parentRef', (v) => v === null || typeof v === 'string', 'a string or null');
  return {
    schema: body.schema as unknown as OakSchema,
    records: body.records as readonly Record<string, unknown>[],
    ...(body.functions === undefined ? {} : { functions: body.functions as readonly OakFunctionSpec[] }),
    ...(body.policy === undefined ? {} : { policy: body.policy as OakPolicy }),
    ...(body.evaluator === undefined ? {} : { evaluator: body.evaluator as { id: string; digest: string; rules?: readonly string[] } }),
    ...(body.deriveRules === undefined ? {} : { deriveRules: body.deriveRules as readonly OakDeriveRule[] }),
    ...(body.chunkSize === undefined ? {} : { chunkSize: body.chunkSize as number }),
    ...(body.toolchain === undefined ? {} : { toolchain: body.toolchain as string }),
    ...(body.generation === undefined ? {} : { generation: body.generation as number }),
    ...(body.parentRef === undefined ? {} : { parentRef: body.parentRef as string | null }),
    ...(body.ows === undefined ? {} : { ows: body.ows }),
  };
}

function parseQueryRequest(body: unknown): { query: OakQuery; slots?: Record<string, unknown>; applyFinalizer?: boolean | null } {
  if (!isRecord(body)) throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'query body must be a JSON object');
  if (!isRecord(body.query)) throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'query body needs a query object');
  assertOptional(body, 'slots', isRecord, 'an object');
  assertOptional(body, 'applyFinalizer', (v) => v === null || typeof v === 'boolean', 'a boolean or null');
  return {
    query: body.query as unknown as OakQuery,
    ...(body.slots === undefined ? {} : { slots: body.slots as Record<string, unknown> }),
    ...(body.applyFinalizer === undefined ? {} : { applyFinalizer: body.applyFinalizer as boolean | null }),
  };
}

function parseProposeRequest(body: unknown): { kernelId: string; sigmas: readonly unknown[]; round: number; sampleKeys?: readonly string[]; judge?: string } {
  if (!isRecord(body)) throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'patch body must be a JSON object');
  if (typeof body.kernelId !== 'string' || body.kernelId.length === 0) {
    throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'patch body needs a kernelId');
  }
  if (!Array.isArray(body.sigmas)) throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'patch body needs a sigmas array');
  if (typeof body.round !== 'number') throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'patch body needs a numeric round');
  assertOptional(body, 'sampleKeys', isStringArray, 'a string array');
  assertOptional(body, 'judge', (v) => typeof v === 'string', 'a string');
  return {
    kernelId: body.kernelId,
    sigmas: body.sigmas,
    round: body.round,
    ...(body.sampleKeys === undefined ? {} : { sampleKeys: body.sampleKeys as readonly string[] }),
    ...(body.judge === undefined ? {} : { judge: body.judge as string }),
  };
}

function parseApproveRequest(body: unknown): OakPatchApproveInput {
  if (!isRecord(body)) throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'approval body must be a JSON object');
  if (!Array.isArray(body.approvals)) throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'approval body needs an approvals array');
  assertOptional(body, 'anchor', (v) => v === null || isRecord(v), 'an object or null');
  assertOptional(body, 'trial', (v) => v === null || isRecord(v), 'an object or null');
  assertOptional(body, 'actor', (v) => typeof v === 'string', 'a string');
  return {
    approvals: body.approvals as readonly OakApprovalRecord[],
    ...(body.anchor === undefined ? {} : { anchor: body.anchor as OakAnchor | null }),
    ...(body.trial === undefined ? {} : { trial: body.trial as OakTrialOptions | null }),
    ...(body.actor === undefined ? {} : { actor: body.actor as string }),
  };
}

interface IdempotencyEntry {
  readonly route: string;
  readonly fingerprint: string;
  readonly response: OakResponse;
}

export interface OakRouterOptions {
  readonly idempotencyCapacity?: number;
}

const DEFAULT_IDEMPOTENCY_CAPACITY = 256;

function idempotencyKeyOf(headers: OakRequest['headers']): string | null {
  if (!headers) return null;
  const raw = headers['idempotency-key'] ?? headers['Idempotency-Key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Create a router over one provider. The router keeps only idempotency records;
 * all kernel, patch, lineage and audit state belongs to the provider.
 */
export function createOakRouter(provider: OakKernelProvider, options: OakRouterOptions = {}): OakRouter {
  const capacity = options.idempotencyCapacity ?? DEFAULT_IDEMPOTENCY_CAPACITY;
  if (!Number.isInteger(capacity) || capacity < 1) {
    throw new OakError(OAK_ERRORS.CONFIG, 'idempotencyCapacity must be a positive integer');
  }
  const idempotency = new Map<string, IdempotencyEntry>();

  const handle = (request: OakRequest): OakResponse => {
    const rawPath = request.path.split('?')[0]!.trim();
    let segments: string[];
    try {
      segments = rawPath.split('/').filter((s) => s.length > 0).map((s) => decodeURIComponent(s));
    } catch {
      return refuse(404, OAK_ERRORS.ROUTE_UNKNOWN, `unknown route ${request.method} ${rawPath}`);
    }
    try {
      if (segments[0] !== 'oak' || segments.length < 2) {
        return refuse(404, OAK_ERRORS.ROUTE_UNKNOWN, `unknown route ${request.method} ${rawPath}`);
      }
      const method = request.method.toUpperCase();
      if (segments[1] === 'kernels') {
        if (segments.length === 2) {
          if (method !== 'POST') return refuse(405, OAK_ERRORS.METHOD_NOT_ALLOWED, 'compile only accepts POST');
          return withIdempotency(idempotency, capacity, request, 'POST /oak/kernels', () => {
            const summary = provider.compile(parseCompileRequest(request.body));
            return { status: 200, body: { ok: true, ...summary } };
          });
        }
        if (segments.length === 3) {
          if (method !== 'GET') return refuse(405, OAK_ERRORS.METHOD_NOT_ALLOWED, 'kernel view only accepts GET');
          const view = provider.get(segments[2]!);
          if (!view) return refuse(404, OAK_ERRORS.KERNEL_NOT_FOUND, `no kernel ${segments[2]!}`);
          return { status: 200, body: { ok: true, kernel: view as unknown as Record<string, unknown> } };
        }
        if (segments.length === 4 && segments[3] === 'query') {
          if (method !== 'POST') return refuse(405, OAK_ERRORS.METHOD_NOT_ALLOWED, 'query only accepts POST');
          const parsed = parseQueryRequest(request.body);
          const verdict = provider.query(segments[2]!, parsed.query, {
            ...(parsed.slots === undefined ? {} : { slots: parsed.slots }),
            ...(parsed.applyFinalizer === undefined ? {} : { applyFinalizer: parsed.applyFinalizer }),
          });
          return { status: 200, body: { ok: true, verdict: verdict as unknown as Record<string, unknown> } };
        }
        return refuse(404, OAK_ERRORS.ROUTE_UNKNOWN, `unknown route ${method} ${rawPath}`);
      }
      if (segments[1] === 'patches') {
        if (segments.length === 2) {
          if (method !== 'POST') return refuse(405, OAK_ERRORS.METHOD_NOT_ALLOWED, 'patch proposal only accepts POST');
          return withIdempotency(idempotency, capacity, request, 'POST /oak/patches', () => {
            const parsed = parseProposeRequest(request.body);
            const patch = provider.proposePatch(parsed.kernelId, parsed.sigmas, {
              round: parsed.round,
              ...(parsed.sampleKeys === undefined ? {} : { sampleKeys: parsed.sampleKeys }),
              ...(parsed.judge === undefined ? {} : { judge: parsed.judge }),
            });
            return { status: 200, body: { ok: true, patchId: patch.patchId, patch: patch as unknown as Record<string, unknown> } };
          });
        }
        if (segments.length === 4 && segments[3] === 'approve') {
          if (method !== 'POST') return refuse(405, OAK_ERRORS.METHOD_NOT_ALLOWED, 'approval only accepts POST');
          const input = parseApproveRequest(request.body);
          const result = provider.approve(segments[2]!, input);
          return { status: 200, body: { ok: true, ...result } };
        }
        return refuse(404, OAK_ERRORS.ROUTE_UNKNOWN, `unknown route ${method} ${rawPath}`);
      }
      if (segments[1] === 'audit' && segments.length === 3) {
        if (segments[2] === 'head') {
          if (method !== 'GET') return refuse(405, OAK_ERRORS.METHOD_NOT_ALLOWED, 'audit head only accepts GET');
          return { status: 200, body: { ok: true, ...provider.auditHead() } };
        }
        if (segments[2] === 'bundle') {
          if (method !== 'POST') return refuse(405, OAK_ERRORS.METHOD_NOT_ALLOWED, 'audit bundle only accepts POST');
          return { status: 200, body: { ok: true, bundle: provider.bundle() as unknown as Record<string, unknown> } };
        }
      }
      return refuse(404, OAK_ERRORS.ROUTE_UNKNOWN, `unknown route ${method} ${rawPath}`);
    } catch (err) {
      return errorResponse(err);
    }
  };
  return { handle, routes: OAK_ROUTES };
}

function withIdempotency(
  store: Map<string, IdempotencyEntry>,
  capacity: number,
  request: OakRequest,
  route: string,
  produce: () => OakResponse,
): OakResponse {
  const key = idempotencyKeyOf(request.headers);
  if (key === null) return produce();
  const fingerprint = digestOf({ route, body: request.body ?? null });
  const existing = store.get(key);
  if (existing) {
    if (existing.route !== route || existing.fingerprint !== fingerprint) {
      return refuse(409, OAK_ERRORS.IDEMPOTENCY_CONFLICT, `idempotency key ${key} was used with a different request`);
    }
    return existing.response;
  }
  const response = produce();
  if (response.status >= 200 && response.status < 300) {
    if (store.size >= capacity) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
    store.set(key, { route, fingerprint, response });
  }
  return response;
}

