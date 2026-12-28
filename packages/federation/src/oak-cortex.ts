// Cortex-backed oak kernel port for the federation host.
//
// The federation host owns no ontology store: a host that links cortex injects it as
// a value. Cortex compiles the declarative ontology (classes and properties)
// into shapes and an ontology fingerprint; this adapter validates the ontology
// through that injected compiler, compiles a frozen oak kernel over the record
// corpus with the cortex fingerprint as its evaluator digest, and projects the
// kernel's typed functions as an `operon.oak.port/1` port. The agent and skills
// packages consume the port through injection, so neither imports cortex.

import { oak as __oak } from '@agentix-e/operon-runtime';
const { createOakPort, ontologyKernel } = __oak;
import type { OakKernelPort } from '@agentix-e/operon-specs';
import { FederationError, FEDERATION_ERRORS } from './errors.js';

export interface CortexOntologyLike {
  readonly id: string;
  readonly classes: readonly unknown[];
  readonly properties: readonly unknown[];
}

export interface CortexOntologyCompilerLike {
  compileOntology(document: CortexOntologyLike): unknown;
}

export interface FederationCortexOakOptions {
  readonly cortex: CortexOntologyCompilerLike;
  readonly ontology: CortexOntologyLike;
  readonly records: readonly Record<string, unknown>[];
  readonly functions?: readonly unknown[];
  readonly evaluatorId?: string;
}

export const FEDERATION_CORTEX_OAK_DEFAULTS = Object.freeze({
  evaluatorId: 'federation:cortex-ontology',
});

const OPTION_KEYS = Object.freeze(['cortex', 'ontology', 'records', 'functions', 'evaluatorId'] as const);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function configError(message: string): FederationError {
  return new FederationError(FEDERATION_ERRORS.CONFIG, message);
}

function parseOptions(options: unknown): {
  readonly cortex: CortexOntologyCompilerLike;
  readonly ontology: unknown;
  readonly records: readonly unknown[];
  readonly functions: readonly unknown[];
  readonly evaluatorId: string;
} {
  if (!isPlainObject(options)) throw configError('federation cortex oak options must be an object');
  const unknown = Object.keys(options).filter((key) => !(OPTION_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) throw configError('federation cortex oak options have unknown fields');
  const cortex = options.cortex;
  if (!isPlainObject(cortex) || typeof cortex.compileOntology !== 'function') {
    throw configError('cortex oak options need a cortex value with compileOntology()');
  }
  const records = options.records;
  if (!Array.isArray(records)) throw configError('cortex oak records must be an array');
  const functions = options.functions === undefined ? [] : options.functions;
  if (!Array.isArray(functions)) throw configError('cortex oak functions must be an array');
  const evaluatorId = options.evaluatorId === undefined ? FEDERATION_CORTEX_OAK_DEFAULTS.evaluatorId : options.evaluatorId;
  if (typeof evaluatorId !== 'string' || evaluatorId.trim().length === 0) {
    throw configError('cortex oak evaluatorId must be a non-empty string');
  }
  return {
    cortex: cortex as unknown as CortexOntologyCompilerLike,
    ontology: options.ontology,
    records,
    functions,
    evaluatorId,
  };
}

/**
 * Compile the injected cortex ontology into a frozen kernel and wrap it as the
 * `operon.oak.port/1` port the agent and skills consume. Cortex refuses an
 * invalid ontology at compile time; a compiler that returns no fingerprint is
 * a named config refusal, never an unpinned kernel.
 */
export function createFederationOakKernelPort(options: unknown): OakKernelPort {
  const parsed = parseOptions(options);
  let compiled: unknown;
  try {
    compiled = parsed.cortex.compileOntology(parsed.ontology as CortexOntologyLike);
  } catch {
    throw configError('cortex compileOntology refused the ontology');
  }
  const fingerprint = isPlainObject(compiled) ? compiled.fingerprint : undefined;
  if (typeof fingerprint !== 'string' || fingerprint.trim().length === 0) {
    throw configError('cortex compileOntology must return a non-empty fingerprint');
  }
  return createOakPort(ontologyKernel({
    ontology: parsed.ontology,
    records: parsed.records,
    functions: parsed.functions,
    evaluatorId: parsed.evaluatorId,
    fingerprint,
  }));
}
