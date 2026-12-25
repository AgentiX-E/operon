import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS, BFCL_MULTI_TURN_SCHEMA, BFCL_MULTI_TURN_CATEGORIES, PyFloat, PyRaw,
  pyValueEquals, isEmptyExecuteResponse, evaluateBfclMultiTurn, evaluateBfclMultiTurnIrrelevance,
} from '../dist/index.js';

const isInput = (error: unknown): boolean =>
  (error as { code?: string }).code === API_SKILL_ERRORS.INPUT;
const asValue = <T>(value: unknown): T => value as T;
const scenario = {
  root: {
    '/': {
      contents: {
        docs: { type: 'directory', contents: {} },
        'note.txt': { type: 'file', content: 'hello' },
      },
    },
  },
};
const filesWorld = (long = false) => ({
  involvedClasses: ['GorillaFileSystem'],
  initialConfig: { GorillaFileSystem: scenario },
  longContext: long,
});

interface EntryOverrides {
  category?: string;
  involvedClasses?: unknown;
  initialConfig?: unknown;
  groundTruth?: unknown;
  modelResults?: unknown;
  decodeStep?: ((step: unknown) => unknown) | string;
}

function entry(overrides: EntryOverrides = {}) {
  return {
    category: 'multi_turn_base',
    ...filesWorld(),
    groundTruth: [["mkdir('a')"], ['pwd()']],
    modelResults: [[["mkdir('a')"]], [['pwd()']]],
    ...overrides,
  };
}

test('evaluateBfclMultiTurn validates input and reports inference/length failures', () => {
  assert.equal(BFCL_MULTI_TURN_SCHEMA, 'operon.apiskill.bfcl-multi-turn/v1');
  assert.deepEqual(BFCL_MULTI_TURN_CATEGORIES, [
    'multi_turn_base', 'multi_turn_long_context', 'multi_turn_miss_func', 'multi_turn_miss_param',
  ]);
  for (const bad of [undefined, null, 'x', [], 5]) {
    assert.throws(() => evaluateBfclMultiTurn(bad), isInput);
  }
  assert.throws(() => evaluateBfclMultiTurn(entry({ category: 'qa' })), /unknown BFCL multi-turn category/);
  assert.throws(() => evaluateBfclMultiTurn({ ...entry(), category: 5 }), /unknown BFCL multi-turn category/);
  for (const involvedClasses of [undefined, [], 'GorillaFileSystem']) {
    assert.throws(() => evaluateBfclMultiTurn(entry({ involvedClasses })), /non-empty involvedClasses/);
  }
  for (const groundTruth of [undefined, null, 'x', [null], [['x', 1]], [5]]) {
    assert.throws(() => evaluateBfclMultiTurn(entry({ groundTruth })), isInput);
  }
  assert.throws(() => evaluateBfclMultiTurn(entry({ initialConfig: 'x' })), /initialConfig must be an object/);
  assert.throws(() => evaluateBfclMultiTurn(entry({ decodeStep: 'x' })), /decodeStep must be a function/);

  const inference = evaluateBfclMultiTurn(entry({ modelResults: 'not a list' }));
  assert.deepEqual(inference, {
    schema: BFCL_MULTI_TURN_SCHEMA,
    valid: false,
    errorType: 'multi_turn:inference_error',
    errors: ['Error during inference phase. Model did not output a list of model responses.'],
  });
  const forced = evaluateBfclMultiTurn(entry({ modelResults: [[["mkdir('a')"]]] }));
  assert.equal(forced.valid, false);
  assert.equal(forced.errorType, 'multi_turn:force_terminated');
  assert.equal(forced.errors[0],
    'Model was force-terminated during inference phase. The length of the model result turns (1) '
    + 'does not match the length of the ground truth turns (2).');
  assert.equal(evaluateBfclMultiTurn(entry({ modelResults: [] })).errorType, 'multi_turn:force_terminated');
});

