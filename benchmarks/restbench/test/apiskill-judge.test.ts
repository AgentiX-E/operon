import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, ApiSkillError, PlannerError, createChatClient } = __skills;
import {
  API_SKILL_JUDGE_SCHEMA,
  buildJudgeMessages, parseJudgeVerdict, evaluateRestBenchWithJudge,
} from '../dist/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof ApiSkillError && err.code === code;

const TASKS = [
  { id: 't1', instruction: 'find trending movies by director', solution: ['GET /trending', 'GET /credits'] },
  { id: 't2', instruction: 'list songs of an artist', solution: ['GET /search'] },
  { id: 't3', instruction: 'create a playlist', solution: ['GET /me', 'POST /playlists'] },
  { id: 't4', instruction: 'empty prediction task', solution: ['GET /x'] },
];

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

test('buildJudgeMessages builds frozen system and user messages', () => {
  const messages = buildJudgeMessages(TASKS[0], ['GET /trending?window=day', 'GET /credits']);
  assert.equal(Object.isFrozen(messages), true);
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.role, 'system');
  assert.equal(messages[1]!.role, 'user');
  const payload = JSON.parse(messages[1]!.content) as Record<string, unknown>;
  assert.equal(payload.instruction, TASKS[0]!.instruction);
  assert.deepEqual(payload.referencePath, ['GET /trending', 'GET /credits']);
  assert.deepEqual(payload.predictedPath, ['GET /trending', 'GET /credits']);
  assert.throws(() => buildJudgeMessages(null, ['GET /x']), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildJudgeMessages({ instruction: ' ' }, ['GET /x']), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildJudgeMessages(TASKS[0], undefined), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildJudgeMessages(TASKS[0], null), isCode(API_SKILL_ERRORS.INPUT));
});

test('parseJudgeVerdict normalizes verdicts and rejects malformed replies', () => {
  assert.deepEqual(parseJudgeVerdict('{"verdict":"Correct","reason":"same path"}'),
    { verdict: 'correct', correct: true, reason: 'same path' });
  assert.deepEqual(parseJudgeVerdict({ verdict: ' INCORRECT ' }),
    { verdict: 'incorrect', correct: false, reason: '' });
  assert.deepEqual(parseJudgeVerdict('prefix {"verdict":"incorrect","reason":5} suffix'),
    { verdict: 'incorrect', correct: false, reason: '' });
  for (const bad of ['{"reason":"none"}', '{"verdict":5}', '{"verdict":"maybe"}', 'not json']) {
    assert.throws(() => parseJudgeVerdict(bad), (err) => err instanceof PlannerError
      && err.code === API_SKILL_ERRORS.PLANNER_RESPONSE);
  }
});

