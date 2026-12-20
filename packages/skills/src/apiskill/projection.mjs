// Response projection for an API skill: resolve declared `extract` output
// paths against a response body, report missing paths, and keep the projected
// payload inside a byte budget before it can enter model context.

import { inputError, isObject } from './internal.mjs';

export const PROJECTION_DEFAULT_MAX_BYTES = 65536;

function isIndex(segment) {
  if (segment === '') return false;
  for (let at = 0; at < segment.length; at += 1) {
    const code = segment.charCodeAt(at);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function resolvePath(body, expression) {
  const segments = String(expression).split('.');
  let value = body;
  let start = 0;
  if (segments[0] === 'body') start = 1;
  for (let at = start; at < segments.length; at += 1) {
    if (value === null || value === undefined) return undefined;
    const segment = segments[at];
    if (Array.isArray(value)) {
      if (!isIndex(segment)) return undefined;
      value = value[Number(segment)];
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
export function projectResponse(skill, stepId, body, options = {}) {
  if (!isObject(skill) || !Array.isArray(skill.steps) || typeof stepId !== 'string' || stepId === '') {
    throw inputError('projectResponse needs a skill and a stepId');
  }
  if (!isObject(options)) throw inputError('projectResponse options must be an object');
  const maxBytes = options.maxBytes === undefined ? PROJECTION_DEFAULT_MAX_BYTES : options.maxBytes;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw inputError('maxBytes must be a positive integer');
  const step = skill.steps.find((candidate) => isObject(candidate) && candidate.stepId === stepId);
  if (step === undefined) throw inputError(`unknown step ${stepId}`);
  const extract = isObject(step.extract) && isObject(step.extract.outputs) ? step.extract.outputs : {};
  const outputs = {};
  const missing = [];
  const omitted = [];
  let used = 0;
  for (const name of Object.keys(extract).sort()) {
    const value = resolvePath(body, extract[name]);
    if (value === undefined) {
      missing.push(name);
      continue;
    }
    const size = Buffer.byteLength(JSON.stringify(value), 'utf8');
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
    missing: Object.freeze(missing),
    omitted: Object.freeze(omitted),
    truncated: omitted.length > 0,
    bytes: Buffer.byteLength(JSON.stringify(outputs), 'utf8'),
    maxBytes,
  });
}