test('evaluateBfclMultiTurn returns valid for perfect and per-step decoded responses', () => {
  const input = entry();
  assert.deepEqual(evaluateBfclMultiTurn(input), {
    schema: BFCL_MULTI_TURN_SCHEMA, valid: true, errorType: null, errors: [],
  });
  // Calls split across steps and extra non-mutating calls still pass.
  const multiStep = entry({
    groundTruth: [["mkdir('a')"], ['pwd()']],
    modelResults: [
      [["mkdir('a')"], ['pwd()']],
      [['pwd()']],
    ],
  });
  assert.equal(evaluateBfclMultiTurn(multiStep).valid, true);
  // Results accumulated from earlier turns satisfy later ground truth responses.
  const accumulated = entry({
    groundTruth: [["mkdir('a')"], ['pwd()']],
    modelResults: [[["mkdir('a')", 'pwd()']], [['pwd()']]],
  });
  assert.equal(evaluateBfclMultiTurn(accumulated).valid, true);
  // Reversed call order within a turn is accepted because response matching is unordered.
  const reversed = entry({
    groundTruth: [["mkdir('a')", 'pwd()']],
    modelResults: [[['pwd()', "mkdir('a')"]]],
  });
  assert.equal(evaluateBfclMultiTurn(reversed).valid, true);
});

test('evaluateBfclMultiTurn distinguishes empty turn, state mismatch and response mismatch', () => {
  const emptyTurn = evaluateBfclMultiTurn(entry({ modelResults: [[], [['pwd()']]] }));
  assert.equal(emptyTurn.errorType, 'multi_turn:empty_turn_model_response');
  assert.equal(emptyTurn.errors[0], 'Model response list is empty for turn 0');
  const emptyTurnDetails = emptyTurn.details as Record<string, unknown>;
  assert.equal(asValue<Array<{ ground_truth: string[] }>>(emptyTurnDetails.executionResult)[0]!
    .ground_truth[0], 'None');

  const stateMismatch = evaluateBfclMultiTurn(entry({
    groundTruth: [["mkdir('a')"]],
    modelResults: [[["mkdir('b')"]]],
  }));
  assert.equal(stateMismatch.errorType, 'multi_turn:instance_state_mismatch');
  assert.equal(stateMismatch.errors[0],
    'Model instance for GorillaFileSystem does not match the state with ground truth instance.');
  const stateMismatchDetails = stateMismatch.details as Record<string, unknown>;
  assert.ok(asValue<{ root?: unknown }>(stateMismatchDetails.modelInstanceState).root);
  assert.ok(asValue<{ root?: unknown }>(stateMismatchDetails.groundTruthInstanceState).root);
  assert.ok(Array.isArray(stateMismatchDetails.executionResult));

  const responseMismatch = evaluateBfclMultiTurn(entry({
    groundTruth: [["mkdir('a')", 'pwd()']],
    modelResults: [[["mkdir('a')"]]],
  }));
  assert.equal(responseMismatch.errorType, 'multi_turn:execution_response_mismatch');
  assert.equal(responseMismatch.errors[0],
    'Model response execution results so far does not contain all the ground truth response '
    + 'execution results for turn 0.');
  const { details: responseMismatchDetails } = responseMismatch as { details: Record<string, unknown> };
  assert.deepEqual(responseMismatchDetails.missingItems, ['{"current_working_directory": "//"}']);
  assert.deepEqual(responseMismatchDetails.groundTruthResponse,
    ['None', '{"current_working_directory": "//"}']);
  assert.deepEqual(responseMismatchDetails.modelResponse, ['None']);

  // Missing duplicate response occurrences fail even when one copy is present.
  const missingDuplicate = evaluateBfclMultiTurn(entry({
    groundTruth: [['pwd()', 'pwd()']],
    modelResults: [[['pwd()']]],
  }));
  assert.equal(missingDuplicate.errorType, 'multi_turn:execution_response_mismatch');
  assert.deepEqual((missingDuplicate.details as Record<string, unknown>).missingItems,
    ['{"current_working_directory": "//"}']);
});

test('evaluateBfclMultiTurn decodes raw steps with decodeStep callbacks', () => {
  const seen: unknown[] = [];
  const decoded = evaluateBfclMultiTurn(entry({
    modelResults: [['raw-1', 'throw', 'empty', 'raw-2'], ['raw-3']],
    decodeStep(step) {
      seen.push(step);
      if (step === 'throw') throw new Error('decode failed');
      if (step === 'empty') return [];
      if (step === 'raw-1') return ["mkdir('a')"];
      if (step === 'raw-2') return ['pwd()'];
      return ['pwd()'];
    },
  }));
  assert.equal(decoded.valid, true);
  assert.deepEqual(seen, ['raw-1', 'throw', 'empty', 'raw-2', 'raw-3']);
  assert.throws(() => evaluateBfclMultiTurn(entry({
    modelResults: [['raw'], ['raw']],
    decodeStep: () => 'bad',
  })), /decodeStep must return an array/);
  assert.throws(() => evaluateBfclMultiTurn(entry({
    modelResults: [['raw'], ['raw']],
    decodeStep: () => [5],
  })), /call strings/);
  assert.throws(() => evaluateBfclMultiTurn(entry({ modelResults: [null, []] })), /array of steps/);
  assert.throws(() => evaluateBfclMultiTurn(entry({ modelResults: [["mkdir('a')"], []] })),
    /array of call strings/);
  // Steps decoding to empty call lists are skipped before execution.
  const onlyEmpty = evaluateBfclMultiTurn(entry({
    modelResults: [['empty'], ['empty']],
    decodeStep: () => [],
  }));
  assert.equal(onlyEmpty.errorType, 'multi_turn:empty_turn_model_response');
});

