import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  TAU2_SOURCE, TAU2_TOOL_CATALOG_SCHEMA, TAU2_TOOL_CATALOG_SHA256,
  parseTau2Db, parseTau2Tasks, parseTau2ToolCatalog, selectTau2Tasks, sha256Hex,
  tau2ToolsSource, verifyDigest, verifyTau2SourceBytes, verifyTau2ToolsFixture,
} from '../dist/index.js';
import type { Tau2Db, Tau2Task } from '../dist/index.js';

const fixturePath = new URL('../fixtures/airline-tools.json', import.meta.url);
const fixtureText = readFileSync(fixturePath, 'utf8');

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'NO_THROW';
};

const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  return 'NO_THROW';
};

const baseTask = (): Record<string, unknown> => ({
  id: 't1',
  user_scenario: {
    persona: null,
    instructions: {
      reason_for_call: 'I need help with my booking.',
      domain: 'airline',
      known_info: 'You are Alice.',
      unknown_info: null,
      task_instructions: null,
    },
  },
  evaluation_criteria: {
    actions: [{ action_id: 'a1', name: 'get_user_details', arguments: { user_id: 'alice_1' }, compare_args: null }],
    communicate_info: ['fee'],
    nl_assertions: null,
    reward_basis: ['DB', 'COMMUNICATE'],
  },
});

const taskWith = (mutate: (task: Record<string, any>) => void): string => {
  const task = baseTask();
  mutate(task);
  return JSON.stringify([task]);
};

const parseError = (text: string): string => codeOf(() => parseTau2Tasks(text));

test('pins are well-formed and the committed fixture verifies', () => {
  assert.equal(TAU2_SOURCE.commit.length, 40);
  for (const [name, pin] of Object.entries(TAU2_SOURCE.files)) {
    assert.match(pin.sha256, /^[0-9a-f]{64}$/, name);
    assert.ok(pin.bytes > 0);
  }
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(Buffer.from('abc')), sha256Hex('abc'));
  assert.equal(verifyDigest('probe', sha256Hex('abc'), 'abc'), sha256Hex('abc'));
  assert.equal(codeOf(() => verifyDigest('probe', '0'.repeat(64), 'abc')), 'E_TAU2_DATASET');
  assert.equal(verifyTau2ToolsFixture(fixtureText), TAU2_TOOL_CATALOG_SHA256);
  assert.equal(verifyTau2ToolsFixture(fixtureText), sha256Hex(fixtureText));
  assert.equal(codeOf(() => verifyTau2ToolsFixture('{}')), 'E_TAU2_DATASET');
  assert.equal(codeOf(() => verifyTau2SourceBytes('policy', 'not the policy')), 'E_TAU2_DATASET');
  assert.match(messageOf(() => verifyTau2SourceBytes('tasks', 'x')), /tau2 tasks \(data\/tau2\/domains\/airline\/tasks\.json\)/);
  assert.equal(tau2ToolsSource().sha256, TAU2_SOURCE.files.toolsSource.sha256);
  assert.equal(tau2ToolsSource().commit, TAU2_SOURCE.commit);
});

