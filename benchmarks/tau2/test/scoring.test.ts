import test from 'node:test';
import assert from 'node:assert/strict';
import {
  actionMatchesCall, communicateInfoCommunicated, scoreTau2Episode,
} from '../dist/index.js';
import type { Tau2Task, Tau2ToolCallRecord } from '../dist/index.js';

const call = (name: string, args: Record<string, unknown>): Tau2ToolCallRecord => ({
  name, arguments: args, ok: true, error: null,
});

const task = (overrides: Partial<Tau2Task['criteria']> = {}): Tau2Task => ({
  id: 't1',
  domain: 'airline',
  persona: null,
  reasonForCall: 'help',
  knownInfo: null,
  unknownInfo: null,
  taskInstructions: null,
  criteria: {
    actions: [{ name: 'cancel_reservation', arguments: { reservation_id: 'R1' }, compareArgs: null }],
    communicateInfo: ['25 dollar fee'],
    nlAssertions: [],
    rewardBasis: ['DB', 'COMMUNICATE'],
    ...overrides,
  },
});

test('actionMatchesCall mirrors compare_args subset equality', () => {
  const action = { name: 'cancel_reservation', arguments: { reservation_id: 'R1' }, compareArgs: null };
  assert.equal(actionMatchesCall(action, { name: 'cancel_reservation', arguments: { reservation_id: 'R1' } }), true);
  assert.equal(actionMatchesCall(action, { name: 'other', arguments: { reservation_id: 'R1' } }), false);
  assert.equal(actionMatchesCall(action, { name: 'cancel_reservation', arguments: { reservation_id: 'R2' } }), false);
  assert.equal(actionMatchesCall(action, {
    name: 'cancel_reservation', arguments: { reservation_id: 'R1', reason: 'x' },
  }), false);
  assert.equal(actionMatchesCall({ ...action, compareArgs: ['reservation_id'] }, {
    name: 'cancel_reservation', arguments: { reservation_id: 'R1', reason: 'x' },
  }), true);
  assert.equal(actionMatchesCall({ ...action, compareArgs: [] }, {
    name: 'cancel_reservation', arguments: { reservation_id: 'anything' },
  }), true);
  assert.equal(actionMatchesCall({
    name: 'update', arguments: { passengers: [{ first_name: 'A', last_name: 'B' }] }, compareArgs: null,
  }, {
    name: 'update', arguments: { passengers: [{ first_name: 'A', last_name: 'B' }] },
  }), true);
  assert.equal(actionMatchesCall({
    name: 'update', arguments: { passengers: [{ first_name: 'A', last_name: 'B' }] }, compareArgs: null,
  }, {
    name: 'update', arguments: { passengers: [{ first_name: 'A', last_name: 'C' }] },
  }), false);
  assert.equal(actionMatchesCall({
    name: 'update', arguments: { passengers: [{ first_name: 'A' }] }, compareArgs: null,
  }, {
    name: 'update', arguments: { passengers: [{ first_name: 'A' }, { first_name: 'B' }] },
  }), false);
  assert.equal(actionMatchesCall({
    name: 'update', arguments: { meta: { a: 1, b: 2 } }, compareArgs: null,
  }, {
    name: 'update', arguments: { meta: { b: 2, a: 1 } },
  }), true);
  assert.equal(actionMatchesCall({
    name: 'update', arguments: { meta: { a: 1, b: 2 } }, compareArgs: null,
  }, {
    name: 'update', arguments: { meta: { a: 1 } },
  }), false);
});

test('communicate_info is matched case-insensitively with message commas removed', () => {
  assert.equal(communicateInfoCommunicated('25 dollar fee', 'There is a 25 dollar fee.'), true);
  assert.equal(communicateInfoCommunicated('25 dollar fee', 'THERE IS A $25 DOLLAR FEE'), true);
  assert.equal(communicateInfoCommunicated('1628', 'Your new total is 1,628 dollars.'), true);
  assert.equal(communicateInfoCommunicated('25 dollar fee', 'no charge applies'), false);
});

