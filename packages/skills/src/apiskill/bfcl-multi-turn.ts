// BFCL v4 multi-turn evaluator (checker semantics of the pinned upstream
// `bfcl_eval/eval_checker/multi_turn_eval/multi_turn_checker.py` and
// `eval_runner._evaluate_single_multi_turn_entry` at commit 6ea5797).
//
// Decision procedure in upstream order:
//   1. a non-list model result is `multi_turn:inference_error`;
//   2. a turn-count mismatch is `multi_turn:force_terminated`;
//   3. per-step decoding skips empty or failed `decode_execute` results;
//   4. the checker replays the model turn steps and the ground-truth turn
//      against two independent worlds created from `initialConfig`
//      (`long_context` for the `multi_turn_long_context` category);
//   5. a non-empty ground-truth turn with an empty model turn is
//      `multi_turn:empty_turn_model_response`;
//   6. an empty ground-truth turn is skipped (upstream checks irrelevance in
//      `multi_turn_irrelevance_checker`, exported here separately);
//   7. otherwise the public instance state of both worlds must match
//      (`multi_turn:instance_state_mismatch`, Python equality over every
//      attribute whose name does not start with `_`) and every ground-truth
//      result of this turn must be contained, one-for-one, in the accumulated
//      model results so far (`multi_turn:execution_response_mismatch`).
//
// Python equality for state comparison distinguishes `1` and `"1"` as dict
// keys while treating `1`, `1.0` and `True` as equal values; `Map` values in
// the state views model Python dicts (unordered keys), and `PyFloat` keeps
// float values tagged.

import { inputError, isObject } from './internal.js';
import { PyFloat, PyRaw } from './py-runtime.js';
import { createBfclWorld } from './bfcl-exec.js';
import type { BfclMultiTurnCategory, BfclMultiTurnEvaluation } from '../types.js';

export const BFCL_MULTI_TURN_SCHEMA = 'operon.apiskill.bfcl-multi-turn/v1';
export const BFCL_MULTI_TURN_CATEGORIES: readonly BfclMultiTurnCategory[] = Object.freeze([
  'multi_turn_base',
  'multi_turn_long_context',
  'multi_turn_miss_func',
  'multi_turn_miss_param',
]);

interface MultiTurnSuccess {
  schema: typeof BFCL_MULTI_TURN_SCHEMA;
  valid: true;
  errorType: null;
  errors: readonly string[];
}

interface MultiTurnFailure {
  schema: typeof BFCL_MULTI_TURN_SCHEMA;
  valid: false;
  errorType: string;
  errors: readonly string[];
  details?: Record<string, unknown>;
}

type DecodeStep = (step: unknown) => unknown;

const success = (): MultiTurnSuccess => Object.freeze({
  schema: BFCL_MULTI_TURN_SCHEMA, valid: true, errorType: null, errors: Object.freeze([]),
});

function failure(errorType: string, message: string, details?: Record<string, unknown>): MultiTurnFailure {
  const out: {
    schema: typeof BFCL_MULTI_TURN_SCHEMA;
    valid: false;
    errorType: string;
    errors: readonly string[];
    details?: Record<string, unknown>;
  } = {
    schema: BFCL_MULTI_TURN_SCHEMA,
    valid: false,
    errorType,
    errors: Object.freeze([message]),
  };
  if (details !== undefined) out.details = details;
  return Object.freeze(out);
}

function entriesOfMapping(value: unknown): Array<[unknown, unknown]> | null {
  if (value instanceof Map) return [...value.entries()];
  if (isObject(value)) return Object.entries(value);
  return null;
}

