// Compile a frozen kernel from a declarative ontology document and a record
// corpus.
//
// Host adapters validate an ontology with their own ontology compiler (the
// host adapters call `compileOntology` and pass its fingerprint here as
// the evaluator digest). This module owns the structural validation and the
// kernel compilation, so every host pins a kernel to the exact ontology it was
// built from without duplicating the checks.

import { OAK_ERRORS, OakError } from './errors.js';
import { kernelFromCorpus } from './kernel.js';
import type { OakKernel } from './kernel.js';
import type { OakFunctionSpec } from './functions.js';
import type { OakSchema } from './schema.js';

export const ONTOLOGY_KERNEL_DEFAULTS = Object.freeze({
  evaluatorId: 'oak:ontology',
});

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function configError(message: string): OakError {
  return new OakError(OAK_ERRORS.CONFIG, message);
}

/**
 * Build a frozen kernel whose schema is the ontology document and whose
 * evaluator digest is the caller-supplied ontology fingerprint. Classes and
 * properties are checked structurally here; logical validity (disjointness,
 * satisfiability, graph gates) is enforced by the kernel compile.
 */
export function ontologyKernel(input: unknown): OakKernel {
  if (!isRecord(input)) throw configError('ontology kernel input must be an object');
  const ontology = input.ontology;
  if (!isRecord(ontology) || typeof ontology.id !== 'string' || ontology.id.trim().length === 0) {
    throw configError('ontology needs a non-empty string id');
  }
  if (!Array.isArray(ontology.classes) || ontology.classes.length === 0) {
    throw configError('ontology needs a non-empty classes array');
  }
  if (!Array.isArray(ontology.properties)) {
    throw configError('ontology properties must be an array');
  }
  const records = input.records;
  if (!Array.isArray(records)) throw configError('records must be an array');
  const fingerprint = input.fingerprint;
  if (typeof fingerprint !== 'string' || fingerprint.trim().length === 0) {
    throw configError('fingerprint must be a non-empty string');
  }
  const evaluatorId = input.evaluatorId === undefined
    ? ONTOLOGY_KERNEL_DEFAULTS.evaluatorId
    : input.evaluatorId;
  if (typeof evaluatorId !== 'string' || evaluatorId.trim().length === 0) {
    throw configError('evaluatorId must be a non-empty string');
  }
  const functions = input.functions === undefined ? [] : input.functions;
  if (!Array.isArray(functions)) throw configError('functions must be an array');
  return kernelFromCorpus({
    schema: ontology as unknown as OakSchema,
    records: records as ReadonlyArray<Record<string, unknown>>,
    functions: functions as readonly OakFunctionSpec[],
    evaluator: { id: evaluatorId, digest: fingerprint },
  });
}
