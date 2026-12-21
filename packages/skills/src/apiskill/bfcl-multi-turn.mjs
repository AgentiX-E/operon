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

import { inputError, isObject } from './internal.mjs';
import { PyFloat, PyRaw } from './py-runtime.mjs';
import { createBfclWorld } from './bfcl-exec.mjs';

export const BFCL_MULTI_TURN_SCHEMA = 'operon.apiskill.bfcl-multi-turn/v1';
export const BFCL_MULTI_TURN_CATEGORIES = Object.freeze([
  'multi_turn_base',
  'multi_turn_long_context',
  'multi_turn_miss_func',
  'multi_turn_miss_param',
]);

const success = () => Object.freeze({
  schema: BFCL_MULTI_TURN_SCHEMA, valid: true, errorType: null, errors: Object.freeze([]),
});

function failure(errorType, message, details) {
  const out = {
    schema: BFCL_MULTI_TURN_SCHEMA,
    valid: false,
    errorType,
    errors: Object.freeze([message]),
  };
  if (details !== undefined) out.details = details;
  return Object.freeze(out);
}

/** Python `==` over the state-value domain (bool/int/float numeric equality). */
export function pyValueEquals(left, right) {
  const leftNumber = left instanceof PyFloat ? left.value
    : typeof left === 'boolean' ? Number(left) : left;
  const rightNumber = right instanceof PyFloat ? right.value
    : typeof right === 'boolean' ? Number(right) : right;
  const leftIsNumber = typeof leftNumber === 'number';
  const rightIsNumber = typeof rightNumber === 'number';
  if (leftIsNumber || rightIsNumber) {
    return leftIsNumber && rightIsNumber && leftNumber === rightNumber;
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
  const leftMapping = left instanceof Map || isObject(left);
  const rightMapping = right instanceof Map || isObject(right);
  if (leftMapping || rightMapping) {
    if (!leftMapping || !rightMapping) return false;
    const leftEntries = left instanceof Map ? [...left] : Object.entries(left);
    const rightEntries = right instanceof Map ? [...right] : Object.entries(right);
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
export function isEmptyExecuteResponse(responseList) {
  if (!Array.isArray(responseList)) throw inputError('execute response must be an array');
  if (responseList.length === 0) return true;
  if (responseList.length === 1) {
    const first = responseList[0];
    if (typeof first === 'string' || Array.isArray(first)) return first.length === 0;
  }
  return false;
}

function validateCallList(list, label) {
  if (!Array.isArray(list)) throw inputError(`${label} must be an array of call strings`);
  for (const call of list) {
    if (typeof call !== 'string') throw inputError(`${label} must contain call strings`);
  }
}

function validateGroundTruth(groundTruth) {
  if (!Array.isArray(groundTruth)) throw inputError('groundTruth must be an array of turns');
  for (const turn of groundTruth) validateCallList(turn, 'each groundTruth turn');
}

function decodeModelResults(modelResults, decodeStep) {
  const decoded = [];
  for (const turn of modelResults) {
    if (!Array.isArray(turn)) throw inputError('each model result turn must be an array of steps');
    const steps = [];
    for (const step of turn) {
      if (typeof decodeStep === 'function') {
        let calls;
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
        validateCallList(step, 'each model result step');
        steps.push(step);
      }
    }
    decoded.push(steps);
  }
  return decoded;
}

function stateChecker(modelInstances, groundTruthInstances) {
  for (const className of Object.keys(groundTruthInstances)) {
    const modelState = modelInstances[className];
    const truthState = groundTruthInstances[className];
    const differences = {};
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

function isSubsequenceUnordered(expected, actual) {
  const remaining = [...actual];
  const missing = [];
  for (const item of expected) {
    const at = remaining.findIndex((candidate) => candidate === item);
    if (at === -1) missing.push(item);
    else remaining.splice(at, 1);
  }
  return { valid: missing.length === 0, missing };
}

function responseChecker(modelResponseList, groundTruthResponseList, turnIndex) {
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

/**
 * Score one decoded-or-raw multi-turn BFCL v4 entry.
 *
 * `input` fields: `category` (one of `BFCL_MULTI_TURN_CATEGORIES`),
 * `involvedClasses`, `initialConfig`, `groundTruth` (`turns -> callStrings`),
 * `modelResults` (`turns -> steps`), optional `decodeStep` callback mapping a
 * raw step to its decoded call-string list (upstream `decode_execute`; when
 * provided, thrown decodes and empty results are skipped like upstream).
 */
export function evaluateBfclMultiTurn(input) {
  if (!isObject(input)) throw inputError('evaluateBfclMultiTurn needs an input object');
  const { category, involvedClasses, groundTruth, modelResults } = input;
  if (!BFCL_MULTI_TURN_CATEGORIES.includes(category)) {
    throw inputError(`unknown BFCL multi-turn category ${String(category)}`);
  }
  if (!Array.isArray(involvedClasses) || involvedClasses.length === 0) {
    throw inputError('evaluateBfclMultiTurn needs a non-empty involvedClasses array');
  }
  validateGroundTruth(groundTruth);
  const initialConfig = input.initialConfig === undefined ? {} : input.initialConfig;
  if (!isObject(initialConfig)) throw inputError('initialConfig must be an object');
  const decodeStep = input.decodeStep;
  if (decodeStep !== undefined && typeof decodeStep !== 'function') {
    throw inputError('decodeStep must be a function');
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
  const worldSpec = { involvedClasses, initialConfig, longContext };
  const modelWorld = createBfclWorld(worldSpec);
  const groundTruthWorld = createBfclWorld(worldSpec);

  const executionResults = [];
  const allTurnModelExecutionResults = [];
  for (let turnIndex = 0; turnIndex < groundTruth.length; turnIndex += 1) {
    const groundTruthTurn = groundTruth[turnIndex];
    const modelSteps = decoded[turnIndex];
    const singleTurnModelExecutionResults = [];
    const uncombined = [];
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
      return failure(stateResult.errorType, stateResult.errors[0], {
        ...stateResult.details,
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
export function evaluateBfclMultiTurnIrrelevance(input) {
  if (!isObject(input)) throw inputError('evaluateBfclMultiTurnIrrelevance needs an input object');
  const { groundTruth, modelResults } = input;
  validateGroundTruth(groundTruth);
  if (!Array.isArray(modelResults)) {
    throw inputError('modelResults must be an array of decoded turns');
  }
  for (const turn of modelResults) {
    if (!Array.isArray(turn)) throw inputError('each model result turn must be an array of steps');
    for (const step of turn) validateCallList(step, 'each model result step');
  }
  const turns = Math.min(groundTruth.length, modelResults.length);
  for (let turnIndex = 0; turnIndex < turns; turnIndex += 1) {
    if (groundTruth[turnIndex].length !== 0) continue;
    const modelSteps = modelResults[turnIndex];
    if (isEmptyExecuteResponse(modelSteps)) continue;
    return failure(
      'multi_turn:irrelevance_error:decoder_success',
      `Model outputs valid function calls when it should not for turn ${turnIndex}.`,
      { modelResponse: modelSteps },
    );
  }
  return success();
}
