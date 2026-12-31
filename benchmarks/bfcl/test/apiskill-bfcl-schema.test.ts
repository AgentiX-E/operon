import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFCL_SCHEMA_REPAIR_PROMPT, BFCL_SCHEMA_VIOLATION_KINDS, buildBfclSchemaRepairMessage, checkBfclCallSchema,
} from '../dist/index.js';

const doc = (
  name: string,
  properties: Record<string, unknown>,
  required: string[] = [],
  parameters: Record<string, unknown> | null = { type: 'dict' },
) => ({
  name,
  description: 'test function',
  ...(parameters === null ? {} : { parameters: { ...parameters, properties, required } }),
});

const kinds = (violations: readonly { callIndex: number; kind: string }[]) => (
  violations.map((violation) => `${violation.callIndex}:${violation.kind}`)
);

test('checkBfclCallSchema validates its array inputs', () => {
  assert.throws(() => checkBfclCallSchema(null, []), /needs a calls array/);
  assert.throws(() => checkBfclCallSchema([], null), /needs a functions array/);
  assert.deepEqual(BFCL_SCHEMA_VIOLATION_KINDS, [
    'malformed_arguments', 'unknown_function', 'missing_required',
    'unexpected_parameter', 'type_mismatch', 'enum_mismatch',
  ]);
});

test('checkBfclCallSchema flags malformed calls and unknown functions', () => {
  const functions = [doc('alpha', { x: { type: 'integer' } }, ['x']), { description: 'nameless' }, null];
  const malformed = checkBfclCallSchema(
    [null, { name: '', arguments: {} }, { name: 'alpha', arguments: [] }, { name: 'alpha', arguments: {}, valid: false }],
    functions,
  );
  assert.deepEqual(kinds(malformed), [
    '0:malformed_arguments', '1:malformed_arguments', '2:malformed_arguments', '3:malformed_arguments',
  ]);
  assert.equal(malformed[0]!.function, '');
  const unknown = checkBfclCallSchema([{ name: 'beta', arguments: {} }], functions);
  assert.deepEqual(kinds(unknown), ['0:unknown_function']);
  assert.match(unknown[0]!.message, /unknown function 'beta'; available functions are alpha/);
});

test('checkBfclCallSchema exposes dotted names under the underscore form the model sees', () => {
  const ride = doc('uber.ride', { destination: { type: 'string' } }, ['destination']);
  const dash = doc('a_b', { x: { type: 'integer' } });
  const dotted = doc('a.b', { y: { type: 'integer' } });
  assert.deepEqual(
    checkBfclCallSchema([{ name: 'uber_ride', arguments: { destination: 'airport' } }], [ride]),
    [],
  );
  const rawName = checkBfclCallSchema([{ name: 'uber.ride', arguments: { destination: 'airport' } }], [ride]);
  assert.deepEqual(kinds(rawName), ['0:unknown_function']);
  assert.match(rawName[0]!.message, /available functions are uber_ride/);
  assert.deepEqual(
    checkBfclCallSchema(
      [{ name: 'uber.ride', arguments: { destination: 'airport' } }],
      [ride],
      { convertDots: false },
    ),
    [],
  );
  assert.deepEqual(
    kinds(checkBfclCallSchema(
      [{ name: 'uber_ride', arguments: { destination: 'airport' } }],
      [ride],
      { convertDots: false },
    )),
    ['0:unknown_function'],
  );
  assert.deepEqual(checkBfclCallSchema([{ name: 'a_b', arguments: { x: 1 } }], [dash, dotted]), []);
  assert.deepEqual(
    kinds(checkBfclCallSchema([{ name: 'a_b', arguments: { x: 1 } }], [dotted, dash])),
    ['0:unexpected_parameter'],
  );
  assert.throws(() => checkBfclCallSchema([], [], null as never), /options must be an object/);
  assert.throws(() => checkBfclCallSchema([], [], { convertDots: 'yes' as never }), /convertDots must be a boolean/);
});

test('checkBfclCallSchema checks required and declared parameters', () => {
  const functions = [doc('alpha', { x: { type: 'integer' }, y: { type: 'string' } }, ['x', 'y'])];
  const violations = checkBfclCallSchema([{ name: 'alpha', arguments: { z: 1 } }], functions);
  assert.deepEqual(kinds(violations), ['0:missing_required', '0:missing_required', '0:unexpected_parameter']);
  assert.match(violations[0]!.message, /missing required parameter 'x'/);
  assert.match(violations[1]!.message, /missing required parameter 'y'/);
  assert.match(violations[2]!.message, /parameter 'z' is not declared; declared parameters are x, y/);
  assert.deepEqual(checkBfclCallSchema([{ name: 'alpha', arguments: { x: 1, y: 'a' } }], functions), []);
});