/** Python `==` over the state-value domain (bool/int/float numeric equality). */
export function pyValueEquals(left: unknown, right: unknown): boolean {
  const leftNumber = left instanceof PyFloat ? left.value
    : typeof left === 'boolean' ? Number(left) : left;
  const rightNumber = right instanceof PyFloat ? right.value
    : typeof right === 'boolean' ? Number(right) : right;
  if (typeof leftNumber === 'number' || typeof rightNumber === 'number') {
    return typeof leftNumber === 'number' && typeof rightNumber === 'number'
      && leftNumber === rightNumber;
  }
  if (left === null || left === undefined || right === null || right === undefined) {
    return (left === null || left === undefined) && (right === null || right === undefined);
  }
  if (typeof left === 'string' || typeof right === 'string') return left === right;
  if (left instanceof PyRaw || right instanceof PyRaw) {
    return left instanceof PyRaw && right instanceof PyRaw && left.text === right.text;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let at = 0; at < left.length; at += 1) {
      if (!pyValueEquals(left[at], right[at])) return false;
    }
    return true;
  }
  if (left instanceof Set || right instanceof Set) {
    if (!(left instanceof Set) || !(right instanceof Set) || left.size !== right.size) return false;
    for (const item of left) {
      let found = false;
      for (const other of right) {
        if (pyValueEquals(item, other)) { found = true; break; }
      }
      if (!found) return false;
    }
    return true;
  }
  if (left instanceof Map || right instanceof Map || isObject(left) || isObject(right)) {
    const leftEntries = entriesOfMapping(left);
    const rightEntries = entriesOfMapping(right);
    if (leftEntries === null || rightEntries === null) return false;
    if (leftEntries.length !== rightEntries.length) return false;
    for (const [key, value] of leftEntries) {
      const match = rightEntries.find(([otherKey]) => pyValueEquals(key, otherKey));
      if (match === undefined || !pyValueEquals(value, match[1])) return false;
    }
    return true;
  }
  return left === right;
}

/** Upstream `is_empty_execute_response`. */
export function isEmptyExecuteResponse(responseList: unknown): boolean {
  if (!Array.isArray(responseList)) throw inputError('execute response must be an array');
  if (responseList.length === 0) return true;
  if (responseList.length === 1) {
    const first: unknown = responseList[0];
    if (typeof first === 'string' || Array.isArray(first)) return first.length === 0;
  }
  return false;
}

function validateCallList(list: unknown, label: string): asserts list is string[] {
  if (!Array.isArray(list)) throw inputError(`${label} must be an array of call strings`);
  const entries: unknown[] = list;
  for (const call of entries) {
    if (typeof call !== 'string') throw inputError(`${label} must contain call strings`);
  }
}

function validateGroundTruth(groundTruth: unknown): asserts groundTruth is string[][] {
  if (!Array.isArray(groundTruth)) throw inputError('groundTruth must be an array of turns');
  const turns: unknown[] = groundTruth;
  for (const turn of turns) validateCallList(turn, 'each groundTruth turn');
}

function isDecodeStep(value: unknown): value is DecodeStep {
  return typeof value === 'function';
}

function decodeModelResults(
  modelResults: readonly unknown[],
  decodeStep: DecodeStep | undefined,
): string[][][] {
  const decoded: string[][][] = [];
  for (const turn of modelResults) {
    if (!Array.isArray(turn)) throw inputError('each model result turn must be an array of steps');
    const rawSteps: unknown[] = turn;
    const steps: string[][] = [];
    for (const step of rawSteps) {
      if (decodeStep !== undefined) {
        let calls: unknown;
        try {
          calls = decodeStep(step);
        } catch {
          continue;
        }
        if (!Array.isArray(calls)) {
          throw inputError('decodeStep must return an array of call strings');
        }
        validateCallList(calls, 'decoded step');
        if (isEmptyExecuteResponse(calls)) continue;
        steps.push(calls);
      } else {
        let value: unknown = step;
        validateCallList(value, 'each model result step');
        steps.push(value);
      }
    }
    decoded.push(steps);
  }
  return decoded;
}

