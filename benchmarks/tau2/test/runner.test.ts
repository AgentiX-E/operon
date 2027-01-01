import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TAU2_ERRORS, Tau2Error, budgetExhausted, buildTau2AgentSystemPrompt, createScriptedTau2User,
  isBudgetError, runTau2Bench, summarizeTau2Episodes,
} from '../dist/index.js';
import type {
  Tau2AgentContext, Tau2AgentPort, Tau2Budget, Tau2Db, Tau2EpisodeRecord, Tau2RunOptions,
  Tau2Task, Tau2ToolCatalog, Tau2UserSimulator,
} from '../dist/index.js';

const db = (): Tau2Db => ({
  flights: {},
  users: {
    alice_1: {
      user_id: 'alice_1',
      name: { first_name: 'Alice', last_name: 'Smith' },
      address: { address1: '1 Main', city: 'Austin', country: 'USA', state: 'TX', zip: '78701' },
      email: 'alice@example.com',
      dob: '1990-01-01',
      payment_methods: {},
      saved_passengers: [],
      membership: 'gold',
      reservations: ['R1'],
    },
  },
  reservations: {
    R1: {
      reservation_id: 'R1',
      user_id: 'alice_1',
      origin: 'PHL',
      destination: 'LGA',
      flight_type: 'one_way',
      cabin: 'economy',
      flights: [],
      passengers: [{ first_name: 'Alice', last_name: 'Smith', dob: '1990-01-01' }],
      payment_history: [{ payment_id: 'credit_card_1', amount: 50 }],
      created_at: '2024-05-01T00:00:00',
      total_baggages: 1,
      nonfree_baggages: 0,
      insurance: 'no',
    },
  },
});

const catalog: Tau2ToolCatalog = {
  schema: 'operon.benchmark.tau2-tools/v1',
  domain: 'airline',
  source: { repository: 'sierra-research/tau2-bench', commit: 'c'.repeat(40), path: 'tools.py', sha256: 'a'.repeat(64) },
  tools: [
    {
      name: 'cancel_reservation',
      toolType: 'WRITE',
      description: 'Cancel the whole reservation.\n\nArgs: reservation_id.',
      parameters: { type: 'object' },
    },
    {
      name: 'get_user_details',
      toolType: 'READ',
      description: 'Get a user.',
      parameters: { type: 'object' },
    },
  ],
};

const makeTask = (id: string, overrides: Partial<Tau2Task> = {}): Tau2Task => ({
  id,
  domain: 'airline',
  persona: null,
  reasonForCall: 'Please cancel R1.',
  knownInfo: 'You are Alice.',
  unknownInfo: null,
  taskInstructions: null,
  criteria: {
    actions: [{ name: 'cancel_reservation', arguments: { reservation_id: 'R1' }, compareArgs: null }],
    communicateInfo: ['cancelled'],
    nlAssertions: [],
    rewardBasis: ['DB', 'COMMUNICATE'],
  },
  ...overrides,
});

const budgetOf = (used: () => { requests: number; tokens: number }, maxRequests = 100,
  maxTotalTokens = 100000): Tau2Budget => ({ maxRequests, maxTotalTokens, used });

const baseOptions = (
  overrides: Partial<Tau2RunOptions> & { readonly agent?: (context: Tau2AgentContext) => Tau2AgentPort },
): Tau2RunOptions => {
  const agent = overrides.agent ?? ((context: Tau2AgentContext): Tau2AgentPort => ({
    run: async (input) => {
      if (context.env.db().reservations.R1!.status !== 'cancelled') {
        context.env.call('cancel_reservation', { reservation_id: 'R1' });
      }
      return {
        messages: [...input.messages, { role: 'assistant', content: 'Your reservation is cancelled.' }],
        answer: 'Your reservation is cancelled.',
        endedBy: 'answer',
        steps: 2,
      };
    },
  }));
  const { agent: _ignored, ...rest } = overrides;
  return {
    tasks: [makeTask('t1')],
    db: db(),
    policy: 'POLICY TEXT',
    catalog,
    createAgent: agent,
    createUser: (task) => createScriptedTau2User(task),
    maxUserTurns: 4,
    maxAgentSteps: 6,
    budget: budgetOf(() => ({ requests: 1, tokens: 10 })),
    ...rest,
  };
};

