import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APIBANK_SLICE_API_NAMES, createApiBankEnv, evaluateApiBankFormula, loadApiBankState,
  parseApiBankDateTime,
} from '../dist/index.js';
import type { ApiBankState } from '../dist/index.js';

const initialState = (): ApiBankState => ({
  account: {
    JohnDoe: { password: 'pass123', token: 'token_john', email: 'john@example.com' },
    JaneSmith: { password: 'password', token: 'token_jane' },
  },
  agenda: {
    1: { username: 'JohnDoe', content: 'Meeting with client', time: '2023-03-18 10:00:00', location: '123 Main St' },
  },
  alarm: {
    1: { username: 'JohnDoe', time: '2023-03-16 07:00:00' },
  },
  reminder: {
    1: { username: 'JohnDoe', content: 'Call mom', time: '2023-03-16 14:30:00' },
  },
});

const token = 'token_john';

test('the slice exposes the twelve upstream APIs', () => {
  assert.equal(APIBANK_SLICE_API_NAMES.length, 12);
  assert.ok(APIBANK_SLICE_API_NAMES.includes('GetUserToken'));
  assert.ok(!APIBANK_SLICE_API_NAMES.includes('CheckToken'));
});

test('datetime validation matches the upstream format', () => {
  assert.equal(parseApiBankDateTime('2023-03-18 10:00:00'), '2023-03-18 10:00:00');
  assert.throws(() => parseApiBankDateTime('2023-03-18'), /does not match format/);
  assert.throws(() => parseApiBankDateTime('2023-02-30 10:00:00'), /does not match format/);
  assert.throws(() => parseApiBankDateTime('2023-13-01 10:00:00'), /does not match format/);
  assert.throws(() => parseApiBankDateTime(20230318), /does not match format/);
});

test('the calculator evaluator follows upstream arithmetic rules', () => {
  assert.equal(evaluateApiBankFormula('1+2*3'), 7);
  assert.equal(evaluateApiBankFormula('(1 + 2) * 3'), 9);
  assert.equal(evaluateApiBankFormula('10 / 4'), 2.5);
  assert.equal(evaluateApiBankFormula('-(2+3)'), -5);
  assert.equal(evaluateApiBankFormula('+5*2'), 10);
  assert.equal(evaluateApiBankFormula('((1+2))*4'), 12);
  assert.throws(() => evaluateApiBankFormula('1/0'), /division by zero/);
  assert.throws(() => evaluateApiBankFormula(''), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula('1+x'), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula('(1+2'), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula('1+2)'), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula('12'), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula('1+'), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula('1++'), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula(''), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula(7), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula('(1+)'), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula('1+ ()'), /invalid formula/);
  assert.throws(() => evaluateApiBankFormula('1(2)'), /invalid formula/);
});

test('loadApiBankState validates the four initial databases', () => {
  const state = loadApiBankState(initialState());
  assert.equal(state.account.JohnDoe!.token, 'token_john');
  assert.throws(() => loadApiBankState(null), /must be an object/);
  assert.throws(() => loadApiBankState({ ...initialState(), account: null }), /initial database account/);
  assert.throws(() => loadApiBankState({ ...initialState(), agenda: { 1: 'row' } }), /initial database agenda\.1/);
});