function stateChecker(
  modelInstances: Record<string, Record<string, unknown>>,
  groundTruthInstances: Record<string, Record<string, unknown>>,
): MultiTurnFailure | null {
  for (const className of Object.keys(groundTruthInstances)) {
    const modelState = modelInstances[className]!;
    const truthState = groundTruthInstances[className]!;
    const differences: Record<string, { model: unknown; groundTruth: unknown }> = {};
    let different = false;
    for (const [attribute, truthValue] of Object.entries(truthState)) {
      const modelValue = modelState[attribute];
      if (!pyValueEquals(modelValue, truthValue)) {
        different = true;
        differences[attribute] = { model: modelValue, groundTruth: truthValue };
      }
    }
    if (different) {
      return failure(
        'multi_turn:instance_state_mismatch',
        `Model instance for ${className} does not match the state with ground truth instance.`,
        {
          differences,
          modelInstanceState: modelState,
          groundTruthInstanceState: truthState,
        },
      );
    }
  }
  return null;
}

function isSubsequenceUnordered(
  expected: readonly string[],
  actual: readonly string[],
): { valid: boolean; missing: string[] } {
  const remaining = [...actual];
  const missing: string[] = [];
  for (const item of expected) {
    const at = remaining.findIndex((candidate) => candidate === item);
    if (at === -1) missing.push(item);
    else remaining.splice(at, 1);
  }
  return { valid: missing.length === 0, missing };
}

function responseChecker(
  modelResponseList: readonly string[],
  groundTruthResponseList: readonly string[],
  turnIndex: number,
): MultiTurnFailure | null {
  const { valid, missing } = isSubsequenceUnordered(groundTruthResponseList, modelResponseList);
  if (valid) return null;
  return failure(
    'multi_turn:execution_response_mismatch',
    `Model response execution results so far does not contain all the ground truth response execution results for turn ${turnIndex}.`,
    {
      missingItems: missing,
      modelResponse: [...modelResponseList],
      groundTruthResponse: [...groundTruthResponseList],
    },
  );
}

function isMultiTurnCategory(value: string): value is BfclMultiTurnCategory {
  return BFCL_MULTI_TURN_CATEGORIES.some((category) => category === value);
}

/**
 * Score one decoded-or-raw multi-turn BFCL v4 entry.
 *
 * `input` fields: `category` (one of `BFCL_MULTI_TURN_CATEGORIES`),
 * `involvedClasses`, `initialConfig`, `groundTruth` (`turns -> callStrings`),
 * `modelResults` (`turns -> steps`), optional `decodeStep` callback mapping a
 * raw step to its decoded call-string list (upstream `decode_execute`; when
 * provided, thrown decodes and empty results are skipped like upstream).
 */
