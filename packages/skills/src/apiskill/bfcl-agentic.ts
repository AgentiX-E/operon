// BFCL v4 agentic answer checker (memory and web-search categories).
//
// Parity port of upstream `eval_checker/agentic_eval/agentic_checker.py` at
// commit 6ea5797: the model response is standardized (ASCII punctuation from
// `[,./-_*^()]` removed, lowercased, single quotes folded to double quotes)
// and the call succeeds when any standardized expected answer occurs in it
// between word boundaries. Python's `\b` treats Unicode alphanumerics and `_`
// as word characters, so the boundary scan works on code points with the same
// definition instead of the ASCII-only JavaScript `\b`.

import { inputError, isObject } from './internal.js';
import { pyStr } from './py-runtime.js';
import type { BfclAgenticEvaluation } from '../types.js';

export const BFCL_AGENTIC_SCHEMA = 'operon.apiskill.bfcl-agentic/v1';
export const BFCL_AGENTIC_ANSWER_NOT_FOUND = 'agentic:answer_not_found';

const WORD_CHARACTER = /[\p{L}\p{N}_]/u;
const STANDARDIZE_STRIP = /[,./\-_*^()]/g;

function isWordCharacter(character: string): boolean {
  return WORD_CHARACTER.test(character);
}

/** Upstream `standardize_string` from `agentic_checker.py`. */
export function standardizeAgenticText(input: string): string {
  return input.replace(STANDARDIZE_STRIP, '').toLowerCase().replaceAll("'", '"');
}

/**
 * Upstream `re.search(rf"\b{re.escape(needle)}\b", text)` over code points.
 * The needle is already standardized, so every match is a literal one.
 */
function wordBoundedIncludes(text: string, needle: string): boolean {
  const haystack = [...text];
  const pattern = [...needle];
  const boundaryAt = (position: number): boolean => {
    const before = position === 0 ? false : isWordCharacter(haystack[position - 1]!);
    const after = position === haystack.length ? false : isWordCharacter(haystack[position]!);
    return before !== after;
  };
  if (pattern.length === 0) {
    for (let position = 0; position <= haystack.length; position += 1) {
      if (boundaryAt(position)) return true;
    }
    return false;
  }
  for (let start = 0; start + pattern.length <= haystack.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < pattern.length; offset += 1) {
      if (haystack[start + offset] !== pattern[offset]) {
        matches = false;
        break;
      }
    }
    if (matches && boundaryAt(start) && boundaryAt(start + pattern.length)) return true;
  }
  return false;
}

/**
 * Upstream `agentic_checker({ model_response, possible_answer_list })`.
 *
 * `input` carries `modelResponse` (a string; a list contributes its first
 * element, and any non-string value is converted with Python `str()`) and
 * `possibleAnswers` (an array of strings). The returned record names the
 * first failure condition exactly like the upstream error dictionary.
 */
export function evaluateBfclAgentic(input: unknown): BfclAgenticEvaluation {
  if (!isObject(input)) throw inputError('evaluateBfclAgentic needs an input object');
  const rawAnswers = input.possibleAnswers;
  if (!Array.isArray(rawAnswers)) {
    throw inputError('possibleAnswers must be an array of strings');
  }
  const possibleAnswers: string[] = [];
  for (const answer of rawAnswers) {
    if (typeof answer !== 'string') {
      throw inputError('possibleAnswers must be an array of strings');
    }
    possibleAnswers.push(answer);
  }
  let rawResponse = input.modelResponse;
  if (Array.isArray(rawResponse)) {
    if (rawResponse.length === 0) throw inputError('modelResponse list must not be empty');
    rawResponse = rawResponse[0];
  }
  const modelResponse = typeof rawResponse === 'string' ? rawResponse : pyStr(rawResponse);
  const standardizedModelResponse = standardizeAgenticText(modelResponse);
  const standardizedPossibleAnswers = possibleAnswers.map(standardizeAgenticText);
  if (standardizedPossibleAnswers
    .some((answer) => wordBoundedIncludes(standardizedModelResponse, answer))) {
    return Object.freeze({
      schema: BFCL_AGENTIC_SCHEMA, valid: true, errorType: null, errors: Object.freeze([]),
    });
  }
  return Object.freeze({
    schema: BFCL_AGENTIC_SCHEMA,
    valid: false,
    errorType: BFCL_AGENTIC_ANSWER_NOT_FOUND,
    errors: Object.freeze(['None of the expected answers were found in the model response.']),
    details: Object.freeze({
      modelResponse,
      possibleAnswers: Object.freeze([...possibleAnswers]),
      standardizedModelResponse,
      standardizedPossibleAnswers: Object.freeze(standardizedPossibleAnswers),
    }),
  });
}
