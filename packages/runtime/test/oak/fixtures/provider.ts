// Test-only reference provider: a complete in-memory OakKernelProvider.
//
// The product package ships the provider contract and the router, not an
// implementation: a host injects its own provider (the cortex-backed adapters
// live in the host packages). This fixture gives the router, HTTP adapter and
// contract tests a real provider to drive without shipping one to users.

import {
  OAK_ERRORS, OakError, OAK_PROVIDER_CONTRACT, buildGraphSnapshot, applyPatch, compileKernel,
  createEvaluator, executeKernel, kernelView, KernelLineage, proposePatch as proposeKernelPatch,
  schemaDigest, AuditTrail, buildBundle, readModel as buildReadModel,
} from '../../../dist/oak/index.js';
import type {
  OakAuditHead, OakBundle, OakCompileRequest, OakCompiledSummary, OakEvaluator, OakKernel,
  OakKernelProvider, OakKernelView, OakLineageView, OakPatch, OakReadModel, OakVerdict,
} from '../../../dist/oak/index.js';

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
