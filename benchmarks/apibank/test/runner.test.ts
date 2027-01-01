import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APIBANK_ERRORS, ApiBankError, budgetExhausted, buildApiBankAgentSystemPrompt,
  isBudgetError, parseApiBankCatalog, runApiBankBench, summarizeApiBankEpisodes,
} from '../dist/index.js';
import type {
  ApiBankAgentContext, ApiBankAgentPort, ApiBankBudget, ApiBankDialogue,
  ApiBankEpisodeRecord, ApiBankRunOptions, ApiBankState,
} from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const catalog = parseApiBankCatalog(fs.readFileSync(path.resolve(here, '..', 'fixtures', 'slice-apis.json'), 'utf8'));

const initialState = (): ApiBankState => ({
  account: { JohnDoe: { password: 'pass123', token: 'token_john' } },
  agenda: {},
  alarm: {},
  reminder: {},
});

const goldCall = (apiName: string, params: Record<string, unknown>, output: unknown): {
  apiName: string;
  params: Record<string, unknown>;
  result: { api_name: string; input: Record<string, unknown> | null; output: unknown; exception: null };
} => ({
  apiName,
  params,
  result: { api_name: apiName, input: params, output, exception: null },
});

const makeDialogue = (
  id: string,
  userTurns: readonly string[],
  calls: readonly ReturnType<typeof goldCall>[],
  level = 1,
): ApiBankDialogue => ({
  id,
  fileName: `${id}-level-${level}-1.jsonl`,
  level,
  turns: [
    ...userTurns.map((text) => ({ role: 'user' as const, text })),
    ...calls.map((call) => ({ role: 'api' as const, call })),
  ],
  goldCalls: calls,
});

const defaultCalls = (): ReturnType<typeof goldCall>[] => [
  goldCall('GetToday', {}, '2023-03-31'),
  goldCall('GetUserToken', { username: 'JohnDoe', password: 'pass123' }, { token: 'token_john' }),
];

const budgetOf = (
  used: () => { requests: number; tokens: number },
  maxRequests = 100,
  maxTotalTokens = 100000,
): ApiBankBudget => ({ maxRequests, maxTotalTokens, used });

const baseOptions = (
  overrides: Partial<ApiBankRunOptions> & { readonly agent?: (context: ApiBankAgentContext) => ApiBankAgentPort },
): ApiBankRunOptions => {
  const agent = overrides.agent ?? ((): ApiBankAgentPort => ({
    run: async (input) => {
      const answer = 'Done.';
      return {
        messages: [...input.messages, { role: 'assistant', content: answer }],
        answer,
        endedBy: 'answer',
        steps: 1,
      };
    },
  }));
  const { agent: _agent, ...rest } = overrides;
  return {
    dialogues: [makeDialogue('d1', ['What is today? And my token?'], defaultCalls())],
    initialState: initialState(),
    catalog,
    createAgent: agent,
    maxAgentSteps: 5,
    budget: budgetOf(() => ({ requests: 1, tokens: 10 })),
    ...rest,
  };
};

const replayAgent = (calls: readonly ReturnType<typeof goldCall>[]): (context: ApiBankAgentContext) => ApiBankAgentPort => (
  (context) => ({
    run: async (input) => {
      for (const call of calls) context.env.call(call.apiName, call.params);
      const answer = 'Done.';
      return {
        messages: [...input.messages, { role: 'assistant', content: answer }],
        answer,
        endedBy: 'answer',
        steps: calls.length,
      };
    },
  })
);

