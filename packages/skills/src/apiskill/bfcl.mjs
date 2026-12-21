// BFCL v4 AST-style evaluator for native tool calls.
//
// This is a faithful port of the decision rules in the upstream
// `bfcl_eval/eval_checker/ast_eval/ast_checker.py` for the single-turn
// categories (non-live simple, multiple, parallel, parallel_multiple and the
// live single-turn mirrors) and of `eval_runner.py`'s relevance/irrelevance
// classification, under the Python language mapping:
//
//   * counts: simple and multiple expect exactly one call, parallel expects as
//     many calls as acceptable answers ;
//   * relevance/irrelevance: upstream classifies the decoded response, not the
//     ground truth. A response whose calls are well formed and non-empty is a
//     function call (`live_relevance` passes, irrelevance fails); an empty list
//     or undecodable call syntax is no function call (`live_relevance` fails
//     with `relevance_error:decoder_failed`, irrelevance passes) ;
//   * names: expected function names have `.` rewritten to `_` for native
//     function-calling endpoints (`convert_func_name`), and the predicted name
//     must equal the rewritten name ;
//   * types: `integer`/`float`/`boolean`/`string`/`array`/`tuple`/`dict`/`any`
//     use the upstream Python mapping, nested `array`/`tuple` item types are
//     checked one level deep, and the possible-answer type doubles as the
//     variable marker ;
//   * values: strings are compared after the upstream `standardize_string`
//     (drop ` ,./-_*^`, lowercase, single to double quotes); dictionaries and
//     lists of dictionaries compare key sets and values; a parameter whose
//     acceptable values include `""` may be omitted ;
//   * parallel answers are matched greedily without order, each predicted call
//     consumed once.
//
// A malformed call coming from a tool-calling client (`valid: false`) makes the
// response invalid instead of throwing: a bad model answer is a score of zero,
// not a harness crash.

import { inputError, isObject } from './internal.mjs';

export const BFCL_EVALUATOR_SCHEMA = 'operon.apiskill.bfcl/v1';
export const BFCL_CATEGORIES = Object.freeze([
  'simple_python', 'multiple', 'parallel', 'parallel_multiple', 'irrelevance',
  'live_simple', 'live_multiple', 'live_parallel', 'live_parallel_multiple',
  'live_relevance', 'live_irrelevance',
]);

const PY_TYPE = Object.freeze({
  string: 'str', integer: 'int', float: 'float', boolean: 'bool', bool: 'bool',
  array: 'list', list: 'list', dict: 'dict', object: 'dict', tuple: 'list', any: 'str',
});

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const fail = (errorType, ...errors) => Object.freeze({
  schema: BFCL_EVALUATOR_SCHEMA, valid: false, errorType, errors: Object.freeze(errors),
});
const pass = () => Object.freeze({
  schema: BFCL_EVALUATOR_SCHEMA, valid: true, errorType: null, errors: Object.freeze([]),
});

function pyTypeOf(value) {
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  if (typeof value === 'string') return 'str';
  if (Array.isArray(value)) return 'list';
  if (isObject(value)) return 'dict';
  return 'none';
}

/** Python `==` for the JSON value domain (bool/int equality included). */
function pyEquals(a, b) {
  const aBool = typeof a === 'boolean';
  const bBool = typeof b === 'boolean';
  if (aBool || bBool) {
    if (aBool && bBool) return a === b;
    const flag = aBool ? a : b;
    const other = aBool ? b : a;
    return typeof other === 'number' && (flag ? 1 : 0) === other;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let at = 0; at < a.length; at += 1) if (!pyEquals(a[at], b[at])) return false;
    return true;
  }
  if (isObject(a) || isObject(b)) {
    if (!isObject(a) || !isObject(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) if (!hasOwn(b, key) || !pyEquals(a[key], b[key])) return false;
    return true;
  }
  return a === b;
}

const pyIn = (list, value) => Array.isArray(list) && list.some((item) => pyEquals(item, value));