test('environment calls reproduce the upstream envelope for every API family', () => {
  const env = createApiBankEnv(initialState());

  const today = env.call('GetToday', {});
  assert.deepEqual(today, { api_name: 'GetToday', input: null, output: '2023-03-31', exception: null });

  const calc = env.call('Calculator', { formula: '(2 + 3) * 4' });
  assert.deepEqual(calc, { api_name: 'Calculator', input: { formula: '(2 + 3) * 4' }, output: 20, exception: null });
  assert.match(env.call('Calculator', { formula: '1+x' }).exception ?? '', /invalid formula/);

  assert.deepEqual(env.call('GetUserToken', { username: 'JohnDoe', password: 'pass123' }).output, { token: 'token_john' });
  assert.match(env.call('GetUserToken', { username: 'ghost', password: 'x' }).exception ?? '', /username does not exist/);
  assert.match(env.call('GetUserToken', { username: 'JohnDoe', password: 'bad' }).exception ?? '', /password is incorrect/);
  assert.match(env.call('GetUserToken', { username: 'JohnDoe', password: 7 }).exception ?? '', /invalid parameter type/);

  const added = env.call('AddAgenda', { token, content: 'Dentist', time: '2023-04-01 09:00:00', location: 'Clinic' });
  assert.deepEqual(added, {
    api_name: 'AddAgenda',
    input: { token, content: 'Dentist', time: '2023-04-01 09:00:00', location: 'Clinic' },
    output: 'success',
    exception: null,
  });
  assert.deepEqual(env.snapshot().agenda['2'], {
    username: 'JohnDoe', content: 'Dentist', time: '2023-04-01 09:00:00', location: 'Clinic',
  });

  const byContent = env.call('QueryAgenda', { token, content: 'Dentist', time: '2023-04-02 00:00:00', location: 'x' });
  assert.deepEqual(byContent.output, env.snapshot().agenda['2']);
  const byTime = env.call('QueryAgenda', { token, content: 'other', time: '2023-04-01 09:00:00', location: 'x' });
  assert.deepEqual(byTime.output, env.snapshot().agenda['2']);
  assert.match(env.call('QueryAgenda', { token, content: 'missing', time: '', location: '' }).exception ?? '', /no agenda about missing/);
  const emptyQuery = env.call('QueryAgenda', { token, content: '', time: '', location: '' });
  assert.equal(emptyQuery.output, null);
  assert.equal(emptyQuery.exception, null);

  assert.match(env.call('AddAgenda', { token, content: ' ', time: '2023-04-01 09:00:00', location: 'x' }).exception ?? '', /Content should not be null/);
  assert.match(env.call('AddAgenda', { token, content: 'x', time: 'bad', location: 'x' }).exception ?? '', /does not match format/);
  assert.match(env.call('AddAgenda', { token: 'nope', content: 'x', time: '2023-04-01 09:00:00', location: 'x' }).exception ?? '', /token is invalid/);
  assert.match(env.call('AddAgenda', { token, content: 'x', time: '2023-04-01 09:00:00' }).exception ?? '', /missing parameter: location/);
  assert.match(env.call('AddAgenda', { token, content: 'x', time: '2023-04-01 09:00:00', location: 'x', extra: 1 }).exception ?? '', /invalid parameter name\. parameter: extra/);

  assert.equal(env.call('DeleteAgenda', { token, content: 'Dentist', time: '', location: '' }).output, 'success');
  assert.match(env.call('DeleteAgenda', { token, content: 'nope', time: '2023-04-01 09:00:00', location: '' }).exception ?? '', /no meeting about nope/);
  assert.match(env.call('DeleteAgenda', { token, content: '', time: '2023-04-01 09:00:00', location: '' }).exception ?? '', /no meeting at time/);
  assert.equal(env.call('DeleteAgenda', { token, content: '', time: '', location: '' }).output, 'success');
  const deletingByTime = env.call('DeleteAgenda', { token, content: 'whatever', time: '2023-03-18 10:00:00', location: 'x' });
  assert.equal(deletingByTime.output, 'success');

  assert.equal(env.call('AddAlarm', { token, time: '2023-05-01 06:00:00' }).output, 'success');
  const alarm = env.call('QueryAlarm', { token, time: '2023-05-01 06:00:00' });
  assert.deepEqual(alarm.output, { username: 'JohnDoe', time: '2023-05-01 06:00:00' });
  assert.match(env.call('QueryAlarm', { token, time: '2023-05-02 06:00:00' }).exception ?? '', /no alarm clock at time/);
  assert.equal(env.call('DeleteAlarm', { token, time: '2023-05-01 06:00:00' }).output, 'success');
  assert.match(env.call('DeleteAlarm', { token, time: '2023-05-01 06:00:00' }).exception ?? '', /no alarm clock at time/);

  assert.equal(env.call('AddReminder', { token, content: 'Pay rent', time: '2023-05-02 09:00:00' }).output, 'success');
  assert.deepEqual(env.snapshot().reminder['2'], { username: 'JohnDoe', content: 'Pay rent', time: '2023-05-02 09:00:00' });
  assert.deepEqual(env.call('QueryReminder', { token, content: 'Pay rent', time: '2023-05-03 00:00:00' }).output,
    { username: 'JohnDoe', content: 'Pay rent', time: '2023-05-02 09:00:00' });
  assert.deepEqual(env.call('QueryReminder', { token, content: 'x', time: '2023-05-02 09:00:00' }).output,
    { username: 'JohnDoe', content: 'Pay rent', time: '2023-05-02 09:00:00' });
  assert.match(env.call('QueryReminder', { token, content: 'none', time: '2023-05-09 09:00:00' }).exception ?? '', /no reminder about none/);
  assert.match(env.call('AddReminder', { token, content: ' ', time: '2023-05-02 09:00:00' }).exception ?? '', /Content should not be null/);
  assert.equal(env.call('DeleteReminder', { token, content: 'Pay rent', time: '2023-05-02 09:00:00' }).output, 'success');
  assert.match(env.call('DeleteReminder', { token, content: 'Pay rent', time: '2023-05-02 09:00:00' }).exception ?? '', /no reminder about/);
  assert.match(env.call('DeleteReminder', { token, content: ' ', time: '2023-05-02 09:00:00' }).exception ?? '', /Content should not be null/);

  assert.match(env.call('UnknownApi', { a: 1 }).exception ?? '', /invalid tool name/);
});

test('reminders start from id zero on an empty database and snapshots clone state', () => {
  const state = initialState();
  const empty: ApiBankState = { ...state, reminder: {} };
  const env = createApiBankEnv(empty);
  const before = env.snapshot();
  assert.equal(env.call('AddReminder', { token, content: 'First', time: '2023-06-01 08:00:00' }).output, 'success');
  assert.deepEqual(Object.keys(env.snapshot().reminder), ['0']);
  assert.deepEqual(Object.keys(before.reminder), []);
  assert.equal(env.calls().length, 1);
  assert.equal(env.calls()[0]!.apiName, 'AddReminder');
  // A second environment over the same initial state is unaffected.
  const second = createApiBankEnv(state);
  assert.equal(second.call('QueryReminder', { token, content: 'First', time: '2023-06-01 08:00:00' }).exception !== null, true);
});
