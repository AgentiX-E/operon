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

import { inputError, isObject } from './support.js';
import {
  BFCL_NESTED_CONVERSION_TYPES, JAVA_TYPE_CONVERSION, JS_TYPE_CONVERSION, javaTypeConverter, jsTypeConverter,
} from './bfcl-type-converters.js';
import type { BfclCategory, BfclEvaluation } from './types.js';

export const BFCL_EVALUATOR_SCHEMA = 'operon.apiskill.bfcl/v1';
export const BFCL_CATEGORIES: readonly BfclCategory[] = Object.freeze([
  'simple_python', 'simple_java', 'simple_javascript', 'multiple', 'parallel', 'parallel_multiple', 'irrelevance',
  'live_simple', 'live_multiple', 'live_parallel', 'live_parallel_multiple',
  'live_relevance', 'live_irrelevance',
]);

/** Language whose argument strings a category's evaluator converts. */
type BfclLanguage = 'python' | 'java' | 'javascript';

const NEUTRAL_BY_CLASS: Readonly<Record<string, string>> = Object.freeze({
  int: 'integer', float: 'float', bool: 'boolean', str: 'string', list: 'array', dict: 'dict',
});

function languageOf(category: BfclCategory): BfclLanguage {
  if (category === 'simple_java') return 'java';
  if (category === 'simple_javascript') return 'javascript';
  return 'python';
}

const PY_TYPE: Readonly<Record<string, string>> = Object.freeze({
  string: 'str', integer: 'int', float: 'float', boolean: 'bool', bool: 'bool',
  array: 'list', list: 'list', dict: 'dict', object: 'dict', tuple: 'list', any: 'str',
});

const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
const fail = (errorType: string | null, ...errors: string[]): BfclEvaluation => Object.freeze({
  schema: BFCL_EVALUATOR_SCHEMA, valid: false, errorType, errors: Object.freeze(errors),
});
const pass = (): BfclEvaluation => Object.freeze({
  schema: BFCL_EVALUATOR_SCHEMA, valid: true, errorType: null, errors: Object.freeze([]),
});

function pyTypeOf(value: unknown): string {
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  if (typeof value === 'string') return 'str';
  if (Array.isArray(value)) return 'list';
  if (isObject(value)) return 'dict';
  return 'none';
}

