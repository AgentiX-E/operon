// Deterministic tool-call schema self-check for the BFCL single-turn arm.
//
// Before a response is scored, this module compares the model's tool calls
// against the function definitions that were sent with the request: the
// function name must exist, every required parameter must be present, every
// argument must be a declared parameter with a matching type, and an enum
// parameter must hold one of its listed values (compared with the same
// standardization the upstream string checker uses). It never reads ground
// truth, so a violation list is safe to feed back to the model for one repair
// turn. A schema it does not understand (missing `properties`, untyped
// parameter, non-string type) is never flagged.

import { standardizeBfclString } from './bfcl.js';

export const BFCL_SCHEMA_VIOLATION_KINDS = [
  'malformed_arguments', 'unknown_function', 'missing_required',
  'unexpected_parameter', 'type_mismatch', 'enum_mismatch',
] as const;
export type BfclSchemaViolationKind = typeof BFCL_SCHEMA_VIOLATION_KINDS[number];

export interface BfclSchemaViolation {
  readonly callIndex: number;
  readonly function: string;
  readonly kind: BfclSchemaViolationKind;
  readonly message: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const describeValue = (value: unknown): string => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
};

function matchesSchemaType(value: unknown, rawType: unknown): boolean {
  if (typeof rawType !== 'string') return true;
  switch (rawType.toLowerCase()) {
    case 'string':
    case 'str':
      return typeof value === 'string';
    case 'integer':
    case 'int':
      return typeof value === 'number' && Number.isInteger(value);
    case 'float':
    case 'number':
      return typeof value === 'number';
    case 'boolean':
    case 'bool':
      return typeof value === 'boolean';
    case 'array':
    case 'list':
    case 'tuple':
      return Array.isArray(value);
    case 'dict':
    case 'object':
      return isObject(value);
    default:
      return true;
  }
}

function enumProblem(value: unknown, spec: Record<string, unknown>): string | null {
  if (typeof value !== 'string' || !Array.isArray(spec.enum)) return null;
  const allowed = spec.enum.filter((entry): entry is string => typeof entry === 'string');
  if (allowed.length === 0) return null;
  const standardized = standardizeBfclString(value);
  if (allowed.some((entry) => standardizeBfclString(entry) === standardized)) return null;
  const shown = allowed.slice(0, 10).map((entry) => `'${entry}'`).join(', ');
  const suffix = allowed.length > 10 ? ', ...' : '';
  return `must be one of [${shown}${suffix}]`;
}

/** Check one call against the definition of the function it names.
 *
 * `options.convertDots` (default `true`, matching `evaluateBfclResponse`)
 * maps `.` in a definition name to `_`, which is the name the OpenAI tool
 * schema exposes to the model after `normalizeOpenAITools`. */
export function checkBfclCallSchema(
  calls: unknown,
  functions: unknown,
  options: { readonly convertDots?: boolean } = {},
): readonly BfclSchemaViolation[] {
  if (!Array.isArray(calls)) throw new TypeError('checkBfclCallSchema needs a calls array');
  if (!Array.isArray(functions)) throw new TypeError('checkBfclCallSchema needs a functions array');
  if (!isObject(options)) throw new TypeError('checkBfclCallSchema options must be an object');
  const convertDots = options.convertDots === undefined ? true : options.convertDots;
  if (typeof convertDots !== 'boolean') throw new TypeError('convertDots must be a boolean');
  const definitions = new Map<string, Record<string, unknown>>();
  for (const doc of functions) {
    if (!isObject(doc) || typeof doc.name !== 'string') continue;
    const exposed = convertDots ? doc.name.replace(/\./g, '_') : doc.name;
    if (!definitions.has(exposed)) definitions.set(exposed, doc);
  }
  const names = [...definitions.keys()];
  const violations: BfclSchemaViolation[] = [];
  calls.forEach((call, callIndex) => {
    const name = isObject(call) && typeof call.name === 'string' ? call.name : '';
    if (!isObject(call) || name === '' || !isObject(call.arguments) || call.valid === false) {
      violations.push({
        callIndex, function: name, kind: 'malformed_arguments',
        message: `call ${callIndex + 1}: each call needs a function name and a JSON object of arguments`,
      });
      return;
    }
    const definition = definitions.get(name);
    if (definition === undefined) {
      violations.push({
        callIndex, function: name, kind: 'unknown_function',
        message: `call ${callIndex + 1}: unknown function '${name}'; available functions are ${names.join(', ')}`,
      });
      return;
    }
    const parameters = isObject(definition.parameters) ? definition.parameters : null;
    const properties = parameters !== null && isObject(parameters.properties) ? parameters.properties : null;
    if (properties === null) return;
    const required = parameters !== null && Array.isArray(parameters.required)
      ? parameters.required.filter((entry): entry is string => typeof entry === 'string')
      : [];
    const args = call.arguments;
    for (const param of required) {
      if (!Object.prototype.hasOwnProperty.call(args, param)) {
        violations.push({
          callIndex, function: name, kind: 'missing_required',
          message: `call ${callIndex + 1} '${name}': missing required parameter '${param}'`,
        });
      }
    }
    for (const [param, value] of Object.entries(args)) {
      const spec = properties[param];
      if (spec === undefined) {
        violations.push({
          callIndex, function: name, kind: 'unexpected_parameter',
          message: `call ${callIndex + 1} '${name}': parameter '${param}' is not declared; declared parameters are ${Object.keys(properties).join(', ')}`,
        });
        continue;
      }
      if (!isObject(spec)) continue;
      if (!matchesSchemaType(value, spec.type)) {
        violations.push({
          callIndex, function: name, kind: 'type_mismatch',
          message: `call ${callIndex + 1} '${name}': parameter '${param}' must be ${String(spec.type)} (got ${describeValue(value)})`,
        });
      }
      const enumIssue = enumProblem(value, spec);
      if (enumIssue !== null) {
        violations.push({
          callIndex, function: name, kind: 'enum_mismatch',
          message: `call ${callIndex + 1} '${name}': parameter '${param}' ${enumIssue}`,
        });
      }
    }
  });
  return violations;
}