test('evaluateRestBenchWithJudge calls the model only when a prediction exists', async () => {
  const calls: Record<string, unknown>[] = [];
  const server = await serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as { messages: Array<{ content: string }> };
    const payload = JSON.parse(parsed.messages[1]!.content) as
      { instruction: string } & Record<string, unknown>;
    calls.push(payload);
    const verdict = payload.instruction.includes('never-match') ? 'incorrect' : 'correct';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ verdict, reason: 'judged' }) } }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
    }));
  });
  try {
    const chat = createChatClient({ provider: 'deepseek', model: 'deepseek-chat', baseUrl: server.baseUrl });
    const report = await evaluateRestBenchWithJudge({
      chat,
      tasks: TASKS,
      predictions: {
        t1: ['GET /trending', 'GET /credits'],
        t2: ['GET /search', 'GET /search'],
        t3: 'GET /me\nPOST /playlists',
        t4: [],
      },
    });
    assert.equal(Object.isFrozen(report), true);
    assert.equal(report.schema, API_SKILL_JUDGE_SCHEMA);
    assert.equal(report.total, 4);
    assert.equal(report.judged, 3);
    assert.equal(report.correct, 3);
    assert.equal(report.rate, 0.75);
    assert.equal(report.judgedRate, 0.75);
    assert.equal(calls.length, 3);
    assert.equal(report.tasks[3]!.judged, false);
    assert.equal(report.tasks[3]!.verdict, 'incorrect');
    assert.equal(report.tasks[3]!.reason, 'no prediction');
    assert.deepEqual(chat.stats().totalTokens, 75);

    const mixed = await evaluateRestBenchWithJudge({
      chat,
      tasks: [{ id: 'x', instruction: 'never-match instruction', solution: ['GET /a'] }],
      predictions: { x: ['GET /b'] },
    });
    assert.equal(mixed.correct, 0);
    assert.equal(mixed.rate, 0);
    assert.equal(mixed.tasks[0]!.verdict, 'incorrect');

    const noPrediction = await evaluateRestBenchWithJudge({
      chat, tasks: TASKS,
      predictions: { t1: '   ', t2: null, t3: [], t4: undefined },
    });
    assert.equal(noPrediction.judged, 0);
    assert.equal(noPrediction.correct, 0);
    assert.equal(noPrediction.tasks[0]!.judged, false);
    assert.equal(noPrediction.tasks[2]!.judged, false);

    const absent = await evaluateRestBenchWithJudge({ chat, tasks: TASKS, predictions: {} });
    assert.equal(absent.judged, 0);
    assert.equal(absent.tasks.every((task) => task.judged === false && task.reason === 'no prediction'), true);
  } finally {
    await server.close();
  }
});