test('scoreTau2Episode multiplies the reward basis components', () => {
  const passing = scoreTau2Episode({
    task: task(),
    calls: [call('get_user_details', { user_id: 'alice_1' }), call('cancel_reservation', { reservation_id: 'R1' })],
    agentMessages: ['Your cancellation is done and a 25 dollar fee applies.'],
    targetDigest: 'abc',
    finalDigest: 'abc',
  });
  assert.equal(passing.reward, 1);
  assert.equal(passing.dbMatch, true);
  assert.equal(passing.actionReward, 1);
  assert.equal(passing.communicateReward, 1);
  assert.deepEqual(passing.unjudgedBasis, []);
  assert.equal(passing.actionChecks[0]!.matched, true);

  const dbOnly = scoreTau2Episode({
    task: task(),
    calls: [call('cancel_reservation', { reservation_id: 'R1' })],
    agentMessages: ['Your cancellation is done and a 25 dollar fee applies.'],
    targetDigest: 'abc',
    finalDigest: 'different',
  });
  assert.equal(dbOnly.reward, 0);
  assert.equal(dbOnly.dbMatch, false);
  assert.equal(dbOnly.actionReward, 1);
  assert.equal(dbOnly.communicateReward, 1);

  const missingCommunication = scoreTau2Episode({
    task: task(),
    calls: [call('cancel_reservation', { reservation_id: 'R1' })],
    agentMessages: ['Your cancellation is done.'],
    targetDigest: 'abc',
    finalDigest: 'abc',
  });
  assert.equal(missingCommunication.reward, 0);
  assert.equal(missingCommunication.communicateReward, 0);
  assert.deepEqual(missingCommunication.communicateChecks, [{ info: '25 dollar fee', met: false }]);

  const actionBasis = scoreTau2Episode({
    task: task({ actions: [{ name: 'cancel_reservation', arguments: { reservation_id: 'R1' }, compareArgs: null }], rewardBasis: ['DB', 'ACTION'] }),
    calls: [],
    agentMessages: ['Your cancellation is done and a 25 dollar fee applies.'],
    targetDigest: 'abc',
    finalDigest: 'abc',
  });
  assert.equal(actionBasis.reward, 0);
  assert.equal(actionBasis.actionReward, 0);
  assert.equal(actionBasis.actionChecks[0]!.matched, false);

  const actionOnly = scoreTau2Episode({
    task: task({ rewardBasis: ['ACTION'] }),
    calls: [call('cancel_reservation', { reservation_id: 'R1' })],
    agentMessages: [],
    targetDigest: 'a',
    finalDigest: 'b',
  });
  assert.equal(actionOnly.reward, 1);
  assert.equal(actionOnly.dbMatch, false);
});

test('scoreTau2Episode treats empty criteria as satisfied and LLM-judged basis as unjudged', () => {
  const empty = scoreTau2Episode({
    task: task({ actions: [], communicateInfo: [], rewardBasis: [] }),
    calls: [],
    agentMessages: [],
    targetDigest: 'x',
    finalDigest: 'x',
  });
  assert.equal(empty.actionReward, 1);
  assert.equal(empty.communicateReward, 1);
  assert.equal(empty.reward, 1);
  assert.deepEqual(empty.actionChecks, []);

  const nl = scoreTau2Episode({
    task: task({ rewardBasis: ['DB', 'NL_ASSERTION'] }),
    calls: [call('cancel_reservation', { reservation_id: 'R1' })],
    agentMessages: ['a 25 dollar fee'],
    targetDigest: 'x',
    finalDigest: 'x',
  });
  assert.equal(nl.reward, null);
  assert.deepEqual(nl.unjudgedBasis, ['NL_ASSERTION']);

  const envAssertion = scoreTau2Episode({
    task: task({ rewardBasis: ['ENV_ASSERTION', 'DB', 'NL_ASSERTION'] }),
    calls: [],
    agentMessages: [],
    targetDigest: 'x',
    finalDigest: 'x',
  });
  assert.equal(envAssertion.reward, null);
  assert.deepEqual(envAssertion.unjudgedBasis, ['ENV_ASSERTION', 'NL_ASSERTION']);
});