test('checkBfclCallSchema skips parameters it cannot describe', () => {
  const functions = [
    doc('noparams', { a: { type: 'string' } }, [], null),
    { name: 'noprops', description: 'd' },
    doc('odd', { untyped: { description: 'no type' }, weird: { type: 'weird' }, listy: { type: ['string'] }, raw: 7 }),
    doc('intl', { mode: { type: 'string', enum: ['fast', 'slow'] } }),
    doc('enumonly', { u: { enum: ['a'] } }),
  ];
  assert.deepEqual(checkBfclCallSchema([{ name: 'noparams', arguments: { anything: 1 } }], functions), []);
  assert.deepEqual(checkBfclCallSchema([{ name: 'noprops', arguments: { anything: 1 } }], functions), []);
  assert.deepEqual(
    checkBfclCallSchema([{ name: 'odd', arguments: { untyped: 1, weird: null, listy: 5, raw: 'x' } }], functions),
    [],
  );
  assert.deepEqual(checkBfclCallSchema([{ name: 'intl', arguments: { mode: 'FAST' } }], functions), []);
  assert.deepEqual(
    kinds(checkBfclCallSchema([{ name: 'intl', arguments: { mode: null } }], functions)),
    ['0:type_mismatch'],
  );
  assert.deepEqual(
    checkBfclCallSchema([{ name: 'odd', arguments: { untyped: null } }], functions),
    [],
  );
  assert.deepEqual(
    checkBfclCallSchema([{ name: 'enumonly', arguments: { u: 5 } }], functions),
    [],
  );
});

test('checkBfclCallSchema reports every primitive type mismatch', () => {
  const functions = [doc('typed', {
    s: { type: 'string' }, i: { type: 'integer' }, f: { type: 'float' }, n: { type: 'number' },
    b: { type: 'boolean' }, arr: { type: 'array' }, d: { type: 'dict' }, o: { type: 'object' }, any: { type: 'any' },
  })];
  assert.deepEqual(
    checkBfclCallSchema([{
      name: 'typed',
      arguments: { s: 'x', i: 2, f: 2, n: 1.5, b: true, arr: [], d: { a: 1 }, o: {}, any: null },
    }], functions),
    [],
  );
  const mismatched = checkBfclCallSchema([{
    name: 'typed',
    arguments: { s: 1, i: 2.5, f: '3', n: '4', b: 'true', arr: {}, d: [], o: null, any: 1 },
  }], functions);
  assert.deepEqual(kinds(mismatched), [
    '0:type_mismatch', '0:type_mismatch', '0:type_mismatch', '0:type_mismatch',
    '0:type_mismatch', '0:type_mismatch', '0:type_mismatch', '0:type_mismatch',
  ]);
  assert.match(mismatched[0]!.message, /parameter 's' must be string \(got number\)/);
  assert.match(mismatched[6]!.message, /parameter 'd' must be dict \(got array\)/);
  assert.match(mismatched[7]!.message, /parameter 'o' must be object \(got null\)/);
  const stringInt = checkBfclCallSchema([{ name: 'typed', arguments: { i: '2' } }], functions);
  assert.deepEqual(kinds(stringInt), ['0:type_mismatch']);
});

test('checkBfclCallSchema compares enum values with upstream string standardization', () => {
  const functions = [doc('enumf', {
    mode: { type: 'string', enum: ['fast mode', 'slow_mode'] },
    untyped: { enum: ['a', 'b'] },
    numeric: { enum: [1, 2] },
    many: { type: 'string', enum: Array.from({ length: 12 }, (_, index) => `v${index}`) },
  })];
  assert.deepEqual(
    checkBfclCallSchema([{ name: 'enumf', arguments: { mode: 'FastMode', untyped: 'B' } }], functions),
    [],
  );
  const violations = checkBfclCallSchema([{
    name: 'enumf',
    arguments: { mode: 'turbo', untyped: 'c', numeric: 'x', many: 'nope' },
  }], functions);
  assert.deepEqual(kinds(violations), ['0:enum_mismatch', '0:enum_mismatch', '0:enum_mismatch']);
  assert.match(violations[0]!.message, /parameter 'mode' must be one of \['fast mode', 'slow_mode'\]/);
  assert.match(violations[1]!.message, /must be one of \['a', 'b'\]/);
  assert.match(violations[2]!.message, /parameter 'many' must be one of/);
  const truncated = checkBfclCallSchema([{ name: 'enumf', arguments: { many: 'nope' } }], functions);
  assert.match(truncated[0]!.message, /, \.\.\.\]$/);
});

test('buildBfclSchemaRepairMessage lists violations and the rejected calls', () => {
  const short = buildBfclSchemaRepairMessage(
    [{ message: 'call 1: problem' }, { message: 'call 2: other' }],
    [{ name: 'f', arguments: { x: 1 } }, 'raw', { name: 'g', arguments: {} }],
  );
  assert.ok(short.startsWith(BFCL_SCHEMA_REPAIR_PROMPT));
  assert.ok(short.includes('Problems:\n- call 1: problem\n- call 2: other'));
  assert.ok(short.includes('Previous calls:\n[{"name":"f","arguments":{"x":1}},"raw",{"name":"g","arguments":{}}]'));
  const long = buildBfclSchemaRepairMessage(
    [{ message: 'p' }],
    [{ name: 'f', arguments: { x: 'y'.repeat(2000) } }],
  );
  assert.ok(long.endsWith('…'));
  assert.equal(long.includes('y'.repeat(1201)), false);
  const notArray = buildBfclSchemaRepairMessage([{ message: 'p' }], 'nope');
  assert.ok(notArray.endsWith('Previous calls:\n[]'));
});
