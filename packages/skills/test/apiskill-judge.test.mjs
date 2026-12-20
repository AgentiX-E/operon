import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  API_SKILL_ERRORS, ApiSkillError, PlannerError, API_SKILL_JUDGE_SCHEMA,
  createChatClient, buildJudgeMessages, parseJudgeVerdict, evaluateRestBenchWithJudge,
} from '../src/index.mjs';

const isCode = (code) => (err) => err instanceof ApiSkillError && err.code === code;

const TASKS = [
  { id: 't1', instruction: 'find trending movies by director', solution: ['GET /trending', 'GET /credits'] },
  { id: 't2', instruction: 'list songs of an artist', solution: ['GET /search'] },
  { id: 't3', instruction: 'create a playlist', solution: ['GET /me', 'POST /playlists'] },
  { id: 't4', instruction: 'empty prediction task', solution: ['GET /x'] },
];

async function serve(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

test('buildJudgeMessages builds frozen system and user messages', () => {
  const messages = buildJudgeMessages(TASKS[0], ['GET /trending?window=day', 'GET /credits']);
  assert.equal(Object.isFrozen(messages), true);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[1].role, 'user');
  const payload = JSON.parse(messages[1].content);
  assert.equal(payload.instruction, TASKS[0].instruction);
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
  const calls = [];
  const server = await serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    const payload = JSON.parse(parsed.messages[1].content);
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
    assert.equal(report.tasks[3].judged, false);
    assert.equal(report.tasks[3].verdict, 'incorrect');
    assert.equal(report.tasks[3].reason, 'no prediction');
    assert.deepEqual(chat.stats().totalTokens, 75);

    const mixed = await evaluateRestBenchWithJudge({
      chat,
      tasks: [{ id: 'x', instruction: 'never-match instruction', solution: ['GET /a'] }],
      predictions: { x: ['GET /b'] },
    });
    assert.equal(mixed.correct, 0);
    assert.equal(mixed.rate, 0);
    assert.equal(mixed.tasks[0].verdict, 'incorrect');

    const noPrediction = await evaluateRestBenchWithJudge({
      chat, tasks: TASKS,
      predictions: { t1: '   ', t2: null, t3: [], t4: undefined },
    });
    assert.equal(noPrediction.judged, 0);
    assert.equal(noPrediction.correct, 0);
    assert.equal(noPrediction.tasks[0].judged, false);
    assert.equal(noPrediction.tasks[2].judged, false);

    const absent = await evaluateRestBenchWithJudge({ chat, tasks: TASKS, predictions: {} });
    assert.equal(absent.judged, 0);
    assert.equal(absent.tasks.every((task) => task.judged === false && task.reason === 'no prediction'), true);
  } finally {
    await server.close();
  }
});

test('evaluateRestBenchWithJudge validates options, tasks and predictions', async () => {
  const chat = createChatClient({ model: 'm', baseUrl: 'http://127.0.0.1:1' });
  await assert.rejects(() => evaluateRestBenchWithJudge(null), isCode(API_SKILL_ERRORS.INPUT));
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
