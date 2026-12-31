import test from 'node:test';
import assert from 'node:assert/strict';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { askUserRequestFromCall } = __agent;
import { HOST_ERRORS, HostError, createHostAskPort } from '../dist/index.js';

const request = (question = 'Which environment?') => askUserRequestFromCall({
  id: 'call-1',
  name: 'operon_ask_user',
  arguments: {
    question,
    options: [{ label: 'staging', value: 'staging' }, { label: 'production', value: 'production' }],
  },
});

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

test('a pending question is answered once and resolves the waiting caller', async () => {
  const port = createHostAskPort();
  const waiting = port.ask(request());
  const pending = port.pending();
  assert.equal(pending.length, 1);
  assert.equal(Object.isFrozen(pending), true);
  assert.equal(pending[0]!.title, 'Which environment?');
  const questionId = pending[0]!.questionId;

  // An answer outside the closed option set is refused and leaves the question open.
  const refused = port.answer(questionId, { optionValue: 'nowhere' });
  assert.equal(refused.ok, false);
  assert.equal(port.pending().length, 1);

  const admitted = port.answer(questionId, { optionValue: 'staging', answerId: 'a-1' },
    { actor: 'session:owner', nowTick: 0 });
  assert.equal(admitted.ok, true);
  assert.deepEqual(admitted.values, { answer: 'staging' });
  assert.deepEqual(await waiting, { questionId, value: { answer: 'staging' }, actor: 'session:owner' });
  assert.equal(port.pending().length, 0);

  assert.throws(
    () => port.answer(questionId, { optionValue: 'staging' }),
    (error: unknown) => error instanceof HostError && error.code === HOST_ERRORS.ASK_QUESTION,
  );
  assert.throws(
    () => port.cancel(''),
    (error: unknown) => error instanceof HostError && error.code === HOST_ERRORS.INPUT,
  );
});

test('the same durable question joins the open one, and cancel or close refuses it', async () => {
  const port = createHostAskPort();
  const first = port.ask(request('Deploy where?'));
  const second = port.ask(request('Deploy where?'));
  assert.equal(port.pending().length, 1);
  const questionId = port.pending()[0]!.questionId;
  assert.equal(port.answer(questionId, { optionValue: 'production' }).ok, true);
  const expected = { questionId, value: { answer: 'production' }, actor: 'session:owner' };
  assert.deepEqual(await first, expected);
  assert.deepEqual(await second, expected);

  const cancelled = port.ask(request('Drop the table?'));
  const cancelledId = port.pending()[0]!.questionId;
  assert.deepEqual(port.cancel(cancelledId), { ok: true });
  await assert.rejects(cancelled, (error: unknown) => codeOf(error) === 'E_ASK_CLOSED');

  const refused = port.ask(request('Reboot the cluster?'));
  assert.equal(port.close(), 1);
  await assert.rejects(refused, (error: unknown) => codeOf(error) === 'E_ASK_CLOSED');
  assert.equal(port.pending().length, 0);
  // A second close has nothing left to refuse.
  assert.equal(port.close(), 0);
});

test('a malformed request or envelope is refused before anything is pending', async () => {
  const port = createHostAskPort({ actor: 'user:alice' });
  assert.throws(
    () => createHostAskPort(null as never),
    (error: unknown) => error instanceof HostError && error.code === HOST_ERRORS.INPUT,
  );
  const named = createHostAskPort({ actor: 'user:alice' });
  const pendingQuestion = named.ask(request('Who approves?'));
  const namedId = named.pending()[0]!.questionId;
  // The port's own actor answers when the call names none: alice is refused,
  // and an explicit actor from the envelope's scope is admitted.
  assert.equal(named.answer(namedId, { optionValue: 'production' }).ok, false);
  assert.equal(named.answer(namedId, { optionValue: 'production' }, { actor: 'session:owner' }).ok, true);
  assert.equal((await pendingQuestion as { actor: string }).actor, 'session:owner');
  await assert.rejects(async () => port.ask({ title: 'no envelope' }),
    (error: unknown) => codeOf(error) === 'E_ASK_MISSING_REQUIRED');
  await assert.rejects(async () => port.ask({ title: 'bad envelope', envelope: { source: 'x' } }),
    (error: unknown) => codeOf(error) === 'E_ASK_MISSING_REQUIRED');
  assert.equal(port.pending().length, 0);
});