test('empty ground-truth turns are skipped by the checker and checked by irrelevance', () => {
  const gap = {
    category: 'multi_turn_miss_func',
    ...filesWorld(),
    groundTruth: [[], ["mkdir('a')"], ['pwd()']],
    modelResults: [[], [["mkdir('a')"]], [['pwd()']]],
  };
  assert.equal(evaluateBfclMultiTurn(gap).valid, true);
  assert.equal(evaluateBfclMultiTurnIrrelevance({
    groundTruth: gap.groundTruth,
    modelResults: [[], [["mkdir('a')"]], [['pwd()']]],
  }).valid, true);

  // A call in the empty turn is still executed for later state checks; the
  // irrelevance checker flags it explicitly.
  const calledInGap = {
    ...gap,
    modelResults: [[['pwd()']], [["mkdir('a')"]], [['pwd()']]],
  };
  assert.equal(evaluateBfclMultiTurn(calledInGap).valid, true);
  const irrelevant = evaluateBfclMultiTurnIrrelevance({
    groundTruth: gap.groundTruth,
    modelResults: calledInGap.modelResults,
  });
  assert.equal(irrelevant.valid, false);
  assert.equal(irrelevant.errorType, 'multi_turn:irrelevance_error:decoder_success');
  assert.equal(irrelevant.errors[0], 'Model outputs valid function calls when it should not for turn 0.');
  assert.deepEqual((irrelevant.details as Record<string, unknown>).modelResponse, [['pwd()']]);

  // A mutating call in the empty turn trips the state check instead.
  const mutated = evaluateBfclMultiTurn({
    ...gap,
    modelResults: [[['touch("x")']], [["mkdir('a')"]], [['pwd()']]],
  });
  assert.equal(mutated.errorType, 'multi_turn:instance_state_mismatch');
  // Mixed empty responses: an empty step list and a single empty call string.
  assert.equal(evaluateBfclMultiTurnIrrelevance({
    groundTruth: [[], []],
    modelResults: [[], [[]]],
  }).valid, true);
  assert.equal(evaluateBfclMultiTurnIrrelevance({
    groundTruth: [[], []],
    modelResults: [[[]], []],
  }).valid, true);
  // Turns missing on the model side are tolerated for the shared prefix.
  assert.equal(evaluateBfclMultiTurnIrrelevance({
    groundTruth: [[], []],
    modelResults: [],
  }).valid, true);
});

test('evaluateBfclMultiTurnIrrelevance validates its input contract', () => {
  for (const bad of [undefined, null, 'x', 5]) {
    assert.throws(() => evaluateBfclMultiTurnIrrelevance(bad), isInput);
  }
  assert.throws(() => evaluateBfclMultiTurnIrrelevance({ groundTruth: 'x', modelResults: [] }), /groundTruth/);
  assert.throws(() => evaluateBfclMultiTurnIrrelevance({ groundTruth: [[]], modelResults: 'x' }), /array/);
  assert.throws(() => evaluateBfclMultiTurnIrrelevance({ groundTruth: [[]], modelResults: [5] }), /array of steps/);
  assert.throws(() => evaluateBfclMultiTurnIrrelevance({
    groundTruth: [[]], modelResults: [['x']],
  }), /call strings/);
  assert.throws(() => evaluateBfclMultiTurnIrrelevance({
    groundTruth: [[]], modelResults: [[[5]]],
  }), /call strings/);
});

