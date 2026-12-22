// Response projection for an API skill: resolve declared `extract` output
// paths against a response body, report missing paths, and keep the projected
// payload inside a byte budget before it can enter model context.

import { inputError, isObject } from './internal.js';
import type { ProjectedResponse } from '../types.js';

export const PROJECTION_DEFAULT_MAX_BYTES = 65536;

function isIndex(segment: string): boolean {
  if (segment === '') return false;
  for (let at = 0; at < segment.length; at += 1) {
    const code = segment.charCodeAt(at);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function resolvePath(body: unknown, expression: unknown): unknown {
  const segments = String(expression).split('.');
  let value: unknown = body;
  let start = 0;
  if (segments[0] === 'body') start = 1;
  for (let at = start; at < segments.length; at += 1) {
    if (value === null || value === undefined) return undefined;
    const segment = segments[at]!;
    if (Array.isArray(value)) {
      if (!isIndex(segment)) return undefined;
      const items: unknown[] = value;
      value = items[Number(segment)];
      continue;
    }
    if (isObject(value) && Object.prototype.hasOwnProperty.call(value, segment)) {
      value = value[segment];
      continue;
    }
    return undefined;
  }
  return value;
}

/**
 * Project a response body onto a step's declared outputs. Each output path is
 * resolved in sorted output-name order; missing paths are listed (never
 * guessed), and outputs that would exceed `maxBytes` are omitted and reported.
 */
export function projectResponse(
  skill: unknown,
  stepId: unknown,
  body: unknown,
  options: unknown = {},
): ProjectedResponse {
  if (!isObject(skill) || !Array.isArray(skill.steps) || typeof stepId !== 'string' || stepId === '') {
    throw inputError('projectResponse needs a skill and a stepId');
  }
  if (!isObject(options)) throw inputError('projectResponse options must be an object');
  const maxBytes = options.maxBytes === undefined ? PROJECTION_DEFAULT_MAX_BYTES : options.maxBytes;
  if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw inputError('maxBytes must be a positive integer');
  }
  const rawSteps: unknown[] = skill.steps;
  const step = rawSteps.find((candidate): candidate is Record<string, unknown> => isObject(candidate) && candidate.stepId === stepId);
  if (step === undefined) throw inputError(`unknown step ${stepId}`);
  const extractField = step.extract;
  const extract = isObject(extractField) && isObject(extractField.outputs) ? extractField.outputs : {};
  const outputs: Record<string, unknown> = {};
  const missing: string[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const name of Object.keys(extract).sort()) {
    const value = resolvePath(body, extract[name]);
    if (value === undefined) {
      missing.push(name);
      continue;
    }
    const size = Buffer.byteLength(JSON.stringify(value)!, 'utf8');
    if (used + size > maxBytes) {
      omitted.push(name);
      continue;
    }
    outputs[name] = value;
    used += size;
  }
  return Object.freeze({
    stepId,
    outputs,
    missing: Object.freeze(missing) as string[],
    omitted: Object.freeze(omitted) as string[],
    truncated: omitted.length > 0,
    bytes: Buffer.byteLength(JSON.stringify(outputs)!, 'utf8'),
    maxBytes,
  });
}
