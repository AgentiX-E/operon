// The kernel provider contract and the built-in provider.
//
// A host talks to a compiled-kernel store through `OakKernelProvider` and
// nothing else. The contract is deliberately small and transport-free: compile
// a kernel from a schema, corpus and evaluator; read its frozen definition
// view; run a read-only query; propose and approve generation patches; expose
// the lineage, the audit head, a self-addressed evidence bundle and the bounded
// read model. Any host may inject its own implementation of this contract --
// the built-in provider below is the reference one and the only one this
// package owns. The contract carries no host-specific name, type or dependency,
// so swapping the provider needs no change to this package.

import { OAK_ERRORS, OakError } from './errors.js';
import { OAK_CONTRACT_VERSION } from './errors.js';
import { deepFreeze } from './canonical.js';
import { buildGraphSnapshot } from './graph.js';
import type { OakDeriveRule, OakGraphSnapshot } from './graph.js';
import {
  applyPatch, compileKernel, executeKernel, KernelLineage, proposePatch as proposeKernelPatch,
} from './kernel.js';
import type {
  OakAnchor, OakApprovalRecord, OakEvaluatorRecord, OakKernel, OakPatch, OakPolicy, OakPolicyResolved,
  OakVerdict,
} from './kernel.js';
import { createEvaluator } from './evaluator.js';
import type { OakEvaluator } from './evaluator.js';
import type { OakFunctionSpec, OakTrialOptions } from './functions.js';
import { schemaDigest } from './schema.js';
import type { OakQuery, OakSchema } from './schema.js';
import { AuditTrail, buildBundle } from './audit.js';
import type { OakBundle } from './audit.js';
import { readModel as buildReadModel } from './observe.js';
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

export interface OakProviderOptions {
  /** The evaluator a kernel is pinned to when a compile request does not carry one. */
  readonly evaluator?: OakEvaluator;
  readonly lineageId?: string;
  readonly writer?: string;
}

/**
 * The built-in provider: pure compile, query, patch and audit logic over an
 * in-memory kernel store. Every mutation goes through compile or approve; a
 * query is read-only and never appends to the audit trail.
 */