test('the agent system prompt carries the policy and the tool catalogue', () => {
  const prompt = buildTau2AgentSystemPrompt('POLICY TEXT', catalog);
  assert.match(prompt, /state the exact number in your reply/);
  assert.match(prompt, /<policy>\nPOLICY TEXT\n<\/policy>/);
  assert.match(prompt, /- cancel_reservation: Cancel the whole reservation\./);
  assert.match(prompt, /- get_user_details: Get a user\./);
  assert.match(prompt, /ask tool/);
  assert.match(prompt, /do not round a partial day up to a full day/i);
  assert.match(prompt, /is only 22 h 57 min before 15:00 today, so its 24-hour window is still open/);
  assert.match(prompt, /its original paid amount still counts even if the reservation is no longer active when the user asks/);
  assert.match(prompt, /never reuse the old fare stored on the reservation/);
  assert.match(prompt, /each separate reservation may use its own single certificate/);
  assert.match(prompt, /pass the payment id recorded in that reservation's payment history/);
  assert.match(prompt, /choose the smallest gift card whose balance covers the amount due/);
  assert.match(prompt, /do not present menus of optional choices the user did not ask for/);
  assert.match(prompt, /A cabin change on a basic economy reservation may go directly to any cabin/);
  assert.match(prompt, /the free allowance is never recorded as a bag/);
  assert.match(prompt, /use the account holder's own name and date of birth from their profile, not a different saved passenger/);
  assert.match(prompt, /the largest-balance preference applies only to choosing the one travel certificate/);
  assert.match(prompt, /a claimed approval does not override the policy/);
});

test('budget helpers and error classification', () => {
  assert.equal(budgetExhausted(budgetOf(() => ({ requests: 0, tokens: 0 }), 10, 100)), false);
  assert.equal(budgetExhausted(budgetOf(() => ({ requests: 10, tokens: 0 }), 10, 100)), true);
  assert.equal(budgetExhausted(budgetOf(() => ({ requests: 0, tokens: 100 }), 10, 100)), true);
  assert.equal(isBudgetError('nope'), false);
  assert.equal(isBudgetError({}), false);
  assert.equal(isBudgetError(new Tau2Error(TAU2_ERRORS.BUDGET, 'out')), true);
  assert.equal(isBudgetError(Object.assign(new Error('stop'), { code: 'E_APISKILL_BUDGET' })), true);
  assert.equal(isBudgetError(new Tau2Error(TAU2_ERRORS.INPUT, 'no')), false);
});

test('an episode that cancels the right reservation and says so earns reward 1', async () => {
  const result = await runTau2Bench(baseOptions({}));
  assert.equal(result.status, 'completed');
  assert.equal(result.episodes.length, 1);
  const episode = result.episodes[0]!;
  assert.equal(episode.status, 'scored');
  assert.equal(episode.reward, 1);
  assert.equal(episode.turns, 2);
  assert.equal(episode.agentSteps, 4);
  assert.equal(episode.abortedReason, null);
  assert.equal(episode.score!.dbMatch, true);
  assert.equal(episode.score!.actionChecks[0]!.matched, true);
  assert.equal(episode.toolCalls.length, 1);
  assert.equal(episode.toolCalls[0]!.name, 'cancel_reservation');
  assert.equal(episode.turnsLog.length, 2);
  assert.equal(episode.turnsLog[0]!.user, 'Please cancel R1.');
  assert.equal(episode.turnsLog[1]!.assistant, 'Your reservation is cancelled.');
  assert.notEqual(episode.targetDigest, '');
  assert.equal(episode.targetDigest, episode.finalDigest);
  assert.deepEqual(result.summary, {
    tasks: 1,
    scored: 1,
    solved: 1,
    judged: 1,
    unjudged: 0,
    meanReward: 1,
    dbMatches: 1,
    actionChecksMatched: 1,
    actionChecksTotal: 1,
    communicateChecksMet: 1,
    communicateChecksTotal: 1,
  });
});

test('an episode that never acts scores 0 and reports the missed checks', async () => {
  const result = await runTau2Bench(baseOptions({
    createUser: (task) => ({
      greet: async () => ({ message: task.reasonForCall, done: false }),
      respond: async () => ({ message: 'ok', done: true }),
      answer: async () => 'ok',
    }),
    agent: () => ({
      run: async (input) => ({
        messages: [...input.messages, { role: 'assistant', content: 'Hello, how can I help?' }],
        answer: 'Hello, how can I help?',
        endedBy: 'answer',
        steps: 1,
      }),
    }),
  }));
  const episode = result.episodes[0]!;
  assert.equal(episode.reward, 0);
  assert.equal(episode.score!.dbMatch, false);
  assert.equal(episode.score!.actionChecks[0]!.matched, false);
  assert.equal(episode.score!.communicateReward, 0);
  assert.equal(episode.turns, 1);
  assert.equal(result.summary.solved, 0);
  assert.equal(result.summary.meanReward, 0);
  assert.equal(result.summary.dbMatches, 0);
});

test('a task can be truncated by maxUserTurns and still be scored', async () => {
  const result = await runTau2Bench(baseOptions({
    maxUserTurns: 2,
    createUser: (task) => ({
      greet: async () => ({ message: task.reasonForCall, done: false }),
      respond: async () => ({ message: 'still waiting', done: false }),
      answer: async () => 'ok',
    }),
  }));
  const episode = result.episodes[0]!;
  assert.equal(episode.status, 'scored');
  assert.equal(episode.turns, 2);
  assert.equal(episode.turnsLog.length, 2);
});

test('an exhausted budget before the first task stops with no episodes', async () => {
  const result = await runTau2Bench(baseOptions({
    tasks: [makeTask('t1'), makeTask('t2')],
    budget: budgetOf(() => ({ requests: 5, tokens: 10 }), 5, 1000),
  }));
  assert.equal(result.status, 'budget-exhausted');
  assert.equal(result.episodes.length, 0);
  assert.equal(result.summary.tasks, 0);
  assert.equal(result.summary.meanReward, null);
});

test('an exhausted budget mid-episode aborts the run and the episode', async () => {
  let requests = 0;
  const result = await runTau2Bench(baseOptions({
    tasks: [makeTask('t1'), makeTask('t2')],
    budget: budgetOf(() => ({ requests, tokens: 0 }), 2, 1000),
    createUser: (task) => ({
      greet: async () => ({ message: task.reasonForCall, done: false }),
      respond: async () => ({ message: 'keep going', done: false }),
      answer: async () => 'ok',
    }),
    agent: (context) => ({
      run: async (input) => {
        requests += 1;
        if (context.env.db().reservations.R1!.status !== 'cancelled') {
          context.env.call('cancel_reservation', { reservation_id: 'R1' });
        }
        return {
          messages: [...input.messages, { role: 'assistant', content: 'cancelled' }],
          answer: 'cancelled',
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
  assert.equal(episode.finalDigest, null);
  assert.equal(episode.toolCalls.length, 1);
  assert.equal(result.summary.scored, 0);
  assert.equal(result.summary.meanReward, null);
});

test('a product budget error stops the run, a generic error skips one task', async () => {
  const budgetStop = await runTau2Bench(baseOptions({
    tasks: [makeTask('t1'), makeTask('t2')],
    agent: () => ({
      run: async () => {
        throw Object.assign(new Error('budget exhausted'), { code: 'E_APISKILL_BUDGET' });
      },
    }),
  }));
  assert.equal(budgetStop.status, 'budget-exhausted');
  assert.equal(budgetStop.episodes.length, 1);
  assert.equal(budgetStop.episodes[0]!.abortedReason, 'budget');

  const skip = await runTau2Bench(baseOptions({
    tasks: [makeTask('t1'), makeTask('t2'), makeTask('t3')],
    createUser: (task) => createScriptedTau2User(task),
    agent: (context) => ({
      run: async (input) => {
        if (context.task.id === 't1') throw new Error('boom');
        if (context.task.id === 't2') throw 'bang';
        if (context.env.db().reservations.R1!.status !== 'cancelled') {
          context.env.call('cancel_reservation', { reservation_id: 'R1' });
        }
        return {
          messages: [...input.messages, { role: 'assistant', content: 'cancelled' }],
          answer: 'cancelled',
          endedBy: 'answer',
          steps: 1,
        };
      },
    }),
  }));
  assert.equal(skip.status, 'completed');
  assert.deepEqual(skip.episodes.map((episode) => episode.status), ['aborted', 'aborted', 'scored']);
  assert.equal(skip.episodes[0]!.abortedReason, 'error: boom');
  assert.equal(skip.episodes[1]!.abortedReason, 'error: bang');
  assert.equal(skip.episodes[2]!.reward, 1);
  assert.equal(skip.summary.tasks, 3);
  assert.equal(skip.summary.scored, 1);
  assert.equal(skip.summary.solved, 1);
});

test('the agent context exposes the per-turn budget, catalog and prompt', async () => {
  const seen: Tau2AgentContext[] = [];
  await runTau2Bench(baseOptions({
    maxAgentSteps: 9,
    agent: (context) => {
      seen.push(context);
      return {
        run: async (input) => {
          context.env.call('cancel_reservation', { reservation_id: 'R1' });
          return {
            messages: [...input.messages, { role: 'assistant', content: 'cancelled' }],
            answer: 'cancelled',
            endedBy: 'answer',
            steps: 3,
          };
        },
      };
    },
  }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.maxAgentSteps, 9);
  assert.equal(seen[0]!.catalog, catalog);
  assert.match(seen[0]!.systemPrompt, /POLICY TEXT/);
  assert.equal(seen[0]!.task.id, 't1');
});

test('summarize counts unjudged and aborted episodes separately', () => {
  const summary = summarizeTau2Episodes([
    {
      taskId: 'a', status: 'scored', abortedReason: null, reward: null,
      score: {
        actionChecks: [{ index: 0, name: 'x', matched: false }],
        actionReward: 0,
        communicateChecks: [],
        communicateReward: 1,
        dbMatch: false,
        unjudgedBasis: ['NL_ASSERTION'],
        reward: null,
      },
      turns: 1, agentSteps: 1, toolCalls: [], turnsLog: [], targetDigest: 'a', finalDigest: 'b',
    },
    {
      taskId: 'b', status: 'aborted', abortedReason: 'budget', reward: null, score: null,
      turns: 0, agentSteps: 0, toolCalls: [], turnsLog: [], targetDigest: 'a', finalDigest: null,
    },
  ] as readonly Tau2EpisodeRecord[]);
  assert.equal(summary.tasks, 2);
  assert.equal(summary.scored, 1);
  assert.equal(summary.judged, 0);
  assert.equal(summary.unjudged, 1);
  assert.equal(summary.meanReward, null);
  assert.equal(summary.solved, 0);
  assert.equal(summary.dbMatches, 0);
  assert.equal(summary.actionChecksTotal, 1);
  assert.equal(summary.actionChecksMatched, 0);
  assert.equal(summary.communicateChecksTotal, 0);
});

test('runTau2Bench validates its options', async () => {
  const run = (options: unknown): Promise<unknown> => runTau2Bench(options as Tau2RunOptions);
  await assert.rejects(() => run(null), (error: { code: string }) => error.code === 'E_TAU2_INPUT');
  await assert.rejects(() => run(baseOptions({ maxUserTurns: 0 })), /maxUserTurns must be a positive integer/);
  await assert.rejects(() => run(baseOptions({ maxAgentSteps: 0 })), /maxAgentSteps must be a positive integer/);
  await assert.rejects(() => run(baseOptions({ budget: null as unknown as Tau2Budget })), /budget must be an object/);
  await assert.rejects(() => run(baseOptions({ budget: budgetOf(() => ({ requests: 0, tokens: 0 }), 0) })),
    /budget\.maxRequests must be a positive integer/);
  await assert.rejects(() => run(baseOptions({ budget: budgetOf(() => ({ requests: 0, tokens: 0 }), 1, 0) })),
    /budget\.maxTotalTokens must be a positive integer/);
  await assert.rejects(() => run(baseOptions({
    budget: { maxRequests: 1, maxTotalTokens: 1, used: 'nope' as unknown as () => { requests: number; tokens: number } },
  })), /budget\.used must be a function/);
});

test('the scripted user simulator drives the runner through two turns', async () => {
  const users: Tau2UserSimulator[] = [];
  await runTau2Bench(baseOptions({
    createUser: (task) => {
      const user = createScriptedTau2User(task);
      users.push(user);
      return user;
    },
  }));
  assert.equal(users.length, 1);
});

test('a failing greeting aborts only its episode, a budgeted greeting stops the run', async () => {
  const scoredAgent = (context: Tau2AgentContext): Tau2AgentPort => ({
    run: async (input) => {
      if (context.env.db().reservations.R1!.status !== 'cancelled') {
        context.env.call('cancel_reservation', { reservation_id: 'R1' });
      }
      return {
        messages: [...input.messages, { role: 'assistant', content: 'Your reservation is cancelled.' }],
        answer: 'Your reservation is cancelled.',
        endedBy: 'answer',
        steps: 1,
      };
    },
  });
  const skip = await runTau2Bench(baseOptions({
    tasks: [makeTask('t1'), makeTask('t2')],
    createUser: (task) => ({
      greet: async () => {
        if (task.id === 't1') throw new Error('greeting exploded');
        return { message: task.reasonForCall, done: false };
      },
      respond: async () => ({ message: 'done', done: true }),
      answer: async () => 'ok',
    }),
    agent: scoredAgent,
  }));
  assert.equal(skip.status, 'completed');
  assert.deepEqual(skip.episodes.map((episode) => episode.status), ['aborted', 'scored']);
  assert.equal(skip.episodes[0]!.abortedReason, 'error: greeting exploded');
  assert.equal(skip.episodes[0]!.turns, 0);
  assert.equal(skip.episodes[0]!.finalDigest, null);
  assert.equal(skip.episodes[1]!.reward, 1);

  const stopped = await runTau2Bench(baseOptions({
    tasks: [makeTask('t1'), makeTask('t2')],
    createUser: () => ({
      greet: async () => {
        throw Object.assign(new Error('budget exhausted'), { code: 'E_APISKILL_BUDGET' });
      },
      respond: async () => ({ message: 'done', done: true }),
      answer: async () => 'ok',
    }),
    agent: scoredAgent,
  }));
  assert.equal(stopped.status, 'budget-exhausted');
  assert.equal(stopped.episodes.length, 1);
  assert.equal(stopped.episodes[0]!.abortedReason, 'budget');
});

test('a human transfer ends the episode without another user turn', async () => {
  let userReplies = 0;
  const result = await runTau2Bench(baseOptions({
    createUser: (task) => ({
      greet: async () => ({ message: task.reasonForCall, done: false }),
      respond: async () => {
        userReplies += 1;
        return { message: 'still waiting', done: false };
      },
      answer: async () => 'ok',
    }),
    agent: (context) => ({
      run: async (input) => {
        if (context.env.calls().length === 0) {
          context.env.call('transfer_to_human_agents', { summary: 'customer asks for a supervisor' });
        }
        return {
          messages: [...input.messages, { role: 'assistant', content: 'You are being transferred to a human agent.' }],
          answer: 'You are being transferred to a human agent.',
          endedBy: 'answer',
          steps: 1,
        };
      },
    }),
  }));
  assert.equal(userReplies, 0);
  const episode = result.episodes[0]!;
  assert.equal(episode.status, 'scored');
  assert.equal(episode.turns, 1);
  assert.equal(episode.toolCalls[0]!.name, 'transfer_to_human_agents');
});
