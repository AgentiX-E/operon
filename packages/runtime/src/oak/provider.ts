// The kernel provider contract.
//
// A host talks to a compiled-kernel store through `OakKernelProvider` and
// nothing else. The contract is deliberately small and transport-free: compile
// a kernel from a schema, corpus and evaluator; read its frozen definition
// view; run a read-only query; propose and approve generation patches; expose
// the lineage, the audit head, a self-addressed evidence bundle and the bounded
// read model. This package ships the contract, the router and the HTTP
// adapter; the provider itself is always injected by a host (the the host ontology engine-backed
// reference adapters live in the host packages), so the contract carries no
// host-specific name, type or dependency.

import { OAK_ERRORS, OakError, OAK_CONTRACT_VERSION } from './errors.js';
import { deepFreeze } from './canonical.js';
import type { OakDeriveRule, OakGraphSnapshot } from './graph.js';
import type {
  OakAnchor, OakApprovalRecord, OakEvaluatorRecord, OakKernel, OakPatch, OakPolicy, OakPolicyResolved,
  OakVerdict,
} from './kernel.js';
import type { OakFunctionSpec, OakTrialOptions } from './functions.js';
import { schemaDigest } from './schema.js';
import type { OakQuery, OakSchema } from './schema.js';
import type { OakBundle } from './audit.js';
import type { OakReadModel } from './observe.js';

export const OAK_PROVIDER_CONTRACT = 'operon.oak.provider/1' as const;

export interface OakCompileRequest {
  readonly schema: OakSchema;
  readonly records: readonly Record<string, unknown>[];
  readonly functions?: readonly OakFunctionSpec[];
  readonly policy?: OakPolicy;
  readonly evaluator?: { readonly id: string; readonly digest: string; readonly rules?: readonly string[] };
  readonly deriveRules?: readonly OakDeriveRule[];
  readonly chunkSize?: number;
  readonly toolchain?: string;
  readonly generation?: number;
  readonly parentRef?: string | null;
  readonly ows?: unknown;
}

export interface OakCompiledSummary {
  readonly kernelId: string;
  readonly generation: number;
  readonly schemaDigest: string;
  readonly graphFingerprint: string;
  readonly frozen: boolean;
}

export interface OakKernelView {
  readonly kernelId: string;
  readonly contract: string;
  readonly generation: number;
  readonly parentRef: string | null;
  readonly frozen: boolean;
  readonly schema: OakSchema;
  readonly schemaDigest: string;
  readonly graphFingerprint: string;
  readonly graph: { readonly stats: OakGraphSnapshot['stats'] };
  readonly functions: ReadonlyArray<{ readonly name: string; readonly digest: string; readonly accepts: string; readonly returns: string }>;
  readonly policy: OakPolicyResolved;
  readonly evaluator: OakEvaluatorRecord;
  readonly toolchain: string;
  readonly ows: unknown;
}

export interface OakLineageView {
  readonly kernels: ReadonlyArray<{ readonly id: string; readonly generation: number; readonly parentRef: string | null }>;
  readonly replans: number;
}

export interface OakAuditHead {
  readonly length: number;
  readonly head: string;
}

export interface OakPatchProposeOptions {
  readonly round: number;
  readonly sampleKeys?: readonly string[];
  readonly judge?: string;
}

export interface OakPatchApproveInput {
  readonly approvals: readonly OakApprovalRecord[];
  readonly anchor?: OakAnchor | null;
  readonly trial?: OakTrialOptions | null;
  readonly actor?: string;
}

export interface OakPatchApprovalSummary {
  readonly patchId: string;
  readonly kernelId: string;
  readonly parentRef: string;
  readonly generation: number;
}

export interface OakKernelProvider {
  readonly contract: typeof OAK_PROVIDER_CONTRACT;
  readonly name: string;
  compile(request: OakCompileRequest): OakCompiledSummary;
  get(kernelId: string): OakKernelView | null;
  query(kernelId: string, query: OakQuery, options?: { readonly slots?: Record<string, unknown>; readonly applyFinalizer?: boolean | null }): OakVerdict;
  proposePatch(kernelId: string, sigmas: readonly unknown[], options: OakPatchProposeOptions): OakPatch;
  patch(patchId: string): OakPatch | null;
  approve(patchId: string, input: OakPatchApproveInput): OakPatchApprovalSummary;
  lineage(): OakLineageView;
  auditHead(): OakAuditHead;
  bundle(): OakBundle;
  readModel(): OakReadModel;
}

const PROVIDER_METHODS = [
  'compile', 'get', 'query', 'proposePatch', 'patch', 'approve', 'lineage', 'auditHead', 'bundle', 'readModel',
] as const;

/** Validate a host-injected provider against the contract, with a named refusal. */
export function assertOakProvider(value: unknown): OakKernelProvider {
  if (!value || typeof value !== 'object') {
    throw new OakError(OAK_ERRORS.PROVIDER_CONTRACT, 'an oak provider must be an object');
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.contract !== OAK_PROVIDER_CONTRACT) {
    throw new OakError(OAK_ERRORS.PROVIDER_CONTRACT, `provider contract must be ${OAK_PROVIDER_CONTRACT}`, { contract: candidate.contract ?? null });
  }
  for (const method of PROVIDER_METHODS) {
    if (typeof candidate[method] !== 'function') {
      throw new OakError(OAK_ERRORS.PROVIDER_CONTRACT, `provider is missing ${method}()`, { method });
    }
  }
  return value as OakKernelProvider;
}

export function kernelView(kernel: OakKernel): OakKernelView {
  return deepFreeze({
    kernelId: kernel.id,
    contract: OAK_CONTRACT_VERSION,
    generation: kernel.generation,
    parentRef: kernel.parentRef,
    frozen: kernel.frozen,
    schema: kernel.schema,
    schemaDigest: schemaDigest(kernel.schema),
    graphFingerprint: kernel.graph.fingerprint,
    graph: { stats: kernel.graph.stats },
    functions: kernel.functions.map((f) => ({ name: f.name, digest: f.digest, accepts: f.accepts, returns: f.returns })),
    policy: kernel.policy,
    evaluator: kernel.evaluator,
    toolchain: kernel.toolchain,
    ows: kernel.ows,
  });
}