test('evaluateRestBenchWithJudge validates options, tasks and predictions', async () => {
  const chat = createChatClient({ model: 'm', baseUrl: 'http://127.0.0.1:1' });
  await assert.rejects(() => evaluateRestBenchWithJudge(
    null as unknown as Parameters<typeof evaluateRestBenchWithJudge>[0],
  ), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudge({ chat: {}, tasks: TASKS }),
    isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudge({ chat, tasks: [] }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudge({ chat, tasks: TASKS, predictions: [] }),
    isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudge({ chat, tasks: [{ instruction: 'x', solution: ['GET /a'] }] }),
    isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudge({
    chat, tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }, { id: 'a', instruction: 'y', solution: ['GET /b'] }],
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudge({
    chat, tasks: [{ id: 'a', instruction: ' ', solution: ['GET /a'] }],
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudge({
    chat, tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }], predictions: { a: 5 },
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudge({
    chat, tasks: [{ id: 7, instruction: 'x', solution: ['GET /a'] }], predictions: { 7: ['GET /a'] },
  }), isCode(API_SKILL_ERRORS.PLANNER_HTTP));
});

test('buildJudgeMessages builds a final-answer judge payload in answer mode', () => {
  const task = { instruction: 'how many movies did X direct', solution: ['GET /search/person'], answer: '3 movies' };
  const messages = buildJudgeMessages(task, { count: 3 }, { mode: 'answer' });
  assert.equal(messages[0]!.role, 'system');
  assert.match(messages[0]!.content, /final answer/);
  const payload = JSON.parse(messages[1]!.content) as Record<string, unknown>;
  assert.equal(payload.instruction, task.instruction);
  assert.deepEqual(payload.finalAnswer, { count: 3 });
  assert.equal(payload.referenceAnswer, '3 movies');

  const withoutGold = buildJudgeMessages(
    { instruction: task.instruction, solution: task.solution }, '3 movies', { mode: 'answer' },
  );
  assert.equal('referenceAnswer' in (JSON.parse(withoutGold[1]!.content) as Record<string, unknown>), false);

  const path = buildJudgeMessages(TASKS[0], ['GET /trending'], { mode: 'path' });
  assert.deepEqual(JSON.parse(path[1]!.content), {
    instruction: TASKS[0]!.instruction,
    referencePath: ['GET /trending', 'GET /credits'],
    predictedPath: ['GET /trending'],
  });

  assert.throws(() => buildJudgeMessages(TASKS[0], ['GET /x'], { mode: 'unknown' }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildJudgeMessages(TASKS[0], ['GET /x'], 'answer'), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildJudgeMessages(TASKS[0], 'answer', null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildJudgeMessages(TASKS[0], undefined, { mode: 'answer' }), isCode(API_SKILL_ERRORS.INPUT));
});

test('evaluateRestBenchWithJudge scores final answers when mode is answer', async () => {
  const calls: Record<string, unknown>[] = [];
  const server = await serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as { messages: Array<{ content: string }> };
    calls.push(JSON.parse(parsed.messages[1]!.content) as Record<string, unknown>);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: '{"verdict":"correct","reason":"satisfies the instruction"}' } }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    }));
  });
  try {
    const chat = createChatClient({ provider: 'deepseek', model: 'deepseek-chat', baseUrl: server.baseUrl });
    const tasks = [
      { id: 'a1', instruction: 'count movies', solution: ['GET /x'], answer: '3' },
      { id: 'a2', instruction: 'name director', solution: ['GET /y'] },
      { id: 'a3', instruction: 'flag exists', solution: ['GET /z'] },
      { id: 'a4', instruction: 'list titles', solution: ['GET /w'] },
      { id: 'a5', instruction: 'empty answer', solution: ['GET /e'] },
      { id: 'a6', instruction: 'unanswered task', solution: ['GET /u'] },
    ];
    const report = await evaluateRestBenchWithJudge({
      chat,
      tasks,
      mode: 'answer',
      predictions: { a1: 3, a2: { director: 'Sofia Coppola' }, a3: false, a4: ['A', 'B'], a5: '   ' },
    });
    assert.equal(report.schema, API_SKILL_JUDGE_SCHEMA);
    assert.equal(report.mode, 'answer');
    assert.equal(report.total, 6);
    assert.equal(report.judged, 4);
    assert.equal(report.correct, 4);
    assert.equal(report.rate, 4 / 6);
    assert.equal(calls.length, 4);
    assert.equal(report.tasks[5]!.judged, false);
    assert.deepEqual(calls[0], { instruction: 'count movies', finalAnswer: 3, referenceAnswer: '3' });
    assert.deepEqual(calls[1], { instruction: 'name director', finalAnswer: { director: 'Sofia Coppola' } });
    assert.deepEqual(calls[2], { instruction: 'flag exists', finalAnswer: false });
    assert.deepEqual(calls[3], { instruction: 'list titles', finalAnswer: ['A', 'B'] });
    assert.equal(report.tasks[4]!.judged, false);
    assert.equal(report.tasks[4]!.reason, 'no prediction');

    const skipped = await evaluateRestBenchWithJudge({
      chat,
      tasks,
      mode: 'answer',
      predictions: { a1: undefined, a2: null, a3: { toString() { return 'not-json-value'; } }, a4: Number.NaN, a5: () => 1 },
    });
    assert.equal(skipped.judged, 1);
    for (const index of [0, 1, 3, 4, 5]) assert.equal(skipped.tasks[index]!.judged, false);

    const pathReport = await evaluateRestBenchWithJudge({
      chat, tasks: [tasks[0]], predictions: { a1: ['GET /x'] }, mode: 'path',
    });
    assert.equal(pathReport.mode, 'path');
    assert.deepEqual(calls.at(-1)!.predictedPath, ['GET /x']);
  } finally {
    await server.close();
  }
});

test('evaluateRestBenchWithJudge refuses an unknown judge mode', async () => {
  const chat = createChatClient({ model: 'm', baseUrl: 'http://127.0.0.1:1' });
  await assert.rejects(() => evaluateRestBenchWithJudge({
    chat, tasks: TASKS, mode: 'score',
  }), isCode(API_SKILL_ERRORS.INPUT));
});
