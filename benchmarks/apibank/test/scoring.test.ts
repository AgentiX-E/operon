import test from 'node:test';
import assert from 'node:assert/strict';
import { apiBankCallMatches, scoreApiBankDialogue } from '../dist/index.js';
import type { ApiBankApiResponse, ApiBankCallRecord, ApiBankDialogue, ApiBankGoldCall } from '../dist/index.js';

const gold = (apiName: string, params: Record<string, unknown>, output: unknown, exception: string | null = null): ApiBankGoldCall => ({
  apiName,
  params,
  result: { api_name: apiName, input: params, output, exception },
});

const call = (apiName: string, params: Record<string, unknown>, output: unknown, exception: string | null = null): ApiBankCallRecord => ({
  apiName,
  params,
  response: { api_name: apiName, input: params, output, exception },
});

test('strict API families compare the whole envelope', () => {
  const target = gold('GetUserToken', { username: 'u', password: 'p' }, { token: 't' });
  assert.equal(apiBankCallMatches(call('GetUserToken', { username: 'u', password: 'p' }, { token: 't' }), target), true);
  assert.equal(apiBankCallMatches(call('GetUserToken', { username: 'u', password: 'x' }, { token: 't' }), target), false);
  assert.equal(apiBankCallMatches(call('GetUserToken', { username: 'u', password: 'p' }, { token: 'other' }), target), false);
  assert.equal(apiBankCallMatches(call('GetUserToken', { username: 'u', password: 'p' }, null, 'boom'), target), false);
  assert.equal(apiBankCallMatches(call('QueryAlarm', { token: 't', time: 'x' }, 'y'), gold('QueryAlarm', { token: 't', time: 'x' }, 'y')), true);
  assert.equal(apiBankCallMatches(call('AddAlarm', { token: 't', time: 'x' }, 'success'), gold('AddAlarm', { token: 't', time: 'x' }, 'success')), true);
  assert.equal(apiBankCallMatches(call('DeleteAlarm', { token: 't', time: 'x' }, 'success'), gold('DeleteAlarm', { token: 't', time: 'x' }, 'success')), true);
  assert.equal(apiBankCallMatches(call('GetToday', {}, '2023-03-31'), target), false);
});

test('GetToday checks the upstream non-null output rule', () => {
  const target: ApiBankGoldCall = {
    apiName: 'GetToday',
    params: {},
    result: { api_name: 'GetToday', input: null, output: '2023-03-31', exception: null },
  };
  const withInput = { api_name: 'GetToday', input: {}, output: '2023-03-31', exception: null } as ApiBankApiResponse;
  const nullOutput = { api_name: 'GetToday', input: null, output: null, exception: null } as ApiBankApiResponse;
  const failing = { api_name: 'GetToday', input: null, output: '2023-03-31', exception: 'x' } as ApiBankApiResponse;
  const good = { apiName: 'GetToday', params: {}, response: { api_name: 'GetToday', input: null, output: '2023-03-31', exception: null } } as ApiBankCallRecord;
  assert.equal(apiBankCallMatches(good, target), true);
  assert.equal(apiBankCallMatches({ apiName: 'GetToday', params: {}, response: { ...withInput, input: {} } }, target), false);
  assert.equal(apiBankCallMatches({ apiName: 'GetToday', params: {}, response: nullOutput }, target), false);
  assert.equal(apiBankCallMatches({ apiName: 'GetToday', params: {}, response: failing }, target), false);
});

test('Calculator ignores spaces and checks formula, output and exception', () => {
  const target = gold('Calculator', { formula: '(1 + 2) * 3' }, 9);
  assert.equal(apiBankCallMatches(call('Calculator', { formula: '(1+2)*3' }, 9), target), true);
  assert.equal(apiBankCallMatches(call('Calculator', { formula: '1+2' }, 9), target), false);
  assert.equal(apiBankCallMatches(call('Calculator', { formula: '(1+2)*3' }, 8), target), false);
  assert.equal(apiBankCallMatches(call('Calculator', { formula: '(1+2)*3' }, null, 'err'), target), false);
  assert.equal(apiBankCallMatches({ apiName: 'Calculator', params: {}, response: { api_name: 'Calculator', input: null, output: 9, exception: null } }, target), false);
  assert.equal(apiBankCallMatches({ apiName: 'Calculator', params: {}, response: { api_name: 'Calculator', input: { formula: 4 }, output: 9, exception: null } }, target), false);
});

