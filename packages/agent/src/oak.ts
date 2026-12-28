// Oak kernel port projection.
//
// The agent never imports the kernel engine: a host injects one
// `OakKernelPort` (its own the host ontology engine-backed kernel wrapped by the oak package)
// and the agent projects the kernel's typed functions into the capability
// registry, then routes `tool` effects through the same port. These checks are
// structural, so the agent stays browser-safe and engine-free.

import { OAK_KERNEL_PORT } from '@agentix-e/operon-specs';
import type { OakKernelPort, OakKernelToolDescriptor } from '@agentix-e/operon-specs';

/** Project a validated port's functions as capability-registry tool entries. */
export function projectOakTools(port: OakKernelPort): readonly OakKernelToolDescriptor[] {
  if (!isOakKernelPort(port)) {
    throw new TypeError('oak port must be an operon.oak.port/1 kernel port');
  }
  return Object.freeze(port.list().map((tool) => Object.freeze({
    name: tool.name,
    accepts: tool.accepts,
    returns: tool.returns,
    params: Object.freeze([...tool.params]),
    kernelId: tool.kernelId,
    generation: tool.generation,
  })));
}

/** Structural validation of a host-injected kernel port. */
export function isOakKernelPort(value: unknown): value is OakKernelPort {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.contract === OAK_KERNEL_PORT
    && typeof record.list === 'function'
    && typeof record.execute === 'function';
}