export function createOakProvider(options: OakProviderOptions = {}): OakKernelProvider {
  const defaultEvaluator: OakEvaluator = options.evaluator ?? createEvaluator();
  const lineage = new KernelLineage(options.lineageId === undefined ? {} : { id: options.lineageId });
  const trail = new AuditTrail(options.writer === undefined ? {} : { writer: options.writer });
  const patches = new Map<string, OakPatch>();
  const verdicts: OakVerdict[] = [];
  let bundleEvaluator: OakEvaluator = defaultEvaluator;

  const kernelOf = (kernelId: string): OakKernel => {
    const kernel = lineage.kernels.get(kernelId);
    if (!kernel) {
      throw new OakError(OAK_ERRORS.KERNEL_NOT_FOUND, `no kernel ${kernelId}`, { kernelId });
    }
    return kernel;
  };

  return {
    contract: OAK_PROVIDER_CONTRACT,
    name: 'builtin',

    compile(request: OakCompileRequest): OakCompiledSummary {
      const graph = buildGraphSnapshot({
        schema: request.schema,
        records: request.records,
        ...(request.chunkSize === undefined ? {} : { chunkSize: request.chunkSize }),
        ...(request.deriveRules === undefined ? {} : { deriveRules: request.deriveRules }),
      });
      const evaluator = request.evaluator ?? defaultEvaluator;
      bundleEvaluator = evaluator as OakEvaluator;
      const compiled = compileKernel({
        schema: request.schema,
        functions: request.functions ?? [],
        graph,
        policy: request.policy ?? {},
        evaluator,
        ...(request.toolchain === undefined ? {} : { toolchain: request.toolchain }),
        ...(request.generation === undefined ? {} : { generation: request.generation }),
        ...(request.parentRef === undefined ? {} : { parentRef: request.parentRef }),
        ...(request.ows === undefined ? {} : { ows: request.ows }),
      });
      lineage.adopt(compiled);
      trail.append({
        operation: 'compile', actor: 'provider', resource: compiled.id,
        details: { kernelId: compiled.id, generation: compiled.generation },
      });
      trail.append({
        operation: 'freeze', actor: 'provider', resource: compiled.id,
        details: { kernelId: compiled.id },
      });
      return {
        kernelId: compiled.id,
        generation: compiled.generation,
        schemaDigest: schemaDigest(compiled.schema),
        graphFingerprint: compiled.graph.fingerprint,
        frozen: compiled.frozen,
      };
    },

    get(kernelId: string): OakKernelView | null {
      const kernel = lineage.kernels.get(kernelId);
      return kernel ? kernelView(kernel) : null;
    },

    query(kernelId, query, queryOptions = {}) {
      const kernel = kernelOf(kernelId);
      const verdict = executeKernel(kernel, query, {
        ...(queryOptions.slots === undefined ? {} : { slots: queryOptions.slots }),
        ...(queryOptions.applyFinalizer === undefined ? {} : { applyFinalizer: queryOptions.applyFinalizer }),
      });
      verdicts.push(verdict);
      return verdict;
    },

    proposePatch(kernelId, sigmas, proposeOptions) {
      const kernel = kernelOf(kernelId);
      const patch = proposeKernelPatch(kernel, sigmas, {
        round: proposeOptions.round,
        ...(proposeOptions.sampleKeys === undefined ? {} : { sampleKeys: proposeOptions.sampleKeys }),
        ...(proposeOptions.judge === undefined ? {} : { judge: proposeOptions.judge }),
      });
      patches.set(patch.patchId, patch);
      trail.append({
        operation: 'replan', actor: 'judge', resource: patch.patchId,
        details: { patchId: patch.patchId, baseKernelId: kernel.id, round: patch.round },
      });
      return patch;
    },

    patch(patchId: string): OakPatch | null {
      return patches.get(patchId) ?? null;
    },

    approve(patchId, input) {
      const patch = patches.get(patchId);
      if (!patch) throw new OakError(OAK_ERRORS.PATCH_NOT_FOUND, `no patch ${patchId}`, { patchId });
      const kernel = kernelOf(patch.baseKernelId);
      const applied = applyPatch({
        kernel,
        patch,
        approvals: input.approvals,
        ...(input.anchor === undefined ? {} : { anchor: input.anchor }),
        ...(input.trial === undefined ? {} : { trial: input.trial }),
        ...(input.actor === undefined ? {} : { actor: input.actor }),
        lineage,
      });
      lineage.adopt(applied.kernel);
      trail.append({
        operation: 'approve', actor: applied.record.approvedBy, resource: applied.kernel.id,
        details: { patchId: patch.patchId, kernelId: applied.kernel.id, parentRef: kernel.id },
      });
      trail.append({
        operation: 'replan', actor: 'provider', resource: applied.kernel.id,
        details: { kernelId: applied.kernel.id, generation: applied.kernel.generation, parentRef: kernel.id },
      });
      return {
        patchId: patch.patchId,
        kernelId: applied.kernel.id,
        parentRef: kernel.id,
        generation: applied.kernel.generation,
      };
    },

    lineage(): OakLineageView {
      return {
        kernels: lineage.generations().map((k) => ({ id: k.id, generation: k.generation, parentRef: k.parentRef })),
        replans: lineage.replannedCount(),
      };
    },

    auditHead(): OakAuditHead {
      return { length: trail.events.length, head: trail.head() };
    },

    bundle(): OakBundle {
      return buildBundle({
        trail,
        kernels: lineage.generations().map((k) => ({ ...k, schemaDigest: schemaDigest(k.schema) })),
        verdicts,
        evaluator: bundleEvaluator,
      });
    },

    readModel(): OakReadModel {
      return buildReadModel({ lineage, trail, verdicts });
    },
  };
}
