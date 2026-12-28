// OakKernelPort adapter: project a frozen kernel's typed functions as tools.
//
// A host injects the port contract from @agentix-e/operon-specs into the agent
// and skills packages; this adapter turns a frozen `OakKernel` into that port.
// Every function in the kernel catalog is listed as one tool descriptor with
// its declared input/output types and parameter names; `execute` runs the
// named function through the constrained interpreter over the kernel's graph
// snapshot and returns a structured result, never throwing on a refusal.

import { OAK_KERNEL_PORT } from '@agentix-e/operon-specs';
import type {
  OakKernelPort, OakKernelToolDescriptor, OakKernelToolResult,
} from '@agentix-e/operon-specs';
import { OAK_ERRORS, OakError } from './errors.js';
import { executeFunction } from './functions.js';
import type { OakFunctionSpec } from './functions.js';
import { graphIndex } from './graph.js';
import { verifyKernelDigest } from './kernel.js';
import type { OakKernel } from './kernel.js';

export const OAK_PORT_ERRORS = Object.freeze({
  E_OAK_TOOL_UNKNOWN: 'E_OAK_TOOL_UNKNOWN',
  E_OAK_TOOL_FAILED: 'E_OAK_TOOL_FAILED',
} as const);

/**
 * Build the kernel port over a frozen kernel. The kernel digest is verified
 * before any function can run, so a port never serves bytes that drifted from
 * their content address.
 */
export function createOakPort(kernel: OakKernel): OakKernelPort {
  if (!kernel || kernel.frozen !== true) {
    throw new OakError(OAK_ERRORS.KERNEL_FROZEN, 'the tool port needs a frozen kernel');
  }
  const kernelId = verifyKernelDigest(kernel);
  const byName = new Map<string, OakFunctionSpec>();
  const descriptors: OakKernelToolDescriptor[] = kernel.functions.map((spec) => {
    byName.set(spec.name, spec);
    return Object.freeze({
      name: spec.name,
      accepts: spec.accepts,
      returns: spec.returns,
      params: Object.freeze([...spec.params]),
      kernelId,
      generation: kernel.generation,
    });
  });
  const index = graphIndex(kernel.graph);
  return Object.freeze({
    contract: OAK_KERNEL_PORT,
    list: (): readonly OakKernelToolDescriptor[] => Object.freeze(descriptors),
    execute(
      name: string,
      input: unknown,
      options?: { readonly slots?: Record<string, unknown> },
    ): OakKernelToolResult {
      const spec = byName.get(name);
      if (spec === undefined) {
        return Object.freeze({
          ok: false,
          code: OAK_PORT_ERRORS.E_OAK_TOOL_UNKNOWN,
          message: `unknown kernel function ${String(name)}`,
        });
      }
      try {
        const executed = executeFunction(spec, {
          snapshot: kernel.graph,
          schema: kernel.schema,
          input,
          slots: options?.slots ?? {},
          index,
        });
        return Object.freeze({
          ok: true,
          kind: executed.kind,
          value: executed.value,
          trace: executed.trace,
        });
      } catch (error) {
        const failure = error as { code?: unknown; message?: unknown } | null | undefined;
        return Object.freeze({
          ok: false,
          code: typeof failure?.code === 'string' ? failure.code : OAK_PORT_ERRORS.E_OAK_TOOL_FAILED,
          message: typeof failure?.message === 'string' ? failure.message : 'kernel function failed',
        });
      }
    },
  });
}