test('pyValueEquals and isEmptyExecuteResponse cover Python equality domain', () => {
  assert.equal(pyValueEquals(1, new PyFloat(1)), true);
  assert.equal(pyValueEquals(true, 1), true);
  assert.equal(pyValueEquals(false, 0), true);
  assert.equal(pyValueEquals(false, '0'), false);
  assert.equal(pyValueEquals(1, '1'), false);
  assert.equal(pyValueEquals(new PyFloat(1.5), 1.5), true);
  assert.equal(pyValueEquals(new PyFloat(1.5), 1.6), false);
  assert.equal(pyValueEquals(null, undefined), true);
  assert.equal(pyValueEquals(null, 0), false);
  assert.equal(pyValueEquals('a', 'a'), true);
  assert.equal(pyValueEquals('a', 'b'), false);
  assert.equal(pyValueEquals(new PyRaw('x'), new PyRaw('x')), true);
  assert.equal(pyValueEquals(new PyRaw('x'), new PyRaw('y')), false);
  assert.equal(pyValueEquals(new PyRaw('x'), 'x'), false);
  assert.equal(pyValueEquals([1, [2, new PyFloat(3.0)]], [new PyFloat(1.0), [2, 3]]), true);
  assert.equal(pyValueEquals([1], [1, 2]), false);
  assert.equal(pyValueEquals([1], [2]), false);
  assert.equal(pyValueEquals([1], 'x'), false);
  assert.equal(pyValueEquals(new Set([1, 'a']), new Set(['a', new PyFloat(1.0)])), true);
  assert.equal(pyValueEquals(new Set([1]), new Set([1, 2])), false);
  assert.equal(pyValueEquals(new Set([1]), new Set([2])), false);
  assert.equal(pyValueEquals(new Set([1]), [1]), false);
  assert.equal(pyValueEquals(new Map([['a', 1], ['b', 2]]), { a: 1, b: 2 }), true);
  assert.equal(pyValueEquals(
    new Map<unknown, unknown>([[1, 'x'], [2, 'y']]),
    new Map<unknown, unknown>([[2, 'y'], [true, 'x']]),
  ), true);
  assert.equal(pyValueEquals(new Map([['a', 1]]), new Map([['a', 2]])), false);
  assert.equal(pyValueEquals(new Map([['a', 1]]), new Map([['b', 1]])), false);
  assert.equal(pyValueEquals(new Map([['a', 1]]), new Map([['a', 1], ['b', 2]])), false);
  assert.equal(pyValueEquals({ a: 1 }, 'x'), false);
  assert.equal(pyValueEquals('x', new Map([['a', 1]])), false);
  assert.equal(pyValueEquals(3n, 3n), true);
  assert.equal(pyValueEquals(3n, 3), false);
  assert.equal(pyValueEquals([], null), false);
  assert.equal(pyValueEquals(undefined, {}), false);
  assert.equal(pyValueEquals(null, null), true);
  assert.equal(pyValueEquals(undefined, undefined), true);
  assert.equal(pyValueEquals(new Map(), 3n), false);
  assert.equal(pyValueEquals(3n, new Map()), false);

  assert.equal(isEmptyExecuteResponse([]), true);
  assert.equal(isEmptyExecuteResponse(['']), true);
  assert.equal(isEmptyExecuteResponse([[]]), true);
  assert.equal(isEmptyExecuteResponse(['x']), false);
  assert.equal(isEmptyExecuteResponse([['x']]), false);
  assert.equal(isEmptyExecuteResponse(['', '']), false);
  for (const bad of [undefined, null, 'x', {}, 5]) {
    assert.throws(() => isEmptyExecuteResponse(bad), isInput);
  }
});

test('long-context categories load long-context scenarios for both worlds', () => {
  const long = evaluateBfclMultiTurn(entry({
    category: 'multi_turn_long_context',
    ...filesWorld(true),
    groundTruth: [["ls(a=False)"]],
    modelResults: [[["ls(a=False)"]]],
  }));
  assert.equal(long.valid, true);
  const listMatch = evaluateBfclMultiTurn(entry({
    category: 'multi_turn_long_context',
    ...filesWorld(true),
    groundTruth: [["cat('note.txt')"]],
    modelResults: [[["cat('note.txt')"]]],
  }));
  assert.equal(listMatch.valid, true);
  const noLongContext = evaluateBfclMultiTurn(entry({
    category: 'multi_turn_base',
    ...filesWorld(true),
    groundTruth: [["cat('note.txt')"]],
    modelResults: [[["cat('note.txt')"]]],
  }));
  assert.equal(noLongContext.valid, true, 'longContext flag comes from the category, not the fixture');
});

test('evaluateBfclMultiTurn defaults initialConfig and accepts empty turns', () => {
  const minimal = {
    category: 'multi_turn_base',
    involvedClasses: ['GorillaFileSystem'],
    groundTruth: [[]],
    modelResults: [[]],
  };
  assert.equal(evaluateBfclMultiTurn(minimal).valid, true);
});
