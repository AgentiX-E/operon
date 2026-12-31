// Episode scoring for the API-Bank slice.
//
// Mirrors the upstream `check_api_call_correctness` rules per API family:
// strict response equality for token/balance-style calls, a content token
// Jaccard rule (> 0.5) for agenda and reminder calls, whitespace-insensitive
// formula equality for Calculator, the success-time rule for deletes and the
// non-null output rule for GetToday. A dialogue is solved when every gold
// call is matched, in order, by a model call.

import type {
  ApiBankApiResponse, ApiBankCallCheck, ApiBankCallRecord, ApiBankDialogue,
  ApiBankEpisodeScore, ApiBankGoldCall,
} from './types.js';

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => deepEqual(value, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]));
  }
  return false;
}

function contentSatisfied(predicted: unknown, gold: unknown, lowerCase: boolean): boolean {
  if (typeof predicted !== 'string' || typeof gold !== 'string') return false;
  const left = (lowerCase ? predicted.toLowerCase() : predicted).split(' ');
  const right = (lowerCase ? gold.toLowerCase() : gold).split(' ');
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  const union = new Set([...leftSet, ...rightSet]);
  let intersection = 0;
  for (const token of leftSet) {
    if (rightSet.has(token)) intersection += 1;
  }
  return intersection / union.size > 0.5;
}

function strictResponse(response: ApiBankApiResponse, gold: ApiBankGoldCall): boolean {
  return deepEqual(response.input, gold.result.input)
    && deepEqual(response.output, gold.result.output)
    && response.exception === gold.result.exception;
}

function fieldOf(input: unknown, key: string): unknown {
  return isRecord(input) ? input[key] : undefined;
}

/**
 * True when one recorded model call satisfies the upstream correctness rule
 * for the given gold call (name equality included).
 */
export function apiBankCallMatches(call: ApiBankCallRecord, gold: ApiBankGoldCall): boolean {
  if (call.apiName !== gold.apiName) return false;
  const response = call.response;
  const target = gold.result;
  switch (gold.apiName) {
    case 'GetUserToken':
    case 'AddAlarm':
    case 'QueryAlarm':
    case 'DeleteAlarm':
      return strictResponse(response, gold);
    case 'GetToday':
      return response.input === null && response.output !== null && response.output !== undefined && response.exception === null;
    case 'Calculator': {
      const left = fieldOf(response.input, 'formula');
      const right = fieldOf(target.input, 'formula');
      if (typeof left !== 'string' || typeof right !== 'string') return false;
      return left.replace(/ /g, '') === right.replace(/ /g, '')
        && deepEqual(response.output, target.output)
        && response.exception === target.exception;
    }
    case 'AddAgenda':
    case 'QueryAgenda':
      return contentSatisfied(fieldOf(response.input, 'content'), fieldOf(target.input, 'content'), false)
        && fieldOf(response.input, 'time') === fieldOf(target.input, 'time')
        && fieldOf(response.input, 'location') === fieldOf(target.input, 'location')
        && deepEqual(response.output, target.output)
        && response.exception === target.exception;
    case 'AddReminder':
    case 'QueryReminder':
      return contentSatisfied(fieldOf(response.input, 'content'), fieldOf(target.input, 'content'), true)
        && fieldOf(response.input, 'time') === fieldOf(target.input, 'time')
        && deepEqual(response.output, target.output)
        && response.exception === target.exception;
    case 'DeleteAgenda':
    case 'DeleteReminder': {
      if (target.output === 'success' && response.output === 'success') {
        return fieldOf(response.input, 'time') === fieldOf(target.input, 'time');
      }
      return deepEqual(response.output, target.output) && response.exception === target.exception;
    }
    default:
      return strictResponse(response, gold);
  }
}

export interface ApiBankScoreInput {
  readonly dialogue: ApiBankDialogue;
  readonly calls: readonly ApiBankCallRecord[];
}

/** Score one dialogue's recorded tool calls against its gold call list. */
export function scoreApiBankDialogue(input: ApiBankScoreInput): ApiBankEpisodeScore {
  const { dialogue, calls } = input;
  const checks: ApiBankCallCheck[] = [];
  let cursor = 0;
  let matchedCalls = 0;
  for (let index = 0; index < dialogue.goldCalls.length; index += 1) {
    const gold = dialogue.goldCalls[index]!;
    let matched = false;
    while (cursor < calls.length) {
      const candidate = calls[cursor]!;
      cursor += 1;
      if (apiBankCallMatches(candidate, gold)) {
        matched = true;
        matchedCalls += 1;
        break;
      }
    }
    checks.push(Object.freeze({ index, apiName: gold.apiName, matched }));
  }
  const expectedCalls = dialogue.goldCalls.length;
  return Object.freeze({
    expectedCalls,
    matchedCalls,
    extraCalls: calls.length - matchedCalls,
    matched: expectedCalls > 0 && matchedCalls === expectedCalls,
    callChecks: Object.freeze(checks),
  });
}
