// Optional bridge to a host-injected Oak kernel port.
//
// A compiled kernel exposes typed functions as tools. Skills may bind those
// functions as steps: `oakSkill` turns the kernel catalog (or a named subset)
// into a skill whose steps carry the tool name and its declared types, and
// `runOakSkillStep` executes one such step through the injected port. The
// engine is never imported; the only contract is `operon.oak.port/1` from
// specs, so skills stay usable without a kernel and adopt one when a host
// injects it.

import { OAK_KERNEL_PORT } from '@agentix-e/operon-specs';
import type {
  OakKernelPort, OakKernelToolDescriptor, OakKernelToolResult,
} from '@agentix-e/operon-specs';
import { hash } from './hash.js';
import type { Skill, SkillStep } from './types.js';

export const SKILL_OAK_ERRORS = Object.freeze({
  E_SKILL_OAK_PORT: 'E_SKILL_OAK_PORT',
  E_SKILL_OAK_TOOL: 'E_SKILL_OAK_TOOL',
} as const);

export class SkillOakError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SkillOakError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function portError(message: string): SkillOakError {
  return new SkillOakError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT, message);
}

/** Validate a host-injected kernel port structurally. */
export function assertSkillOakPort(value: unknown): OakKernelPort {
  if (!isRecord(value)) throw portError('oak port must be an object');
  if (value.contract !== OAK_KERNEL_PORT) {
    throw portError(`oak port contract must be ${OAK_KERNEL_PORT}`);
  }
  if (typeof value.list !== 'function' || typeof value.execute !== 'function') {
    throw portError('oak port needs list() and execute()');
  }
  return value as unknown as OakKernelPort;
}

export interface OakSkillOptions {
  readonly name?: string;
  readonly tools?: readonly string[];
}

function stepOf(descriptor: OakKernelToolDescriptor): SkillStep {
  return {
    op: 'oak',
    tool: descriptor.name,
    accepts: descriptor.accepts,
    returns: descriptor.returns,
    params: [...descriptor.params],
    kernelId: descriptor.kernelId,
    generation: descriptor.generation,
  };
}

function parseSkillOptions(options: unknown): OakSkillOptions {
  if (options === undefined) return {};
  if (!isRecord(options)) throw portError('oak skill options must be an object');
  const name = options.name;
  if (name !== undefined && (typeof name !== 'string' || name.trim().length === 0)) {
    throw portError('oak skill name must be a non-empty string');
  }
  const tools = options.tools;
  if (tools !== undefined && (!Array.isArray(tools)
    || tools.some((tool) => typeof tool !== 'string' || tool.trim().length === 0))) {
    throw portError('oak skill tools must be an array of non-empty names');
  }
  return {
    ...(name === undefined ? {} : { name }),
    ...(tools === undefined ? {} : { tools: tools as readonly string[] }),
  };
}

/**
 * Build a skill over the kernel's typed functions. Without `tools` every
 * function in the port catalog becomes one step, in catalog order; with
 * `tools` the named subset is bound in the given order. A name the kernel does
 * not expose is a named refusal, never a silently dropped step.
 */
export function oakSkill(port: unknown, options: unknown = undefined): Skill {
  const checked = assertSkillOakPort(port);
  const { name = 'oak-kernel', tools } = parseSkillOptions(options);
  const catalog = checked.list();
  const byName = new Map(catalog.map((descriptor) => [descriptor.name, descriptor]));
  let steps: SkillStep[];
  if (tools === undefined) {
    steps = catalog.map(stepOf);
  } else {
    steps = tools.map((tool) => {
      const descriptor = byName.get(tool);
      if (descriptor === undefined) {
        throw new SkillOakError(
          SKILL_OAK_ERRORS.E_SKILL_OAK_TOOL,
          `kernel has no function ${tool}`,
          { tool, available: catalog.map((entry) => entry.name) },
        );
      }
      return stepOf(descriptor);
    });
  }
  return { name, digest: hash({ name, steps }), steps };
}

/**
 * Execute one oak skill step through the port. The step must be an `oak` step
 * naming a tool; anything else is refused before the port is called.
 */
export function runOakSkillStep(
  port: unknown,
  step: unknown,
  input: unknown,
  options?: { readonly slots?: Record<string, unknown> },
): OakKernelToolResult {
  const checked = assertSkillOakPort(port);
  if (!isRecord(step) || step.op !== 'oak' || typeof step.tool !== 'string' || step.tool.length === 0) {
    throw new SkillOakError(SKILL_OAK_ERRORS.E_SKILL_OAK_TOOL, 'skill step must name an oak tool');
  }
  return checked.execute(step.tool, input, options);
}