test('parseTau2Tasks maps the real task shape and defaults', () => {
  const tasks = parseTau2Tasks(JSON.stringify([baseTask()]));
  assert.equal(tasks.length, 1);
  const task = tasks[0]!;
  assert.equal(task.id, 't1');
  assert.equal(task.domain, 'airline');
  assert.equal(task.persona, null);
  assert.equal(task.reasonForCall, 'I need help with my booking.');
  assert.equal(task.knownInfo, 'You are Alice.');
  assert.equal(task.unknownInfo, null);
  assert.equal(task.taskInstructions, null);
  assert.equal(task.criteria.actions.length, 1);
  assert.equal(task.criteria.actions[0]!.compareArgs, null);
  assert.deepEqual(task.criteria.rewardBasis, ['DB', 'COMMUNICATE']);
  const rich = parseTau2Tasks(taskWith((entry) => {
    entry.user_scenario.persona = 'impatient';
    entry.user_scenario.instructions.task_instructions = 'Ask once.';
    entry.evaluation_criteria.actions = [
      { name: 'get_user_details', arguments: { user_id: 'a' }, compare_args: ['user_id'] },
    ];
    entry.evaluation_criteria.nl_assertions = ['Agent is polite.'];
    entry.evaluation_criteria.reward_basis = ['NL_ASSERTION', 'ACTION'];
  }));
  assert.equal(rich[0]!.persona, 'impatient');
  assert.equal(rich[0]!.taskInstructions, 'Ask once.');
  assert.deepEqual(rich[0]!.criteria.actions[0]!.compareArgs, ['user_id']);
  assert.deepEqual(rich[0]!.criteria.nlAssertions, ['Agent is polite.']);
  assert.deepEqual(rich[0]!.criteria.rewardBasis, ['NL_ASSERTION', 'ACTION']);
  const defaults = parseTau2Tasks(taskWith((entry) => {
    delete entry.evaluation_criteria.reward_basis;
    delete entry.evaluation_criteria.actions;
    delete entry.evaluation_criteria.communicate_info;
    delete entry.evaluation_criteria.nl_assertions;
  }));
  assert.deepEqual(defaults[0]!.criteria.rewardBasis, ['DB', 'COMMUNICATE']);
  assert.deepEqual(defaults[0]!.criteria.actions, []);
  assert.deepEqual(defaults[0]!.criteria.communicateInfo, []);
  assert.deepEqual(defaults[0]!.criteria.nlAssertions, []);
});

test('parseTau2Tasks rejects malformed tasks with E_TAU2_DATASET', () => {
  assert.equal(parseError('{not json'), 'E_TAU2_DATASET');
  assert.equal(parseError('{}'), 'E_TAU2_DATASET');
  assert.equal(parseError('[1]'), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.id = ''; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { delete t.user_scenario; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.user_scenario = []; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.user_scenario.instructions = null; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.user_scenario.instructions.domain = ''; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.user_scenario.instructions.reason_for_call = 5; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.user_scenario.persona = 7; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.user_scenario.instructions.known_info = 7; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.user_scenario.instructions.unknown_info = []; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.user_scenario.instructions.task_instructions = {}; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { delete t.evaluation_criteria; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.actions = 'x'; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.actions = [3]; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.actions[0].name = ''; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.actions[0].arguments = []; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.actions[0].compare_args = 'user_id'; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.actions[0].compare_args = [1]; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.communicate_info = 'fee'; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.communicate_info = [1]; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.nl_assertions = [1]; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.reward_basis = 'DB'; })), 'E_TAU2_DATASET');
  assert.equal(parseError(taskWith((t) => { t.evaluation_criteria.reward_basis = ['NOPE']; })), 'E_TAU2_DATASET');
  const withArgsMissing = parseTau2Tasks(taskWith((t) => { delete t.evaluation_criteria.actions[0].arguments; }));
  assert.deepEqual(withArgsMissing[0]!.criteria.actions[0]!.arguments, {});
});

test('parseTau2Db validates the three top-level maps', () => {
  const db = parseTau2Db(JSON.stringify({ flights: {}, users: {}, reservations: {} }));
  assert.deepEqual(db, { flights: {}, users: {}, reservations: {} } satisfies Tau2Db);
  assert.equal(codeOf(() => parseTau2Db('[]')), 'E_TAU2_DATASET');
  assert.equal(codeOf(() => parseTau2Db('{')), 'E_TAU2_DATASET');
  assert.equal(codeOf(() => parseTau2Db(JSON.stringify({ users: {}, reservations: {} }))), 'E_TAU2_DATASET');
  assert.equal(codeOf(() => parseTau2Db(JSON.stringify({ flights: {}, users: [], reservations: {} }))), 'E_TAU2_DATASET');
  assert.equal(codeOf(() => parseTau2Db(JSON.stringify({ flights: {}, users: {}, reservations: null }))), 'E_TAU2_DATASET');
});