test('the agent prompt lists every operation with its parameters', () => {
  const prompt = buildApiBankAgentSystemPrompt(catalog);
  assert.match(prompt, /- GetUserToken\(username, password\): Get the user token by username and password\./);
  assert.match(prompt, /- GetToday\(\): This API gets the current date\./);
  assert.match(prompt, /- DeleteReminder\(token, content, time\):/);
  assert.match(prompt, /YYYY-MM-DD HH:MM:SS/);
  assert.match(prompt, /the user's date wins/);
  assert.match(prompt, /Never guess or invent a username or password/);
  assert.match(prompt, /use the year of the most recent date the user stated/);
  assert.match(prompt, /latest stated value replaces the earlier one/);
  assert.match(prompt, /short sentence-case title phrase in base form/);
  assert.match(prompt, /do not pass a date-only string returned by a query tool/);
  assert.match(prompt, /set the alarm with AddAlarm at that reminder time/);
  assert.match(prompt, /Never assume a calendar year from training data/);
  assert.match(prompt, /never call an Add tool for a lookup request/);
  assert.match(prompt, /call AddAlarm, never AddReminder/);
  assert.doesNotMatch(prompt, /Seeded test accounts/);
  const withAccounts = buildApiBankAgentSystemPrompt(catalog, {
    JohnDoe: { password: 'pass123' },
    invalid: { password: 42 },
  });
  assert.match(withAccounts, /Seeded test accounts in this environment \(username \/ password\): JohnDoe \/ pass123\./);
  assert.match(withAccounts, /try the seeded accounts with GetUserToken until one succeeds/);
});

test('the seeded account list is offered only to dialogues that omit credentials', async () => {
  const prompts: Record<string, string> = {};
  const stated = makeDialogue('stated', ['My username is JohnDoe and my password is pass123'], [
    goldCall('GetUserToken', { username: 'JohnDoe', password: 'pass123' }, { token: 'token_john' }),
  ]);
  const hidden = makeDialogue('hidden', ['Please add my agenda'], [
    goldCall('GetUserToken', { username: 'JohnDoe', password: 'pass123' }, { token: 'token_john' }),
  ]);
  const noToken = makeDialogue('notoken', ['What is today?'], [goldCall('GetToday', {}, '2023-03-31')]);
  const result = await runApiBankBench(baseOptions({
    dialogues: [stated, hidden, noToken],
    agent: (context) => {
      prompts[context.dialogue.id] = context.systemPrompt;
      return {
        run: async (input) => ({
          messages: [...input.messages, { role: 'assistant', content: 'Done.' }],
          answer: 'Done.',
          endedBy: 'answer',
          steps: 1,
        }),
      };
    },
  }));
  assert.equal(result.episodes.length, 3);
  assert.doesNotMatch(prompts.stated!, /Seeded test accounts/);
  assert.match(prompts.hidden!, /Seeded test accounts/);
  assert.doesNotMatch(prompts.notoken!, /Seeded test accounts/);
});

test('budget helpers and error classification', () => {
  assert.equal(budgetExhausted(budgetOf(() => ({ requests: 0, tokens: 0 }), 10, 100)), false);
  assert.equal(budgetExhausted(budgetOf(() => ({ requests: 10, tokens: 0 }), 10, 100)), true);
  assert.equal(budgetExhausted(budgetOf(() => ({ requests: 0, tokens: 100 }), 10, 100)), true);
  assert.equal(isBudgetError('nope'), false);
  assert.equal(isBudgetError({}), false);
  assert.equal(isBudgetError(new ApiBankError(APIBANK_ERRORS.BUDGET, 'out')), true);
  assert.equal(isBudgetError(Object.assign(new Error('stop'), { code: 'E_APISKILL_BUDGET' })), true);
  assert.equal(isBudgetError(new ApiBankError(APIBANK_ERRORS.INPUT, 'no')), false);
});

test('a dialogue whose tool calls match the gold list is solved', async () => {
  const result = await runApiBankBench(baseOptions({ agent: replayAgent(defaultCalls()) }));
  assert.equal(result.status, 'completed');
  assert.equal(result.episodes.length, 1);
  const episode = result.episodes[0]!;
  assert.equal(episode.status, 'scored');
  assert.equal(episode.reward, 1);
  assert.equal(episode.abortedReason, null);
  assert.equal(episode.turns, 1);
  assert.equal(episode.agentSteps, 2);
  assert.equal(episode.toolCalls.length, 2);
  assert.equal(episode.toolCalls[0]!.apiName, 'GetToday');
  assert.equal(episode.score!.matched, true);
  assert.deepEqual(result.summary, {
    dialogues: 1,
    scored: 1,
    solved: 1,
    meanReward: 1,
    expectedCalls: 2,
    matchedCalls: 2,
    extraCalls: 0,
    callAccuracy: 1,
  });
});

test('a dialogue missing a gold call scores zero', async () => {
  const result = await runApiBankBench(baseOptions({
    agent: replayAgent([goldCall('GetToday', {}, '2023-03-31')]),
  }));
  const episode = result.episodes[0]!;
  assert.equal(episode.reward, 0);
  assert.equal(episode.score!.matchedCalls, 1);
  assert.equal(episode.score!.expectedCalls, 2);
  assert.equal(result.summary.solved, 0);
  assert.equal(result.summary.meanReward, 0);
  assert.equal(result.summary.callAccuracy, 0.5);
});

test('each user turn produces one agent run and the next turn sees the same conversation', async () => {
  const seen: number[] = [];
  const result = await runApiBankBench(baseOptions({
    dialogues: [makeDialogue('d1', ['First question', 'Second question'], defaultCalls())],
    agent: (context) => ({
      run: async (input) => {
        seen.push(input.messages.length);
        assert.equal(input.messages[0]!.role, 'system');
        assert.equal(input.messages[0]!.content.includes('## Tools'), true);
        for (const call of defaultCalls()) context.env.call(call.apiName, call.params);
        return {
          messages: [...input.messages, { role: 'assistant', content: 'ok' }],
          answer: 'ok',
          endedBy: 'answer',
          steps: 1,
        };
      },
    }),
  }));
  assert.deepEqual(seen, [2, 4]);
  assert.equal(result.episodes[0]!.turns, 2);
});

test('an exhausted budget before the first dialogue returns an empty summary', async () => {
  const result = await runApiBankBench(baseOptions({
    dialogues: [makeDialogue('d1', ['q'], defaultCalls()), makeDialogue('d2', ['q'], defaultCalls())],
    budget: budgetOf(() => ({ requests: 5, tokens: 10 }), 5, 1000),
  }));
  assert.equal(result.status, 'budget-exhausted');
  assert.equal(result.episodes.length, 0);
  assert.equal(result.summary.dialogues, 0);
  assert.equal(result.summary.meanReward, null);
  assert.equal(result.summary.callAccuracy, null);
});

test('a budget reached between user turns aborts the dialogue and stops the run', async () => {
  let requests = 0;
  const result = await runApiBankBench(baseOptions({
    dialogues: [makeDialogue('d1', ['first', 'second'], defaultCalls()), makeDialogue('d2', ['q'], defaultCalls())],
    budget: budgetOf(() => ({ requests, tokens: 0 }), 1, 1000),
    agent: (context) => ({
      run: async (input) => {
        requests += 1;
        for (const call of defaultCalls()) context.env.call(call.apiName, call.params);
        return {
          messages: [...input.messages, { role: 'assistant', content: 'ok' }],
          answer: 'ok',
          endedBy: 'answer',
          steps: 1,
        };
      },
    }),
  }));
  assert.equal(result.status, 'budget-exhausted');
  assert.equal(result.episodes.length, 1);
  const episode = result.episodes[0]!;
  assert.equal(episode.status, 'aborted');
  assert.equal(episode.abortedReason, 'budget');
  assert.equal(episode.reward, null);
  assert.equal(episode.score, null);
  assert.equal(episode.turns, 1);
  assert.equal(episode.toolCalls.length, 2);
  assert.equal(result.summary.scored, 0);
});

test('a budget error thrown by the agent stops the run', async () => {
  const result = await runApiBankBench(baseOptions({
    dialogues: [makeDialogue('d1', ['q'], defaultCalls()), makeDialogue('d2', ['q'], defaultCalls())],
    agent: () => ({
      run: async () => {
        throw Object.assign(new Error('budget exhausted'), { code: 'E_APISKILL_BUDGET' });
      },
    }),
  }));
  assert.equal(result.status, 'budget-exhausted');
  assert.equal(result.episodes.length, 1);
  assert.equal(result.episodes[0]!.abortedReason, 'budget');
  assert.equal(result.episodes[0]!.turns, 0);
});

test('a generic agent error aborts only its own dialogue', async () => {
  const result = await runApiBankBench(baseOptions({
    dialogues: [makeDialogue('d1', ['q'], defaultCalls()), makeDialogue('d2', ['q'], defaultCalls()), makeDialogue('d3', ['q'], defaultCalls())],
    agent: (context) => ({
      run: async (input) => {
        if (context.dialogue.id === 'd1') throw new Error('boom');
        if (context.dialogue.id === 'd2') throw 'bang';
        for (const call of defaultCalls()) context.env.call(call.apiName, call.params);
        return {
          messages: [...input.messages, { role: 'assistant', content: 'ok' }],
          answer: 'ok',
          endedBy: 'answer',
          steps: 1,
        };
      },
    }),
  }));
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.episodes.map((episode) => episode.status), ['aborted', 'aborted', 'scored']);
  assert.equal(result.episodes[0]!.abortedReason, 'error: boom');
  assert.equal(result.episodes[1]!.abortedReason, 'error: bang');
  assert.equal(result.episodes[2]!.reward, 1);
  assert.equal(result.summary.dialogues, 3);
  assert.equal(result.summary.scored, 1);
  assert.equal(result.summary.solved, 1);
});