test('agenda and reminder content use the upstream token Jaccard rule', () => {
  const agenda = gold('AddAgenda',
    { token: 't', content: 'Meeting with John at the office', time: '2023-09-12 14:00:00', location: 'office' },
    'success');
  assert.equal(apiBankCallMatches(call('AddAgenda',
    { token: 't', content: 'Meeting John office with', time: '2023-09-12 14:00:00', location: 'office' }, 'success'), agenda), true);
  assert.equal(apiBankCallMatches(call('AddAgenda',
    { token: 't', content: 'Dinner with friends', time: '2023-09-12 14:00:00', location: 'office' }, 'success'), agenda), false);
  assert.equal(apiBankCallMatches(call('AddAgenda',
    { token: 't', content: 'Meeting with John at the office', time: '2023-09-13 14:00:00', location: 'office' }, 'success'), agenda), false);
  assert.equal(apiBankCallMatches(call('AddAgenda',
    { token: 't', content: 'Meeting with John at the office', time: '2023-09-12 14:00:00', location: 'home' }, 'success'), agenda), false);
  assert.equal(apiBankCallMatches(call('AddAgenda',
    { token: 't', content: 'Meeting with John at the office', time: '2023-09-12 14:00:00', location: 'office' }, 'failed'), agenda), false);
  assert.equal(apiBankCallMatches({ apiName: 'AddAgenda', params: {}, response: { api_name: 'AddAgenda', input: null, output: 'success', exception: null } }, agenda), false);

  const query = gold('QueryAgenda',
    { token: 't', content: 'Meeting with client', time: '2023-03-18 10:00:00', location: '123 Main St' },
    { username: 'JohnDoe', content: 'Meeting with client', time: '2023-03-18 10:00:00', location: '123 Main St' });
  assert.equal(apiBankCallMatches(call('QueryAgenda',
    { token: 't', content: 'Meeting with client', time: '2023-03-18 10:00:00', location: '123 Main St' },
    { username: 'JohnDoe', content: 'Meeting with client', time: '2023-03-18 10:00:00', location: '123 Main St' }), query), true);

  const reminder = gold('AddReminder', { token: 't', content: 'Pay rent', time: '2023-05-02 09:00:00' }, 'success');
  assert.equal(apiBankCallMatches(call('AddReminder',
    { token: 't', content: 'PAY RENT', time: '2023-05-02 09:00:00' }, 'success'), reminder), true);
  assert.equal(apiBankCallMatches(call('AddReminder',
    { token: 't', content: 'Buy milk', time: '2023-05-02 09:00:00' }, 'success'), reminder), false);
  assert.equal(apiBankCallMatches(call('AddReminder',
    { token: 't', content: 'Pay rent', time: '2023-05-03 09:00:00' }, 'success'), reminder), false);
  assert.equal(apiBankCallMatches(call('QueryReminder',
    { token: 't', content: 'Pay rent', time: '2023-05-02 09:00:00' }, 'not success'), reminder), false);
  const queryReminder = gold('QueryReminder',
    { token: 't', content: 'Call mom', time: '2023-03-16 14:30:00' },
    { username: 'JohnDoe', content: 'Call mom', time: '2023-03-16 14:30:00' });
  assert.equal(apiBankCallMatches(call('QueryReminder',
    { token: 't', content: 'call MOM', time: '2023-03-16 14:30:00' },
    { username: 'JohnDoe', content: 'Call mom', time: '2023-03-16 14:30:00' }), queryReminder), true);
});

test('delete calls follow the success-time rule with an envelope fallback', () => {
  const target = gold('DeleteAgenda',
    { token: 't', content: 'Meeting', time: '2023-03-18 10:00:00', location: 'x' }, 'success');
  assert.equal(apiBankCallMatches(call('DeleteAgenda',
    { token: 't', content: 'Meeting', time: '2023-03-18 10:00:00', location: 'x' }, 'success'), target), true);
  assert.equal(apiBankCallMatches(call('DeleteAgenda',
    { token: 't', content: 'Meeting', time: '2023-03-19 10:00:00', location: 'x' }, 'success'), target), false);
  const failingGold = gold('DeleteReminder',
    { token: 't', content: 'X', time: '2023-03-18 10:00:00' }, null, 'no reminder');
  assert.equal(apiBankCallMatches(call('DeleteReminder',
    { token: 't', content: 'X', time: '2023-03-18 10:00:00' }, null, 'no reminder'), failingGold), true);
  assert.equal(apiBankCallMatches(call('DeleteReminder',
    { token: 't', content: 'X', time: '2023-03-18 10:00:00' }, null, 'other'), failingGold), false);
  const reminder = gold('DeleteReminder', { token: 't', content: 'Pay', time: '2023-05-02 09:00:00' }, 'success');
  assert.equal(apiBankCallMatches(call('DeleteReminder',
    { token: 't', content: 'Pay', time: '2023-05-02 09:00:00' }, 'success'), reminder), true);
});

