import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFCL_LITERAL_ARGS_MODES, BFCL_LITERAL_ARG_HINTS, BFCL_LITERAL_ARG_LANGUAGES, applyBfclLiteralArgs, runBfclArm,
} from '../dist/index.js';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS } = __skills;

const isCode = (code: string) => (error: unknown): boolean =>
  (error as { code?: string }).code === code;

const javaFunction = (): Record<string, unknown> => ({
  name: 'SQLCompletionAnalyzer.makeProposalsFromObject',
  description: 'Generates SQL completion proposals.',
  parameters: {
    type: 'dict',
    properties: {
      useShortName: { type: 'boolean', description: 'Prefer short names.' },
      ids: { type: 'ArrayList', items: { type: 'long' }, description: 'Identifiers.' },
      nested: { type: 'HashMap', description: 'Extra parameters.' },
    },
    required: ['useShortName'],
  },
});

const javaItem = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  category: 'simple_java',
  messages: [{ role: 'user', content: 'Generate proposals with short names.' }],
  functions: [javaFunction()],
  groundTruth: [{ 'SQLCompletionAnalyzer.makeProposalsFromObject': { useShortName: [true] } }],
  ...extra,
});

/** A client that records every request it receives and answers from a script. */
function scriptedClient(replies: unknown[][]): {
  call: (request: unknown) => Promise<unknown>;
  stats: () => Record<string, number>;
  requests: Array<{ messages: unknown[]; tools: unknown[] }>;
} {
  const requests: Array<{ messages: unknown[]; tools: unknown[] }> = [];
  let index = 0;
  return {
    requests,
    call: async (request: unknown) => {
      const typed = request as { messages: unknown[]; tools: unknown[] };
      requests.push({ messages: typed.messages, tools: typed.tools });
      const calls = replies[index] ?? [];
      index += 1;
      return { calls };
    },
    stats: () => ({ requests: index }),
  };
}

test('literal-argument mode table is closed and names both source-literal languages', () => {
  assert.deepEqual([...BFCL_LITERAL_ARGS_MODES], ['off', 'string']);
  assert.deepEqual({ ...BFCL_LITERAL_ARG_LANGUAGES }, { simple_java: 'java', simple_javascript: 'javascript' });
  assert.match(BFCL_LITERAL_ARG_HINTS.java, /Java literal/);
  assert.match(BFCL_LITERAL_ARG_HINTS.javascript, /JavaScript literal/);
  assert.match(BFCL_LITERAL_ARG_HINTS.java, /new int\[\]\{1, 2\}/);
  assert.match(BFCL_LITERAL_ARG_HINTS.javascript, /\[1, 2\]/);
});

test('applyBfclLiteralArgs leaves non-target inputs untouched', () => {
  const functions = [javaFunction()];
  assert.equal(applyBfclLiteralArgs(functions, 'simple_java', 'off'), functions);
  assert.equal(applyBfclLiteralArgs(functions, 'simple_python', 'string'), functions);
  assert.equal(applyBfclLiteralArgs(functions, 'multiple', 'string'), functions);
  assert.equal(applyBfclLiteralArgs('not-an-array', 'simple_java', 'string'), 'not-an-array');
  assert.equal(applyBfclLiteralArgs(functions, 7, 'string'), functions);
  assert.equal(applyBfclLiteralArgs(functions, 'unknown_category', 'string'), functions);
});

test('applyBfclLiteralArgs rewrites java parameters to strings without mutating the dataset row', () => {
  const functions = [javaFunction()];
  const rewritten = applyBfclLiteralArgs(functions, 'simple_java', 'string') as Array<Record<string, unknown>>;
  const parameters = rewritten[0]!.parameters as { type: string; properties: Record<string, Record<string, unknown>> };
  assert.equal(parameters.type, 'dict');
  assert.deepEqual(parameters.properties.useShortName, { type: 'string', description: 'Prefer short names.' });
  assert.deepEqual(parameters.properties.ids, {
    type: 'string', items: { type: 'string' }, description: 'Identifiers.',
  });
  assert.equal(parameters.properties.nested!.type, 'string');
  assert.ok(String(rewritten[0]!.description).startsWith('Generates SQL completion proposals.'));
  assert.ok(String(rewritten[0]!.description).endsWith(BFCL_LITERAL_ARG_HINTS.java));
  assert.equal(Object.isFrozen(rewritten[0]), true);
  assert.equal(Object.isFrozen(parameters.properties), true);
  // The source row stays byte-for-byte comparable to the dataset.
  const source = functions[0] as { description: string; parameters: { properties: Record<string, Record<string, unknown>> } };
  assert.equal(source.description, 'Generates SQL completion proposals.');
  assert.equal(source.parameters.properties.useShortName!.type, 'boolean');
  assert.equal(source.parameters.properties.ids!.type, 'ArrayList');
});

test('applyBfclLiteralArgs uses the JavaScript hint and tolerates non-object entries', () => {
  const jsFunction = {
    name: 'math.score',
    description: 'Scores a list.',
    parameters: { type: 'dict', properties: { weights: { type: 'array', items: { type: 'float' } } }, required: ['weights'] },
  };
  const rewritten = applyBfclLiteralArgs(['stray', jsFunction], 'simple_javascript', 'string') as unknown[];
  assert.equal(rewritten[0], 'stray');
  const entry = rewritten[1] as { description: string; parameters: { properties: Record<string, Record<string, unknown>> } };
  assert.ok(entry.description.endsWith(BFCL_LITERAL_ARG_HINTS.javascript));
  assert.deepEqual(entry.parameters.properties.weights, {
    type: 'string', items: { type: 'string' },
  });
  // A descriptor without parameters keeps its shape and only gains the hint.
  const bare = applyBfclLiteralArgs(
    [{ name: 'x', description: 'No parameters.' }], 'simple_java', 'string',
  ) as Array<Record<string, unknown>>;
  assert.equal(bare[0]!.parameters, undefined);
  assert.equal(bare[0]!.description, `No parameters.${BFCL_LITERAL_ARG_HINTS.java}`);
});