/** Python `==` for the JSON value domain (bool/int equality included). */
function pyEquals(a: unknown, b: unknown): boolean {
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

function pyIn(list: unknown, value: unknown): boolean {
  if (!Array.isArray(list)) return false;
  const items: unknown[] = list;
  return items.some((item) => pyEquals(item, value));
}

/** Upstream `standardize_string`: drop ` ,./-_*^`, lowercase, `'` to `"`. */
export function standardizeBfclString(input: unknown): string {
  return String(input).replace(/[ ,./\-_*^]/g, '').toLowerCase().replace(/'/g, '"');
}

function possibleAnswerType(possibleAnswers: unknown): string | null {
  if (!Array.isArray(possibleAnswers)) return null;
  const answers: unknown[] = possibleAnswers;
  for (const answer of answers) {
    if (answer !== '') return pyTypeOf(answer);
  }
  return null;
}

interface TypeCheckResult {
  valid: boolean;
  isVariable: boolean;
  errorType: string | null;
  errors: string[];
}

function typeChecker(
  param: string,
  value: unknown,
  possibleAnswers: unknown,
  expectedType: string,
  nestedType: string | null | undefined,
  allowIntAsFloat = false,
): TypeCheckResult {
  const expectedClass = PY_TYPE[expectedType];
  const result: TypeCheckResult = {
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
    const candidates: unknown[] = Array.isArray(possibleAnswers) ? possibleAnswers : [];
    for (const candidate of candidates) {
      let flag = true;
      if (Array.isArray(candidate)) {
        for (const item of value as Iterable<unknown>) {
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

function stringChecker(param: string, value: unknown, possibleAnswers: unknown): BfclEvaluation {
  const standardized = standardizeBfclString(value);
  const answers: unknown[] = Array.isArray(possibleAnswers) ? possibleAnswers : [];
  const accepted = answers
    .filter((item): item is string => typeof item === 'string')
    .map(standardizeBfclString);
  if (!accepted.includes(standardized)) {
    return fail('value_error:string', `Invalid value for parameter '${param}'.`);
  }
  return pass();
}

function listChecker(param: string, value: unknown, possibleAnswers: unknown): BfclEvaluation {
  const items = value as unknown[];
  const standardized = items.map((item) => (typeof item === 'string' ? standardizeBfclString(item) : item));
  const answers: unknown[] = Array.isArray(possibleAnswers) ? possibleAnswers : [];
  const accepted = answers.map((answer) => {
    if (!Array.isArray(answer)) return answer;
    const answerItems: unknown[] = answer;
    return answerItems.map((item) => (typeof item === 'string' ? standardizeBfclString(item) : item));
  });
  if (!pyIn(accepted, standardized)) {
    return fail('value_error:list/tuple', `Invalid value for parameter '${param}'.`);
  }
  return pass();
}

function dictChecker(param: string, modelOutput: unknown, possibleAnswers: unknown): BfclEvaluation {
  const output = modelOutput as Record<string, unknown>;
  let last = fail('dict_checker:unclear', `Dictionary value for '${param}' does not match any answer.`);
  const answers: unknown[] = Array.isArray(possibleAnswers) ? possibleAnswers : [];
  for (const candidate of answers) {
    if (candidate === '') continue;
    if (!isObject(candidate)) {
      last = fail('value_error:dict_value', `Dictionary answer for '${param}' is not an object.`);
      continue;
    }
    let ok = true;
    for (const [key, raw] of Object.entries(output)) {
      if (!hasOwn(candidate, key)) {
        last = fail('value_error:dict_key', `Unexpected dict key parameter: '${key}'.`);
        ok = false;
        break;
      }
      const value = typeof raw === 'string' ? standardizeBfclString(raw) : raw;
      const allowedRaw: unknown[] = Array.isArray(candidate[key]) ? candidate[key] : [];
      const allowed = allowedRaw
        .map((item) => (typeof item === 'string' ? standardizeBfclString(item) : item));
      if (!pyIn(allowed, value)) {
        last = fail('value_error:dict_value', `Invalid value for parameter '${key}'.`);
        ok = false;
        break;
      }
    }
    if (ok) {
      for (const [key, allowed] of Object.entries(candidate)) {
        if (!hasOwn(output, key) && !(Array.isArray(allowed) && allowed.includes(''))) {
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

function listDictChecker(param: string, modelOutput: unknown, possibleAnswers: unknown): BfclEvaluation {
  let last = fail('list_dict_checker:unclear', `List of dictionaries for '${param}' does not match any answer.`);
  // `typeChecker` only lets a list-of-dicts value reach here after matching an
  // array of possible answers, so both values are always arrays.
  const output = modelOutput as unknown[];
  const answers = possibleAnswers as unknown[];
  for (const candidate of answers) {
    if (!Array.isArray(candidate)) continue;
    const candidateItems: unknown[] = candidate;
    if (output.length !== candidateItems.length) {
      last = fail('value_error:list_dict_count', `Wrong number of dictionaries in the list for '${param}'.`);
      continue;
    }
    let ok = true;
    for (let at = 0; at < output.length; at += 1) {
      const result = dictChecker(param, output[at], [candidateItems[at]]);
      if (!result.valid) { last = result; ok = false; break; }
    }
    if (ok) return pass();
  }
  return last;
}

interface NormalizedBfclCall {
  name: string;
  arguments: Record<string, unknown>;
}

interface BfclCheckOptions {
  convertDots: boolean;
  language?: BfclLanguage;
}

function simpleFunctionChecker(
  funcDescription: Record<string, unknown>,
  call: NormalizedBfclCall,
  possibleAnswer: Record<string, unknown>,
  options: BfclCheckOptions,
): BfclEvaluation {
  // Every caller has already verified that `possibleAnswer` is an object.
  const answerRecord: Record<string, unknown> = possibleAnswer;
  const paramSpec = Object.values(answerRecord)[0];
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
  const parameters: Record<string, unknown> = isObject(funcDescription.parameters) ? funcDescription.parameters : {};
  const paramDetails: Record<string, unknown> = isObject(parameters.properties) ? parameters.properties : {};
  const required: unknown[] = Array.isArray(parameters.required) ? parameters.required : [];
  for (const requiredParam of required) {
    const param = String(requiredParam);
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
    const language = options.language ?? 'python';
    let value: unknown = rawValue;
    let expectedClass: string;
    let nestedClass: string | null = null;
    let neutralType: string;
    let nestedNeutral: string | null = null;
    let allowIntAsFloat = false;
    if (language === 'python') {
      if (expectedType === null || !hasOwn(PY_TYPE, expectedType)) {
        return fail('type_error:simple', `Unsupported parameter type for '${param}'.`);
      }
      expectedClass = PY_TYPE[expectedType]!;
      neutralType = expectedType;
      if (expectedType === 'array' || expectedType === 'tuple') {
        const items = isObject(detail) && isObject(detail.items) ? detail.items : null;
        if (items === null || typeof items.type !== 'string' || !hasOwn(PY_TYPE, items.type)) {
          return fail('type_error:nested', `Missing nested item type for '${param}'.`);
        }
        nestedNeutral = items.type;
        nestedClass = PY_TYPE[items.type]!;
      }
      // Python auto-converts a top-level int to float for an expected float;
      // nested item checks do not apply that conversion.
      allowIntAsFloat = expectedType === 'float';
    } else {
      const errorType = language === 'java' ? 'type_error:java' : 'type_error:js';
      const table = language === 'java' ? JAVA_TYPE_CONVERSION : JS_TYPE_CONVERSION;
      if (expectedType === null || !hasOwn(table, expectedType)) {
        return fail(errorType, `Unsupported parameter type for '${param}'.`);
      }
      if (typeof rawValue !== 'string') {
        return fail(errorType, `Incorrect type for parameter '${param}'. Expected type String.`);
      }
      const classOf = (name: string): string | null => {
        if (!hasOwn(table, name)) return null;
        const cls = table[name]!;
        return cls === 'set' ? null : cls;
      };
      const resolvedClass = classOf(expectedType);
      if (resolvedClass === null) return fail(errorType, `Unsupported parameter type for '${param}'.`);
      expectedClass = resolvedClass;
      let nestedName: string | null = null;
      if (BFCL_NESTED_CONVERSION_TYPES.includes(expectedType)) {
        const items = isObject(detail) && isObject(detail.items) ? detail.items : null;
        if (items === null || typeof items.type !== 'string' || !hasOwn(table, items.type)) {
          return fail('type_error:nested', `Missing nested item type for '${param}'.`);
        }
        nestedName = items.type;
        nestedClass = classOf(nestedName);
        if (nestedClass === null) return fail(errorType, `Unsupported nested type for '${param}'.`);
      }
      neutralType = NEUTRAL_BY_CLASS[expectedClass]!;
      nestedNeutral = nestedClass === null ? null : NEUTRAL_BY_CLASS[nestedClass]!;
      try {
        value = language === 'java'
          ? javaTypeConverter(rawValue, expectedType, nestedName)
          : jsTypeConverter(rawValue, expectedType, nestedName);
      } catch {
        return fail(errorType, `Unsupported parameter type for '${param}'.`);
      }
    }
    const typeResult = typeChecker(param, value, paramSpec[param], neutralType, nestedNeutral, allowIntAsFloat);
    if (!typeResult.valid) return fail(typeResult.errorType, ...typeResult.errors);
    if (!typeResult.isVariable) {
      if (expectedClass === 'dict') {
        const result = dictChecker(param, value, paramSpec[param]);
        if (!result.valid) return result;
        continue;
      }
      if (expectedClass === 'list' && nestedClass === 'dict') {
        const result = listDictChecker(param, value, paramSpec[param]);
        if (!result.valid) return result;
        continue;
      }
      if (expectedClass === 'str') {
        const result = stringChecker(param, value, paramSpec[param]);
        if (!result.valid) return result;
        continue;
      }
      if (expectedClass === 'list') {
        const result = listChecker(param, value, paramSpec[param]);
        if (!result.valid) return result;
        continue;
      }
    }
    if (!pyIn(paramSpec[param], value)) {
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

function findDescription(functions: unknown[], name: unknown): Record<string, unknown> | null {
  for (const description of functions) {
    if (isObject(description) && description.name === name) return description;
  }
  return null;
}

function parallelNoOrder(
  functions: unknown[],
  calls: NormalizedBfclCall[],
  answers: unknown[],
  options: BfclCheckOptions,
): BfclEvaluation {
  if (calls.length !== answers.length) {
    return fail('parallel_function_checker_no_order:wrong_count', 'Wrong number of functions.');
  }
  const matched = new Set<number>();
  for (const expected of answers) {
    if (!isObject(expected)) return fail('parallel_function_checker_no_order:unclear', 'Answer is not an object.');
    const expectedName = Object.keys(expected)[0];
    const description = findDescription(functions, expectedName);
    if (description === null) {
      return fail('parallel_function_checker_no_order:cannot_find_match',
        `No function description for '${expectedName}'.`);
    }
    let matchedIndex = -1;
    const errors: string[] = [];
    for (let at = 0; at < calls.length; at += 1) {
      if (matched.has(at)) continue;
      const call = calls[at]!;
      const result = simpleFunctionChecker(description, call, expected, options);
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

function isBfclCategory(value: unknown): value is BfclCategory {
  return typeof value === 'string' && BFCL_CATEGORIES.some((entry) => entry === value);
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
export function evaluateBfclResponse(input: unknown): BfclEvaluation {
  if (!isObject(input)) throw inputError('evaluateBfclResponse needs an input object');
  const { category, functions, calls, answers } = input;
  if (!isBfclCategory(category)) {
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
  let answerList: unknown[] = [];
  if (!isRelevance && !isIrrelevance) {
    if (functions.length === 0) {
      throw inputError('evaluateBfclResponse needs a non-empty functions array');
    }
    if (!Array.isArray(answers) || answers.length === 0) {
      throw inputError('evaluateBfclResponse needs a non-empty answers array');
    }
    answerList = answers;
  }
  const functionList: unknown[] = functions;
  const callList: unknown[] = calls;
  const normalized: NormalizedBfclCall[] = [];
  const malformed: string[] = [];
  for (const call of callList) {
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
  if (malformed.length > 0) return fail('tool_call:malformed_arguments', malformed[0]!);
  const rules: BfclCheckOptions = { convertDots, language: languageOf(category) };
  if (category.includes('parallel')) return parallelNoOrder(functionList, normalized, answerList, rules);
  if (category.includes('multiple')) {
    if (normalized.length !== answerList.length) {
      return fail('multiple_function_checker:wrong_count', 'Wrong number of functions.');
    }
    const expected = answerList[0];
    if (!isObject(expected)) return fail('multiple_function_checker:unclear', 'Answer is not an object.');
    const description = findDescription(functionList, Object.keys(expected)[0]);
    if (description === null) {
      return fail('multiple_function_checker:unclear', 'No function description for the expected answer.');
    }
    const call = normalized[0]!;
    return simpleFunctionChecker(description, call, expected, rules);
  }
  if (normalized.length !== 1) {
    return fail('simple_function_checker:wrong_count', 'Wrong number of functions.');
  }
  const description = functionList[0];
  const expected = answerList[0];
  if (!isObject(description) || !isObject(expected)) {
    return fail('simple_function_checker:unclear', 'Function description or answer is not an object.');
  }
  const call = normalized[0]!;
  return simpleFunctionChecker(description, call, expected, rules);
}
