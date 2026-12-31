import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TAU2_SCRIPTED_CLOSING, TAU2_SCRIPTED_FOLLOW_UP, TAU2_SCRIPTED_UNSURE, TAU2_USER_KICKOFF,
  TAU2_USER_REPAIR, buildTau2UserSystemPrompt, createLlmTau2User, createScriptedTau2User,
  extractKnownUserId, parseTau2UserReply,
} from '../dist/index.js';
import type { Tau2Task, Tau2UserChat, Tau2UserChatMessage } from '../dist/index.js';

const task = (knownInfo: string | null): Tau2Task => ({
  id: 't1',
  domain: 'airline',
  persona: 'impatient',
  reasonForCall: 'I want to cancel my reservation.',
  knownInfo,
  unknownInfo: 'You do not remember your email.',
  taskInstructions: 'Mention a refund.',
  criteria: {
    actions: [],
    communicateInfo: [],
    nlAssertions: [],
    rewardBasis: ['DB', 'COMMUNICATE'],
  },
});

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'NO_THROW';
};

test('the user prompt embeds the scenario facts', () => {
  const prompt = buildTau2UserSystemPrompt(task('You are Alice. Your user id is alice_1.'));
  assert.match(prompt, /You are the customer in a customer service call\./);
  assert.match(prompt, /"persona": "impatient"/);
  assert.match(prompt, /"reason_for_call": "I want to cancel my reservation\."/);
  assert.match(prompt, /"known_info": "You are Alice\. Your user id is alice_1\."/);
  assert.match(prompt, /"unknown_info": "You do not remember your email\."/);
  assert.match(prompt, /"task_instructions": "Mention a refund\."/);
});

test('parseTau2UserReply accepts strings, objects and wrapped JSON', () => {
  assert.deepEqual(parseTau2UserReply('{"message":" hi ","done":true}'), { message: 'hi', done: true });
  assert.deepEqual(parseTau2UserReply('{"message":"hello"}'), { message: 'hello', done: false });
  assert.deepEqual(parseTau2UserReply({ message: 'ok', done: false }), { message: 'ok', done: false });
  assert.deepEqual(
    parseTau2UserReply('Sure: {"message":"done here","done":true} thanks'),
    { message: 'done here', done: true },
  );
  assert.deepEqual(
    parseTau2UserReply('```json\n{"message":"fenced","done":false}\n```'),
    { message: 'fenced', done: false },
  );
  assert.equal(codeOf(() => parseTau2UserReply('not json')), 'E_TAU2_INPUT');
  assert.equal(codeOf(() => parseTau2UserReply('{bad json}')), 'E_TAU2_INPUT');
  assert.equal(codeOf(() => parseTau2UserReply('["array"]')), 'E_TAU2_INPUT');
  assert.equal(codeOf(() => parseTau2UserReply(7)), 'E_TAU2_INPUT');
  assert.equal(codeOf(() => parseTau2UserReply({ message: '   ' })), 'E_TAU2_INPUT');
  assert.equal(codeOf(() => parseTau2UserReply({ message: 'hi', done: 'yes' })), 'E_TAU2_INPUT');
});

test('extractKnownUserId reads only an explicit user id sentence', () => {
  assert.equal(extractKnownUserId(null), null);
  assert.equal(extractKnownUserId('You are Alice.'), null);
  assert.equal(extractKnownUserId('You are Emma Kim.\nYour user id is emma_kim_9957.'), 'emma_kim_9957');
  assert.equal(extractKnownUserId('USER ID IS UPPER_1'), 'UPPER_1');
});

test('the scripted simulator is deterministic and answers from known_info', async () => {
  const simulator = createScriptedTau2User(task('You are Alice. Your user id is alice_1.'));
  assert.deepEqual(await simulator.greet(), { message: 'I want to cancel my reservation.', done: false });
  assert.deepEqual(await simulator.respond('How can I help?'), { message: TAU2_SCRIPTED_FOLLOW_UP, done: false });
  assert.deepEqual(await simulator.respond('All done.'), { message: TAU2_SCRIPTED_CLOSING, done: true });
  assert.equal(await simulator.answer('What is your user id?', ['a', 'b']), 'alice_1');
  assert.equal(await simulator.answer('Which option?', ['first', 'second']), 'first');
  assert.equal(await simulator.answer('Any other detail?', []), 'You are Alice. Your user id is alice_1.');
  const anonymous = createScriptedTau2User(task(null));
  assert.equal(await anonymous.answer('What is your user id?', []), TAU2_SCRIPTED_UNSURE);
  assert.equal(await anonymous.answer('Any other detail?', []), TAU2_SCRIPTED_UNSURE);
});