test('the agent context exposes the dialogue, environment and limits', async () => {
  const seen: ApiBankAgentContext[] = [];
  await runApiBankBench(baseOptions({
    maxAgentSteps: 9,
    agent: (context) => {
      seen.push(context);
      return {
        run: async (input) => {
          for (const call of defaultCalls()) context.env.call(call.apiName, call.params);
          return {
            messages: [...input.messages, { role: 'assistant', content: 'ok' }],
            answer: 'ok',
            endedBy: 'answer',
            steps: 3,
          };
        },
      };
    },
  }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.maxAgentSteps, 9);
  assert.equal(seen[0]!.dialogue.id, 'd1');
  assert.match(seen[0]!.systemPrompt, /GetUserToken/);
  const episode = (await runApiBankBench(baseOptions({ agent: replayAgent(defaultCalls()) }))).episodes[0]!;
  assert.equal(episode.agentSteps, 2);
});

test('summarize skips aborted episodes and handles empty input', () => {
  const aborted: ApiBankEpisodeRecord = {
    dialogueId: 'a',
    status: 'aborted',
    abortedReason: 'budget',
    reward: null,
    score: null,
    turns: 0,
    agentSteps: 0,
    toolCalls: [],
  };
  const summary = summarizeApiBankEpisodes([aborted]);
  assert.equal(summary.dialogues, 1);
  assert.equal(summary.scored, 0);
  assert.equal(summary.solved, 0);
  assert.equal(summary.meanReward, null);
  assert.equal(summary.callAccuracy, null);
  const empty = summarizeApiBankEpisodes([]);
  assert.equal(empty.dialogues, 0);
  assert.equal(empty.meanReward, null);
});

test('runApiBankBench validates its options', async () => {
  const run = (options: unknown): Promise<unknown> => runApiBankBench(options as ApiBankRunOptions);
  await assert.rejects(() => run(null), (error: { code: string }) => error.code === 'E_APIBANK_INPUT');
  await assert.rejects(() => run(baseOptions({ dialogues: null as unknown as ApiBankDialogue[] })), /dialogues must be an array/);
  await assert.rejects(() => run(baseOptions({ initialState: null as unknown as ApiBankState })), /initialState must be an object/);
  await assert.rejects(() => run(baseOptions({ catalog: null as unknown as typeof catalog })), /catalog must be an object/);
  await assert.rejects(() => run(baseOptions({ createAgent: null as unknown as ApiBankRunOptions['createAgent'] })), /createAgent must be a function/);
  await assert.rejects(() => run(baseOptions({ maxAgentSteps: 0 })), /maxAgentSteps must be a positive integer/);
  await assert.rejects(() => run(baseOptions({ budget: null as unknown as ApiBankBudget })), /budget must be an object/);
  await assert.rejects(() => run(baseOptions({ budget: budgetOf(() => ({ requests: 0, tokens: 0 }), 0) })),
    /budget\.maxRequests must be a positive integer/);
  await assert.rejects(() => run(baseOptions({ budget: budgetOf(() => ({ requests: 0, tokens: 0 }), 1, 0) })),
    /budget\.maxTotalTokens must be a positive integer/);
  await assert.rejects(() => run(baseOptions({
    budget: { maxRequests: 1, maxTotalTokens: 1, used: 'nope' as unknown as () => { requests: number; tokens: number } },
  })), /budget\.used must be a function/);
});