export function evaluateBfclMultiTurn(input: unknown): BfclMultiTurnEvaluation {
  if (!isObject(input)) throw inputError('evaluateBfclMultiTurn needs an input object');
  const { category, involvedClasses, groundTruth, modelResults } = input;
  if (typeof category !== 'string') {
    throw inputError(`unknown BFCL multi-turn category ${String(category)}`);
  }
  if (!isMultiTurnCategory(category)) {
    throw inputError(`unknown BFCL multi-turn category ${String(category)}`);
  }
  if (!Array.isArray(involvedClasses) || involvedClasses.length === 0) {
    throw inputError('evaluateBfclMultiTurn needs a non-empty involvedClasses array');
  }
  validateGroundTruth(groundTruth);
  const rawInitialConfig = input.initialConfig === undefined ? {} : input.initialConfig;
  if (!isObject(rawInitialConfig)) throw inputError('initialConfig must be an object');
  const rawDecodeStep = input.decodeStep;
  let decodeStep: DecodeStep | undefined;
  if (rawDecodeStep !== undefined) {
    if (!isDecodeStep(rawDecodeStep)) throw inputError('decodeStep must be a function');
    decodeStep = rawDecodeStep;
  }
  if (!Array.isArray(modelResults)) {
    return failure(
      'multi_turn:inference_error',
      'Error during inference phase. Model did not output a list of model responses.',
    );
  }
  if (modelResults.length !== groundTruth.length) {
    return failure(
      'multi_turn:force_terminated',
      'Model was force-terminated during inference phase. '
        + `The length of the model result turns (${modelResults.length}) `
        + `does not match the length of the ground truth turns (${groundTruth.length}).`,
    );
  }
  const decoded = decodeModelResults(modelResults, decodeStep);
  const longContext = category.includes('long_context');
  const worldSpec = { involvedClasses, initialConfig: rawInitialConfig, longContext };
  const modelWorld = createBfclWorld(worldSpec);
  const groundTruthWorld = createBfclWorld(worldSpec);

  const executionResults: Array<{ model: string[][]; ground_truth: string[] }> = [];
  const allTurnModelExecutionResults: string[] = [];
  for (let turnIndex = 0; turnIndex < groundTruth.length; turnIndex += 1) {
    const groundTruthTurn = groundTruth[turnIndex]!;
    const modelSteps = decoded[turnIndex]!;
    const singleTurnModelExecutionResults: string[] = [];
    const uncombined: string[][] = [];
    for (const step of modelSteps) {
      const results = modelWorld.execute(step);
      uncombined.push(results);
      singleTurnModelExecutionResults.push(...results);
    }
    const groundTruthResults = groundTruthWorld.execute(groundTruthTurn);
    allTurnModelExecutionResults.push(...singleTurnModelExecutionResults);
    executionResults.push({ model: uncombined, ground_truth: groundTruthResults });

    if (groundTruthTurn.length > 0) {
      if (modelSteps.length === 0 || isEmptyExecuteResponse(modelSteps)) {
        return failure(
          'multi_turn:empty_turn_model_response',
          `Model response list is empty for turn ${turnIndex}`,
          { executionResult: executionResults },
        );
      }
    }
    if (groundTruthTurn.length === 0) continue;

    const stateResult = stateChecker(modelWorld.state(), groundTruthWorld.state());
    if (stateResult !== null) {
      const details = stateResult.details as Record<string, unknown>;
      return failure(stateResult.errorType, stateResult.errors[0]!, {
        ...details,
        executionResult: executionResults,
      });
    }
    const responseResult = responseChecker(
      allTurnModelExecutionResults,
      groundTruthResults,
      turnIndex,
    );
    if (responseResult !== null) return responseResult;
  }
  return success();
}

/**
 * Upstream `multi_turn_irrelevance_checker`: a turn whose ground truth is
 * empty must have received no decodable call (the upstream `eval_runner`
 * entry point imports this checker but does not invoke it; exported here for
 * direct parity tests and for callers that opt into irrelevance checking).
 */
export function evaluateBfclMultiTurnIrrelevance(input: unknown): BfclMultiTurnEvaluation {
  if (!isObject(input)) throw inputError('evaluateBfclMultiTurnIrrelevance needs an input object');
  const { groundTruth, modelResults } = input;
  validateGroundTruth(groundTruth);
  if (!Array.isArray(modelResults)) {
    throw inputError('modelResults must be an array of decoded turns');
  }
  const rawTurns: unknown[] = modelResults;
  for (const turn of rawTurns) {
    if (!Array.isArray(turn)) throw inputError('each model result turn must be an array of steps');
    const steps: unknown[] = turn;
    for (const step of steps) validateCallList(step, 'each model result step');
  }
  const turns = Math.min(groundTruth.length, rawTurns.length);
  for (let turnIndex = 0; turnIndex < turns; turnIndex += 1) {
    if (groundTruth[turnIndex]!.length !== 0) continue;
    const modelSteps = rawTurns[turnIndex];
    if (isEmptyExecuteResponse(modelSteps)) continue;
    return failure(
      'multi_turn:irrelevance_error:decoder_success',
      `Model outputs valid function calls when it should not for turn ${turnIndex}.`,
      { modelResponse: modelSteps },
    );
  }
  return success();
}