test('runBfclArm sends the rewritten schema only when literalArgs is string and records the mode', async () => {
  const toolCall = { id: 'call_1', name: 'SQLCompletionAnalyzer.makeProposalsFromObject', arguments: '{"useShortName":"true"}' };

  const offClient = scriptedClient([[toolCall]]);
  const offReport = await runBfclArm({ client: offClient, items: [javaItem('a')] });
  const offTools = offClient.requests[0]!.tools[0] as { parameters: { properties: Record<string, Record<string, unknown>> } };
  assert.equal(offTools.parameters.properties.useShortName!.type, 'boolean');
  assert.equal(offReport.literalArgs, 'off');

  const onClient = scriptedClient([[toolCall]]);
  const onReport = await runBfclArm({ client: onClient, items: [javaItem('a')], literalArgs: 'string' });
  const onTools = onClient.requests[0]!.tools[0] as {
    description: string;
    parameters: { properties: Record<string, Record<string, unknown>> };
  };
  assert.equal(onTools.parameters.properties.useShortName!.type, 'string');
  assert.equal(onTools.parameters.properties.ids!.type, 'string');
  assert.ok(onTools.description.endsWith(BFCL_LITERAL_ARG_HINTS.java));
  assert.equal(onReport.literalArgs, 'string');
  assert.equal(onReport.categories.simple_java!.attempted, 1);

  // The abstention review turn reuses the same rewritten tools.
  const reviewClient = scriptedClient([[], [toolCall]]);
  const reviewReport = await runBfclArm({
    client: reviewClient, items: [javaItem('b')], literalArgs: 'string', abstentionReview: true,
  });
  assert.equal(reviewClient.requests.length, 2);
  const reviewTools = reviewClient.requests[1]!.tools[0] as { parameters: { properties: Record<string, Record<string, unknown>> } };
  assert.equal(reviewTools.parameters.properties.useShortName!.type, 'string');
  assert.equal(reviewReport.reviewed, 1);

  // The schema repair turn also reuses them.
  const repairClient = scriptedClient([[{ id: 'c1', name: 'unknown.fn', arguments: '{}' }], [toolCall]]);
  const repairReport = await runBfclArm({
    client: repairClient, items: [javaItem('c')], literalArgs: 'string', schemaRepair: true,
  });
  assert.equal(repairClient.requests.length, 2);
  const repairTools = repairClient.requests[1]!.tools[0] as { parameters: { properties: Record<string, Record<string, unknown>> } };
  assert.equal(repairTools.parameters.properties.useShortName!.type, 'string');
  assert.equal(repairReport.repaired, 1);
});

test('runBfclArm rejects an unknown literalArgs mode before any request', async () => {
  const client = scriptedClient([]);
  for (const literalArgs of ['STRINGS', 'literal', 1, null, {}]) {
    await assert.rejects(
      runBfclArm({ client, items: [javaItem('a')], literalArgs }),
      isCode(API_SKILL_ERRORS.INPUT),
    );
  }
  assert.equal(client.requests.length, 0);
});

test('applyBfclLiteralArgs covers every schema shape it can meet in a dataset row', () => {
  const functions = [
    {
      name: 'shapes.union',
      description: 7,
      parameters: {
        type: 'dict',
        properties: {
          choice: { anyOf: [{ type: 'String' }, { type: 'integer' }] },
          either: { oneOf: [{ type: 'boolean' }] },
          both: { allOf: [{ type: 'HashMap' }] },
          listOfObjects: { type: 'Array', items: { type: 'HashMap', properties: { key: { type: 'String' } } } },
          opaque: 5,
          meta: { type: 'object', extra: ['a', { b: 1 }] },
        },
        required: ['choice'],
        extra: true,
      },
    },
    { name: 'shapes.plain', description: 'No patterns.', parameters: { type: 'object' } },
  ];
  const rewritten = applyBfclLiteralArgs(functions, 'simple_java', 'string') as Array<Record<string, unknown>>;
  const first = rewritten[0]!;
  // A non-string description is left as-is; the properties still become strings.
  assert.equal(first.description, 7);
  const parameters = first.parameters as {
    type: string; required: string[]; extra: boolean; properties: Record<string, Record<string, unknown>>;
  };
  assert.equal(parameters.type, 'dict');
  assert.deepEqual(parameters.required, ['choice']);
  assert.equal(parameters.extra, true);
  assert.deepEqual(parameters.properties.choice, {
    anyOf: [{ type: 'string' }, { type: 'string' }],
  });
  assert.deepEqual(parameters.properties.either, { oneOf: [{ type: 'string' }] });
  assert.deepEqual(parameters.properties.both, { allOf: [{ type: 'string' }] });
  assert.deepEqual(parameters.properties.listOfObjects, {
    type: 'string', items: { type: 'string', properties: { key: { type: 'string' } } },
  });
  assert.equal(parameters.properties.opaque, 5);
  assert.deepEqual(parameters.properties.meta, { type: 'string', extra: ['a', { b: 1 }] });
  // A schema without properties is copied through untouched.
  const second = rewritten[1] as { parameters: Record<string, unknown> };
  assert.deepEqual(second.parameters, { type: 'object' });
});