/** Upstream `standardize_string`: drop ` ,./-_*^`, lowercase, `'` to `"`. */
function standardizeBfclString(input) {
  return String(input).replace(/[ ,./\-_*^]/g, '').toLowerCase().replace(/'/g, '"');
}

function possibleAnswerType(possibleAnswers) {
  if (!Array.isArray(possibleAnswers)) return null;
  for (const answer of possibleAnswers) {
    if (answer !== '') return pyTypeOf(answer);
  }
  return null;
}

function typeChecker(param, value, possibleAnswers, expectedType, nestedType, allowIntAsFloat = false) {
  const expectedClass = PY_TYPE[expectedType];
  const result = {
    valid: true, isVariable: false, errorType: 'type_error:simple', errors: [],
  };
  let answerType = possibleAnswerType(possibleAnswers);
  let isVariable = answerType !== null && answerType !== expectedClass;
  const actual = pyTypeOf(value);
  const matchesExpected = actual === expectedClass
    || (allowIntAsFloat && expectedType === 'float' && actual === 'int');
  if (matchesExpected) {
    if (nestedType === null || nestedType === undefined) {
      return { ...result, isVariable };
    }
    for (const candidate of Array.isArray(possibleAnswers) ? possibleAnswers : []) {
      let flag = true;
      if (Array.isArray(candidate)) {
        for (const item of value) {
          const nested = typeChecker(param, item, candidate, nestedType, null, false);
          if (!nested.valid) { flag = false; break; }
        }
      }
      if (flag) return { valid: true, isVariable, errorType: null, errors: [] };
    }
    result.valid = false;
    result.errorType = 'type_error:nested';
    result.errors = [`Nested type checking failed for parameter '${param}'.`];
  }
  // Like upstream, a nested failure falls through: an answer-typed variable is
  // echoed with the nested error, otherwise the error becomes a simple type
  // mismatch.
  answerType = possibleAnswerType(possibleAnswers);
  if (answerType !== null && actual === answerType) {
    result.isVariable = true;
    return result;
  }
  result.valid = false;
  result.errorType = 'type_error:simple';
  result.errors.push(`Incorrect type for parameter '${param}'. Expected ${expectedType}.`);
  return result;
}

function stringChecker(param, value, possibleAnswers) {
  const standardized = standardizeBfclString(value);
  const accepted = (Array.isArray(possibleAnswers) ? possibleAnswers : [])
    .filter((item) => typeof item === 'string').map(standardizeBfclString);
  if (!accepted.includes(standardized)) {
    return fail('value_error:string', `Invalid value for parameter '${param}'.`);
  }
  return pass();
}

function listChecker(param, value, possibleAnswers) {
  const standardized = value.map((item) => (typeof item === 'string' ? standardizeBfclString(item) : item));
  const accepted = (Array.isArray(possibleAnswers) ? possibleAnswers : []).map((answer) => (
    Array.isArray(answer)
      ? answer.map((item) => (typeof item === 'string' ? standardizeBfclString(item) : item))
      : answer
  ));
  if (!pyIn(accepted, standardized)) {
    return fail('value_error:list/tuple', `Invalid value for parameter '${param}'.`);
  }
  return pass();
}

function dictChecker(param, modelOutput, possibleAnswers) {
  let last = fail('dict_checker:unclear', `Dictionary value for '${param}' does not match any answer.`);
  for (const candidate of Array.isArray(possibleAnswers) ? possibleAnswers : []) {
    if (candidate === '') continue;
    if (!isObject(candidate)) {
      last = fail('value_error:dict_value', `Dictionary answer for '${param}' is not an object.`);
      continue;
    }
    let ok = true;
    for (const [key, raw] of Object.entries(modelOutput)) {
      if (!hasOwn(candidate, key)) {
        last = fail('value_error:dict_key', `Unexpected dict key parameter: '${key}'.`);
        ok = false;
        break;
      }
      const value = typeof raw === 'string' ? standardizeBfclString(raw) : raw;
      const allowed = (Array.isArray(candidate[key]) ? candidate[key] : [])
        .map((item) => (typeof item === 'string' ? standardizeBfclString(item) : item));
      if (!pyIn(allowed, value)) {
        last = fail('value_error:dict_value', `Invalid value for parameter '${key}'.`);
        ok = false;
        break;
      }
    }
    if (ok) {
      for (const [key, allowed] of Object.entries(candidate)) {
        if (!hasOwn(modelOutput, key) && !(Array.isArray(allowed) && allowed.includes(''))) {
          last = fail('value_error:dict_key', `Missing dict key parameter: '${key}'.`);
          ok = false;
          break;
        }
      }
    }
    if (ok) return pass();
  }
  return last;
}

function listDictChecker(param, modelOutput, possibleAnswers) {
  let last = fail('list_dict_checker:unclear', `List of dictionaries for '${param}' does not match any answer.`);
  // `typeChecker` only lets a list-of-dicts value reach here after matching an
  // array of possible answers, so `possibleAnswers` is always an array.
  for (const candidate of possibleAnswers) {
    if (!Array.isArray(candidate)) continue;
    if (modelOutput.length !== candidate.length) {
      last = fail('value_error:list_dict_count', `Wrong number of dictionaries in the list for '${param}'.`);
      continue;
    }
    let ok = true;
    for (let at = 0; at < modelOutput.length; at += 1) {
      const result = dictChecker(param, modelOutput[at], [candidate[at]]);
      if (!result.valid) { last = result; ok = false; break; }
    }
    if (ok) return pass();
  }
  return last;
}

function simpleFunctionChecker(funcDescription, call, possibleAnswer, options) {
  // Every caller has already verified that `possibleAnswer` is an object.
  const paramSpec = Object.values(possibleAnswer)[0];
  if (!isObject(paramSpec)) {
    return fail('simple_function_checker:unclear', 'Possible answer has no parameter map.');
  }
  const rawName = typeof funcDescription.name === 'string' ? funcDescription.name : '';
  const expectedName = options.convertDots ? rawName.replace(/\./g, '_') : rawName;
  if (call.name !== expectedName) {
    return fail('simple_function_checker:wrong_func_name',
      `Function name '${expectedName}' not found in model output.`);
  }
  const modelParams = call.arguments;
  const parameters = isObject(funcDescription.parameters) ? funcDescription.parameters : {};
  const paramDetails = isObject(parameters.properties) ? parameters.properties : {};
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  for (const param of required) {
    if (!hasOwn(modelParams, param)) {
      return fail('simple_function_checker:missing_required', `Missing required parameter: '${param}'.`);
    }
  }
  for (const [param, rawValue] of Object.entries(modelParams)) {
    if (!hasOwn(paramDetails, param) || !hasOwn(paramSpec, param)) {
      return fail('simple_function_checker:unexpected_param', `Unexpected parameter: '${param}'.`);
    }
    const detail = paramDetails[param];
    const expectedType = isObject(detail) && typeof detail.type === 'string' ? detail.type : null;
    if (expectedType === null || !hasOwn(PY_TYPE, expectedType)) {
      return fail('type_error:simple', `Unsupported parameter type for '${param}'.`);
    }
    let nestedType = null;
    if (expectedType === 'array' || expectedType === 'tuple') {
      const items = isObject(detail.items) ? detail.items : null;
      if (items === null || typeof items.type !== 'string' || !hasOwn(PY_TYPE, items.type)) {
        return fail('type_error:nested', `Missing nested item type for '${param}'.`);
      }
      nestedType = items.type;
    }
    // Python auto-converts a top-level int to float for an expected float;
    // nested item checks do not apply that conversion.
    const typeResult = typeChecker(param, rawValue, paramSpec[param], expectedType, nestedType, expectedType === 'float');
    if (!typeResult.valid) return fail(typeResult.errorType, ...typeResult.errors);
    if (!typeResult.isVariable) {
      const expectedClass = PY_TYPE[expectedType];
      if (expectedClass === 'dict') {
        const result = dictChecker(param, rawValue, paramSpec[param]);
        if (!result.valid) return result;
        continue;
      }
      if (expectedClass === 'list' && nestedType !== null && PY_TYPE[nestedType] === 'dict') {
        const result = listDictChecker(param, rawValue, paramSpec[param]);
        if (!result.valid) return result;
        continue;
      }
      if (expectedClass === 'str') {
        const result = stringChecker(param, rawValue, paramSpec[param]);
        if (!result.valid) return result;
        continue;
      }
      if (expectedClass === 'list') {
        const result = listChecker(param, rawValue, paramSpec[param]);
        if (!result.valid) return result;
        continue;
      }
    }
    if (!pyIn(paramSpec[param], rawValue)) {
      return fail('value_error:others', `Invalid value for parameter '${param}'.`);
    }
  }
  for (const param of Object.keys(paramSpec)) {
    const allowed = paramSpec[param];
    if (!hasOwn(modelParams, param) && !(Array.isArray(allowed) && allowed.includes(''))) {
      return fail('simple_function_checker:missing_optional',
        `Optional parameter '${param}' not provided and not marked as optional.`);
    }
  }
  return pass();
}

function findDescription(functions, name) {
  for (const description of functions) {
    if (isObject(description) && description.name === name) return description;
  }
  return null;
}

function parallelNoOrder(functions, calls, answers, options) {
  if (calls.length !== answers.length) {
    return fail('parallel_function_checker_no_order:wrong_count', 'Wrong number of functions.');
  }
  const matched = new Set();
  for (const expected of answers) {
    if (!isObject(expected)) return fail('parallel_function_checker_no_order:unclear', 'Answer is not an object.');
    const expectedName = Object.keys(expected)[0];
    const description = findDescription(functions, expectedName);
    if (description === null) {
      return fail('parallel_function_checker_no_order:cannot_find_match',
        `No function description for '${expectedName}'.`);
    }
    let matchedIndex = -1;
    const errors = [];
    for (let at = 0; at < calls.length; at += 1) {
      if (matched.has(at)) continue;
      const result = simpleFunctionChecker(description, calls[at], expected, options);
      if (result.valid) { matchedIndex = at; break; }
      errors.push(...result.errors);
    }
    if (matchedIndex === -1) {
      return fail('parallel_function_checker_no_order:cannot_find_match', ...errors);
    }
    matched.add(matchedIndex);
  }
  return pass();
}

/**
 * Evaluate predicted tool calls for one BFCL v4 non-live item.
 *
 * `calls` are normalized client calls (`{ name, arguments, valid?, error? }`);
 * `answers` is the item ground truth (an array of acceptable call objects
 * `{ expectedName: { param: [allowed, ...] } }`) and is unused for
 * `irrelevance`. `options.convertDots` (default true) rewrites `.` to `_` in
 * the expected names, matching upstream `convert_func_name` for OpenAI-style
 * native endpoints.
 */
export function evaluateBfclResponse(input) {
  if (!isObject(input)) throw inputError('evaluateBfclResponse needs an input object');
  const { category, functions, calls, answers } = input;
  if (!BFCL_CATEGORIES.includes(category)) {
    throw inputError(`unknown BFCL category ${String(category)}`);
  }
  const options = input.options === undefined ? {} : input.options;
  if (!isObject(options)) throw inputError('evaluateBfclResponse options must be an object');
  const convertDots = options.convertDots === undefined ? true : options.convertDots;
  if (typeof convertDots !== 'boolean') throw inputError('convertDots must be a boolean');
  if (!Array.isArray(functions)) {
    throw inputError('evaluateBfclResponse needs a functions array');
  }
  if (!Array.isArray(calls)) throw inputError('evaluateBfclResponse needs a calls array');
  const isRelevance = category === 'live_relevance';
  const isIrrelevance = category === 'irrelevance' || category === 'live_irrelevance';
  if (!isRelevance && !isIrrelevance) {
    if (functions.length === 0) {
      throw inputError('evaluateBfclResponse needs a non-empty functions array');
    }
    if (!Array.isArray(answers) || answers.length === 0) {
      throw inputError('evaluateBfclResponse needs a non-empty answers array');
    }
  }
  const normalized = [];
  const malformed = [];
  for (const call of calls) {
    if (!isObject(call) || typeof call.name !== 'string' || call.name.trim() === ''
      || call.valid === false || !isObject(call.arguments)) {
      malformed.push(isObject(call) && typeof call.error === 'string' && call.error !== ''
        ? call.error : 'Tool call is missing a name or a JSON object argument payload.');
    } else {
      normalized.push({ name: call.name, arguments: call.arguments });
    }
  }
  if (isRelevance || isIrrelevance) {
    const decoded = malformed.length === 0 && normalized.length > 0;
    if (isIrrelevance) {
      return decoded ? fail('irrelevance_error:decoder_success', 'Irrelevance item produced a tool call.') : pass();
    }
    if (decoded) return pass();
    return malformed.length > 0
      ? fail('relevance_error:decoder_failed', ...malformed)
      : fail('relevance_error:decoder_failed', 'No function call was produced.');
  }
  if (malformed.length > 0) return fail('tool_call:malformed_arguments', malformed[0]);
  const rules = { convertDots };
  if (category.includes('parallel')) return parallelNoOrder(functions, normalized, answers, rules);
  if (category.includes('multiple')) {
    if (normalized.length !== answers.length) {
      return fail('multiple_function_checker:wrong_count', 'Wrong number of functions.');
    }
    const expected = answers[0];
    if (!isObject(expected)) return fail('multiple_function_checker:unclear', 'Answer is not an object.');
    const description = findDescription(functions, Object.keys(expected)[0]);
    if (description === null) {
      return fail('multiple_function_checker:unclear', 'No function description for the expected answer.');
    }
    return simpleFunctionChecker(description, normalized[0], expected, rules);
  }
  if (normalized.length !== 1) {
    return fail('simple_function_checker:wrong_count', 'Wrong number of functions.');
  }
  const description = functions[0];
  const expected = answers[0];
  if (!isObject(description) || !isObject(expected)) {
    return fail('simple_function_checker:unclear', 'Function description or answer is not an object.');
  }
  return simpleFunctionChecker(description, normalized[0], expected, rules);
}