test('the LLM simulator keeps the scenario transcript and honours the protocol', async () => {
  const calls: Array<{ messages: readonly Tau2UserChatMessage[]; maxTokens: number | undefined }> = [];
  const replies = [
    '{"message":"Hi, I want to cancel.","done":false}',
    { message: 'Yes, go ahead.', done: false },
    '{"message":"alice_1","done":false}',
    '{"message":"That is all, thanks.","done":true}',
  ];
  const chat: Tau2UserChat = {
    chat: async (messages, options) => {
      calls.push({ messages, maxTokens: options?.maxTokens });
      return { content: replies[Math.min(calls.length - 1, replies.length - 1)] };
    },
  };
  const simulator = createLlmTau2User(task('You are Alice. Your user id is alice_1.'), chat, { maxTokens: 64 });
  const greeting = await simulator.greet();
  assert.deepEqual(greeting, { message: 'Hi, I want to cancel.', done: false });
  assert.equal(calls[0]!.messages.length, 2);
  assert.equal(calls[0]!.messages[0]!.role, 'system');
  assert.equal(calls[0]!.messages[1]!.content, TAU2_USER_KICKOFF);
  assert.equal(calls[0]!.maxTokens, 64);
  const second = await simulator.respond('How can I help?');
  assert.deepEqual(second, { message: 'Yes, go ahead.', done: false });
  assert.equal(calls[1]!.messages.length, 4);
  assert.deepEqual(calls[1]!.messages[1], { role: 'user', content: TAU2_USER_KICKOFF });
  assert.equal(calls[1]!.messages[2]!.role, 'assistant');
  assert.deepEqual(calls[1]!.messages[3], { role: 'user', content: 'How can I help?' });
  const answer = await simulator.answer('What is your user id?', ['alice_1', 'bob_2']);
  assert.equal(answer, 'alice_1');
  const answerMessages = calls[2]!.messages;
  const question = answerMessages[answerMessages.length - 1]!.content;
  assert.match(question, /Suggested answers:\n1\. alice_1\n2\. bob_2/);
  assert.equal(calls[2]!.maxTokens, 64);
  const closing = await simulator.respond('Anything else?');
  assert.equal(closing.done, true);
  const defaultTokens = createLlmTau2User(task(null), chat);
  await defaultTokens.greet();
  assert.equal(calls.at(-1)!.maxTokens, 200);
  const noOptions = createLlmTau2User(task(null), {
    chat: async (messages) => {
      const last = messages[messages.length - 1]!.content;
      assert.doesNotMatch(last, /Suggested answers:/);
      return { content: '{"message":"No idea."}' };
    },
  });
  assert.equal(await noOptions.answer('Anything?', []), 'No idea.');
  const failing = createLlmTau2User(task(null), { chat: async () => ({ content: 'garbage' }) });
  assert.deepEqual(await failing.greet(), { message: 'garbage', done: false });
});

test('a malformed LLM reply gets one repair round before the protocol holds', async () => {
  const calls: Array<readonly Tau2UserChatMessage[]> = [];
  const chat: Tau2UserChat = {
    chat: async (messages) => {
      calls.push(messages.map((message) => ({ ...message })));
      return calls.length === 1
        ? { content: 'Sorry, I jumped out of character.' }
        : { content: '{"message":"repaired reply","done":false}' };
    },
  };
  const simulator = createLlmTau2User(task('You are Alice.'), chat);
  assert.deepEqual(await simulator.greet(), { message: 'repaired reply', done: false });
  assert.equal(calls.length, 2);
  const repairMessages = calls[1]!;
  assert.equal(repairMessages.at(-1)!.content, TAU2_USER_REPAIR);
  assert.equal(repairMessages.at(-1)!.role, 'user');
  assert.equal(repairMessages.at(-2)!.role, 'assistant');
  assert.equal(repairMessages.at(-2)!.content, 'Sorry, I jumped out of character.');
  const followUp = await simulator.respond('How can I help?');
  assert.equal(followUp.message, 'repaired reply');
  assert.equal(calls[2]!.length, 4);
});

test('a repair that also fails falls back to the raw prose and keeps the episode alive', async () => {
  const prose = createLlmTau2User(task('You are Alice.'), {
    chat: async (messages) => {
      const last = messages.at(-1)!.content;
      return { content: last === TAU2_USER_REPAIR ? 'I still talk like a person.' : 'plain prose reply' };
    },
  });
  assert.deepEqual(await prose.greet(), { message: 'plain prose reply', done: false });

  let calls = 0;
  const fenced = createLlmTau2User(task('You are Alice.'), {
    chat: async () => {
      calls += 1;
      return { content: calls === 1 ? '```json\nnot-json\n```' : 'also prose' };
    },
  });
  assert.deepEqual(await fenced.greet(), { message: 'not-json', done: false });

  const nonText = createLlmTau2User(task(null), {
    chat: async (messages) => {
      const last = messages.at(-1)!.content;
      return { content: last === TAU2_USER_REPAIR ? 42 : { message: '' } };
    },
  });
  await assert.rejects(() => nonText.greet(), /not a JSON object/);

  const nonTextFallback = createLlmTau2User(task(null), {
    chat: async (messages) => {
      const last = messages.at(-1)!.content;
      return { content: last === TAU2_USER_REPAIR ? 'fallback prose' : 42 };
    },
  });
  assert.deepEqual(await nonTextFallback.greet(), { message: 'fallback prose', done: false });
});

test('a repair call that hits the request budget surfaces the budget error', async () => {
  let calls = 0;
  const budgeted = createLlmTau2User(task(null), {
    chat: async () => {
      calls += 1;
      if (calls === 1) return { content: 'garbage' };
      throw Object.assign(new Error('budget exhausted'), { code: 'E_APISKILL_BUDGET' });
    },
  });
  await assert.rejects(() => budgeted.greet(), (error: { code?: string }) => error.code === 'E_APISKILL_BUDGET');
});