test('unknown APIs fall back to strict comparison and names must match', () => {
  const target = gold('CustomApi', { a: [1, { b: true }] }, { ok: [1, 2] });
  assert.equal(apiBankCallMatches(call('CustomApi', { a: [1, { b: true }] }, { ok: [1, 2] }), target), true);
  assert.equal(apiBankCallMatches(call('CustomApi', { a: [1, { b: false }] }, { ok: [1, 2] }), target), false);
  assert.equal(apiBankCallMatches(call('CustomApi', { a: [1, { b: true }] }, { ok: [1, 3] }), target), false);
  assert.equal(apiBankCallMatches(call('CustomApi', { a: [1, { b: true }] }, { ok: [1, 2], extra: 1 }), target), false);
  assert.equal(apiBankCallMatches(call('OtherApi', { a: [1, { b: true }] }, { ok: [1, 2] }), target), false);
});

const dialogueOf = (calls: readonly ApiBankGoldCall[]): ApiBankDialogue => ({
  id: 'd',
  fileName: 'd-level-1-1.jsonl',
  level: 1,
  turns: Object.freeze([
    { role: 'user' as const, text: 'hi' },
    ...calls.map((entry) => ({ role: 'api' as const, call: entry })),
  ]),
  goldCalls: calls,
});

test('dialogue scoring matches gold calls in order and counts extras', () => {
  const goldOne = gold('GetToday', {}, '2023-03-31');
  const goldTwo = gold('GetUserToken', { username: 'u', password: 'p' }, { token: 't' });
  const goldThree = gold('Calculator', { formula: '1+1' }, 2);
  const dialogue = dialogueOf([goldOne, goldTwo, goldThree]);

  const perfect = scoreApiBankDialogue({
    dialogue,
    calls: [
      { apiName: 'GetToday', params: {}, response: { api_name: 'GetToday', input: null, output: '2023-03-31', exception: null } },
      call('GetUserToken', { username: 'u', password: 'p' }, { token: 't' }),
      call('Calculator', { formula: '1 + 1' }, 2),
    ],
  });
  assert.equal(perfect.matched, true);
  assert.equal(perfect.matchedCalls, 3);
  assert.equal(perfect.expectedCalls, 3);
  assert.equal(perfect.extraCalls, 0);
  assert.deepEqual(perfect.callChecks.map((check) => check.matched), [true, true, true]);

  const withExtra = scoreApiBankDialogue({
    dialogue,
    calls: [
      call('GetUserToken', { username: 'u', password: 'p' }, { token: 't' }),
      { apiName: 'GetToday', params: {}, response: { api_name: 'GetToday', input: null, output: '2023-03-31', exception: null } },
      call('GetUserToken', { username: 'u', password: 'p' }, { token: 't' }),
      call('Calculator', { formula: '1+1' }, 2),
    ],
  });
  assert.equal(withExtra.matched, true);
  assert.equal(withExtra.extraCalls, 1);

  const missingLast = scoreApiBankDialogue({
    dialogue,
    calls: [
      { apiName: 'GetToday', params: {}, response: { api_name: 'GetToday', input: null, output: '2023-03-31', exception: null } },
    ],
  });
  assert.equal(missingLast.matched, false);
  assert.equal(missingLast.matchedCalls, 1);
  assert.equal(missingLast.extraCalls, 0);
  assert.deepEqual(missingLast.callChecks.map((check) => check.matched), [true, false, false]);
  assert.deepEqual(missingLast.callChecks.map((check) => check.apiName), ['GetToday', 'GetUserToken', 'Calculator']);

  const empty = scoreApiBankDialogue({ dialogue: dialogueOf([]), calls: [] });
  assert.equal(empty.matched, false);
  assert.equal(empty.matchedCalls, 0);
});