test('parseTau2ToolCatalog accepts the fixture and rejects drift', () => {
  const catalog = parseTau2ToolCatalog(fixtureText);
  assert.equal(catalog.schema, TAU2_TOOL_CATALOG_SCHEMA);
  assert.equal(catalog.domain, 'airline');
  assert.equal(catalog.tools.length, 14);
  const names = catalog.tools.map((tool) => tool.name);
  assert.ok(names.includes('book_reservation'));
  assert.ok(names.includes('get_flight_status'));
  const book = catalog.tools.find((tool) => tool.name === 'book_reservation')!;
  assert.equal(book.toolType, 'WRITE');
  assert.ok(book.parameters.type === 'object');
  const raw = JSON.parse(fixtureText) as Record<string, any>;
  const mutate = (fn: (copy: Record<string, any>) => void): string => {
    const copy = JSON.parse(JSON.stringify(raw)) as Record<string, any>;
    fn(copy);
    return codeOf(() => parseTau2ToolCatalog(JSON.stringify(copy)));
  };
  assert.equal(codeOf(() => parseTau2ToolCatalog('nope')), 'E_TAU2_DATASET');
  assert.equal(codeOf(() => parseTau2ToolCatalog('[]')), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.schema = 'other'; }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.domain = 'retail'; }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.source = null; }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.source.commit = 1; }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.source.commit = '0'.repeat(40); }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.source.sha256 = '0'.repeat(64); }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.tools = []; }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.tools = [1]; }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.tools[0].name = ''; }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.tools[0].toolType = 'THINK'; }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.tools[0].description = 3; }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.tools[0].parameters = 'x'; }), 'E_TAU2_DATASET');
  assert.equal(mutate((c) => { c.tools[1].name = c.tools[0].name; }), 'E_TAU2_DATASET');
});

const taskFixture = (id: string, actions: number, communicate: number): Tau2Task => ({
  id,
  domain: 'airline',
  persona: null,
  reasonForCall: 'help',
  knownInfo: null,
  unknownInfo: null,
  taskInstructions: null,
  criteria: {
    actions: Array.from({ length: actions }, (_, index) => ({
      name: 'get_user_details',
      arguments: { user_id: `u${index}` },
      compareArgs: null,
    })),
    communicateInfo: Array.from({ length: communicate }, () => 'fee'),
    nlAssertions: [],
    rewardBasis: ['DB', 'COMMUNICATE'],
  },
});

test('selectTau2Tasks samples round-robin across strata and honours ids', () => {
  const tasks = [
    taskFixture('a1', 1, 1),
    taskFixture('a2', 1, 0),
    taskFixture('r1', 0, 1),
    taskFixture('r2', 0, 0),
    taskFixture('a3', 2, 0),
  ];
  assert.deepEqual(selectTau2Tasks(tasks, { limit: 6 }).map((task) => task.id), ['a1', 'a2', 'r1', 'r2', 'a3']);
  assert.deepEqual(selectTau2Tasks(tasks, { limit: 2 }).map((task) => task.id), ['a1', 'a2']);
  assert.deepEqual(selectTau2Tasks(tasks).map((task) => task.id), ['a1', 'a2', 'r1', 'r2', 'a3']);
  assert.deepEqual(selectTau2Tasks(tasks, { limit: 2, ids: ['r1', 'a3'] }).map((task) => task.id), ['r1', 'a3']);
  assert.equal(codeOf(() => selectTau2Tasks(tasks, { limit: 0 })), 'E_TAU2_INPUT');
  assert.equal(codeOf(() => selectTau2Tasks(tasks, { limit: 1.5 })), 'E_TAU2_INPUT');
  assert.equal(codeOf(() => selectTau2Tasks(tasks, { ids: [], limit: 3 })), 'E_TAU2_INPUT');
  assert.equal(codeOf(() => selectTau2Tasks(tasks, { ids: ['a1', 'a2', 'a3'], limit: 2 })), 'E_TAU2_INPUT');
  assert.equal(codeOf(() => selectTau2Tasks(tasks, { ids: ['missing'], limit: 2 })), 'E_TAU2_INPUT');
  assert.deepEqual(selectTau2Tasks([], { limit: 3 }), []);
});
