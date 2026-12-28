import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, ApiSkillError, createChatClient } = __skills;
import {
  JUDGE_PORT_VERSION, JUDGE_PORT_VERDICTS, JUDGE_PORT_EVAL_SCHEMA, JUDGE_AUDIT_DEFAULTS,
  JUDGE_CALIBRATION_SCHEMA,
  JudgeError, judgePortDigest, adoptJudgePort, createHeuristicJudgePort,
  evaluateRestBenchWithJudgePort, wilsonUpper, auditJudgeEvaluation, measureJudgeCalibration,
  buildJudgeMessages, evaluateRestBenchWithJudge,
} from '../dist/index.js';

const isCode = (code: string) => (err: unknown): boolean =>
  err instanceof ApiSkillError && err.code === code;
const isJudgeCode = (code: string) => (err: unknown): boolean =>
  err instanceof JudgeError && err.code === code;

type JudgeContext = { mode: 'path' | 'answer'; swap: boolean };

function customPort(
  decide: (task: Record<string, unknown>, prediction: unknown, context: JudgeContext) => unknown,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const descriptor = {
    schema: JUDGE_PORT_VERSION,
    id: 'custom.judge',
    promptVersion: 'v2',
    promptTemplateHash: crypto.createHash('sha256').update('custom prompt').digest('hex'),
    modes: ['path', 'answer'],
    outputs: ['correct', 'incorrect', 'unresolved'],
    ...overrides,
  };
  return {
    id: descriptor.id,
    promptVersion: descriptor.promptVersion,
    promptTemplateHash: descriptor.promptTemplateHash,
    modes: descriptor.modes,
    outputs: descriptor.outputs,
    digest: judgePortDigest({
      schema: descriptor.schema,
      id: descriptor.id,
      promptVersion: descriptor.promptVersion,
      promptTemplateHash: descriptor.promptTemplateHash,
      modes: descriptor.modes,
      outputs: descriptor.outputs,
    }),
    decide,
  };
}

const okDecision = (verdict: string = 'correct', extra: Record<string, unknown> = {}) => ({
  verdict,
  correct: verdict === 'correct' ? true : verdict === 'incorrect' ? false : null,
  reason: 'custom verdict',
  ...extra,
});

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

interface SeenMessage {
  content: string;
  [key: string]: unknown;
}

test('heuristic judge port is a byte-equivalent default adapter for both modes', async () => {
  const seen: SeenMessage[][] = [];
  const server = await serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as { messages: SeenMessage[] };
    seen.push(parsed.messages);
    const payload = JSON.parse(parsed.messages[1]!.content) as Record<string, unknown>;
    const verdict = String(payload.instruction).includes('never-match') ? 'incorrect' : 'correct';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ verdict, reason: 'same goal' }) } }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    }));
  });
  try {
    const chat = createChatClient({ provider: 'deepseek', model: 'deepseek-chat', baseUrl: server.baseUrl });
    const port = createHeuristicJudgePort({ chat });
    assert.equal(Object.isFrozen(port), true);
    assert.equal(Object.isFrozen(port.modes), true);
    assert.equal(JUDGE_PORT_VERSION, 'operon.apiskill.judge-port/1');
    assert.deepEqual([...JUDGE_PORT_VERDICTS], ['correct', 'incorrect', 'unresolved']);
    assert.equal(port.id, 'operon.apiskill.heuristic');
    assert.equal(port.promptVersion, 'v1');
    assert.equal(port.promptTemplateHash.length, 64);
    assert.equal(port.digest, judgePortDigest({
      schema: JUDGE_PORT_VERSION,
      id: port.id,
      promptVersion: port.promptVersion,
      promptTemplateHash: port.promptTemplateHash,
      modes: [...port.modes],
      outputs: [...port.outputs],
    }));

    const tasks = [
      { id: 't1', instruction: 'find a movie', solution: ['GET /search', 'GET /movie/{id}'] },
      { id: 't2', instruction: 'never-match task', solution: ['GET /never'], answer: 'none' },
    ];
    const legacy = await evaluateRestBenchWithJudge({
      chat, tasks, predictions: { t1: ['GET /search', 'GET /movie/{id}'], t2: ['GET /other'] },
    });
    const viaPort = await evaluateRestBenchWithJudgePort({
      port, tasks, predictions: { t1: ['GET /search', 'GET /movie/{id}'], t2: ['GET /other'] },
      prefilter: 'none',
    });
    assert.equal(viaPort.schema, JUDGE_PORT_EVAL_SCHEMA);
    assert.equal(viaPort.judge.id, port.id);
    assert.equal(viaPort.judge.digest, port.digest);
    assert.equal(viaPort.judge.promptVersion, 'v1');
    assert.equal(legacy.total, viaPort.total);
    assert.equal(legacy.judged, viaPort.judged);
    assert.equal(legacy.correct, viaPort.correct);
    assert.equal(legacy.rate, viaPort.rate);
    assert.equal(legacy.judgedRate, viaPort.judgedRate);
    assert.equal(viaPort.unresolved, 0);
    assert.equal(viaPort.incorrect, 1);
    for (let index = 0; index < legacy.tasks.length; index += 1) {
      const left = legacy.tasks[index];
      const right = viaPort.tasks[index]!;
      assert.deepEqual(
        { id: right.id, verdict: right.verdict, correct: right.correct, reason: right.reason, judged: right.judged },
        left,
      );
      assert.equal(right.source, 'judge');
      assert.equal(right.judgeCalls, 1);
    }
    assert.deepEqual(seen[0], buildJudgeMessages(tasks[0], ['GET /search', 'GET /movie/{id}'], { mode: 'path' }));
    assert.deepEqual(JSON.parse(seen[0]![1]!.content), {
      instruction: tasks[0]!.instruction,
      referencePath: ['GET /search', 'GET /movie/{}'],
      predictedPath: ['GET /search', 'GET /movie/{}'],
    });

    // answer mode golden payload and deterministic normalized equality
    const answerPort = createHeuristicJudgePort({ chat, id: 'operon.answer', promptVersion: 'v3' });
    assert.equal(answerPort.id, 'operon.answer');
    assert.equal(answerPort.promptVersion, 'v3');
    const answerTasks = [
      { id: 'a1', instruction: 'never-match answer', solution: ['GET /x'], answer: '  3 Movies ' },
      { id: 'a2', instruction: 'second', solution: ['GET /y'], answer: 'three movies' },
    ];
    const answerReport = await evaluateRestBenchWithJudgePort({
      port: answerPort, mode: 'answer', tasks: answerTasks,
      predictions: { a1: '3 movies', a2: 'Different' },
    });
    assert.equal(answerReport.total, 2);
    assert.equal(answerReport.prefilter.hits, 1);
    assert.equal(answerReport.prefilter.hitRate, 0.5);
    assert.equal(answerReport.tasks[0]!.source, 'deterministic');
    assert.equal(answerReport.tasks[0]!.verdict, 'correct');
    assert.equal(answerReport.tasks[0]!.judgeCalls, 0);
    assert.equal(answerReport.tasks[1]!.source, 'judge');
    assert.equal(answerReport.tasks[1]!.judged, true);
    assert.equal(answerReport.judge.id, 'operon.answer');

    // legacy answer mode still equals the port without prefilter
    const legacyAnswer = await evaluateRestBenchWithJudge({
      chat, mode: 'answer', tasks: answerTasks, predictions: { a1: '3 movies', a2: 'Different' },
    });
    const portAnswer = await evaluateRestBenchWithJudgePort({
      port: answerPort, mode: 'answer', tasks: answerTasks, predictions: { a1: '3 movies', a2: 'Different' },
      prefilter: 'none',
    });
    assert.equal(legacyAnswer.judged, portAnswer.judged);
    assert.equal(legacyAnswer.correct, portAnswer.correct);
    assert.equal(legacyAnswer.tasks[0]!.verdict, portAnswer.tasks[0]!.verdict);
    assert.deepEqual(JSON.parse(seen.at(-1)![1]!.content), {
      instruction: 'second', finalAnswer: 'Different', referenceAnswer: 'three movies',
    });

    // heuristic swap keeps the question and exchanges the two compared sides
    const swapPath = await port.decide(tasks[0]!, ['GET /search'], { mode: 'path', swap: true });
    assert.equal(swapPath.verdict, 'correct');
    assert.equal(swapPath.judge!.digest, port.digest);
    assert.deepEqual(JSON.parse(seen.at(-1)![1]!.content), {
      instruction: tasks[0]!.instruction,
      referencePath: ['GET /search'],
      predictedPath: ['GET /search', 'GET /movie/{}'],
    });
    const swapTask = { id: 'swap', instruction: 'swap answer', solution: ['GET /s'], answer: 'three movies' };
    const swapAnswer = await answerPort.decide(swapTask, '3 movies', { mode: 'answer', swap: true });
    assert.equal(swapAnswer.verdict, 'correct');
    assert.deepEqual(JSON.parse(seen.at(-1)![1]!.content), {
      instruction: 'swap answer',
      finalAnswer: 'three movies',
      referenceAnswer: '3 movies',
    });
    // answer task without a reference answer has nothing to swap
    const noReference = await answerPort.decide({ instruction: 'x', solution: ['GET /x'] }, 'answer', { mode: 'answer', swap: true });
    assert.equal(noReference.verdict, 'correct');
    assert.deepEqual(JSON.parse(seen.at(-1)![1]!.content), { instruction: 'x', finalAnswer: 'answer' });

    await assert.rejects(() => port.decide(
      tasks[0]!, ['GET /x'],
      null as unknown as Parameters<typeof port.decide>[2],
    ), isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(() => port.decide(
      tasks[0]!, ['GET /x'],
      5 as unknown as Parameters<typeof port.decide>[2],
    ), isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(() => port.decide(
      null as unknown as Parameters<typeof port.decide>[0], 'x', { mode: 'answer', swap: true },
    ), isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(() => port.decide(
      null as unknown as Parameters<typeof port.decide>[0], ['GET /search'], { mode: 'path', swap: true },
    ), isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(() => port.decide(tasks[0]!, undefined, { mode: 'path' }), isCode(API_SKILL_ERRORS.INPUT));
  } finally {
    await server.close();
  }
});

test('judge port adoption validates every descriptor field and recomputes its digest', () => {
  assert.equal(JUDGE_AUDIT_DEFAULTS.minKappa, 0.7);
  assert.throws(() => judgePortDigest(null), isJudgeCode('E_JUDGE_PORT_INVALID'));
  assert.throws(() => adoptJudgePort(null), isJudgeCode('E_JUDGE_PORT_INVALID'));
  assert.throws(() => adoptJudgePort({}), isJudgeCode('E_JUDGE_PORT_INVALID'));
  const decide = async () => okDecision();
  const bad = [
    { id: '  ' },
    { promptVersion: '' },
    { promptVersion: 5 },
    { promptTemplateHash: 'zz' },
    { promptTemplateHash: undefined },
    { modes: 'path' },
    { modes: [] },
    { modes: ['path', 'other'] },
    { modes: ['path', 'path'] },
    { outputs: 'correct' },
    { outputs: [] },
    { outputs: ['maybe'] },
    { outputs: ['correct', 'correct'] },
    { decide: 'no' },
    { digest: 'wrong' },
  ];
  for (const override of bad) {
    const base = customPort(decide, override);
    if (override.digest !== undefined) base.digest = override.digest;
    if (override.decide !== undefined) base.decide = override.decide;
    assert.throws(() => adoptJudgePort(base), isJudgeCode('E_JUDGE_PORT_INVALID'), JSON.stringify(override));
  }
  const valid = adoptJudgePort(customPort(decide));
  assert.equal(Object.isFrozen(valid), true);
  assert.equal(Object.isFrozen(valid.modes), true);
  assert.equal(Object.isFrozen(valid.outputs), true);
  assert.throws(() => createHeuristicJudgePort(
    null as unknown as Parameters<typeof createHeuristicJudgePort>[0],
  ), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createHeuristicJudgePort({ chat: null }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createHeuristicJudgePort({ chat: {} }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createHeuristicJudgePort({ chat: { chat() {} }, id: '' }), isJudgeCode('E_JUDGE_PORT_INVALID'));
});

test('evaluateRestBenchWithJudgePort validates options, prefilter and unresolved decisions', async () => {
  const decide = async () => okDecision('unresolved');
  const port = customPort(decide);
  await assert.rejects(() => evaluateRestBenchWithJudgePort(
    null as unknown as Parameters<typeof evaluateRestBenchWithJudgePort>[0],
  ), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudgePort({}), isJudgeCode('E_JUDGE_PORT_INVALID'));
  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port, tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }], predictions: [],
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port, tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }], prefilter: 'fuzzy',
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port, tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }], swapCheck: 'yes',
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port, tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }], swapCheck: true, markFlipUnresolved: 1,
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port, tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }], strictBudget: 'no',
  }), isCode(API_SKILL_ERRORS.INPUT));
  for (const budget of [null, 5, { maxCalls: -1 }, { maxCalls: 1.5 }]) {
    await assert.rejects(() => evaluateRestBenchWithJudgePort({
      port, tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }], budget,
    }), isCode(API_SKILL_ERRORS.INPUT));
  }
  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port, tasks: [],
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port,
    tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }, { id: 'a', instruction: 'y', solution: ['GET /b'] }],
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port, tasks: [{ id: 'a', instruction: ' ', solution: ['GET /a'] }],
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port, tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }], mode: 'wrong',
  }), isCode(API_SKILL_ERRORS.INPUT));

  const tasks = [
    { id: 'd', instruction: 'deterministic', solution: ['GET /a'] },
    { id: 'u', instruction: 'unresolved', solution: ['GET /b'] },
    { id: 'm', instruction: 'missing', solution: ['GET /c'] },
  ];
  const report = await evaluateRestBenchWithJudgePort({
    port, tasks, predictions: { d: ['GET /a'], u: ['GET /x'] },
  });
  assert.equal(report.total, 3);
  assert.equal(report.judged, 1);
  assert.equal(report.correct, 1);
  assert.equal(report.incorrect, 1);
  assert.equal(report.unresolved, 1);
  assert.equal(report.rate, 1 / 3);
  assert.equal(report.judgedRate, 1 / 3);
  assert.equal(report.unresolvedRate, 1 / 3);
  assert.deepEqual(report.sourceCounts, { deterministic: 1, judge: 1, none: 1, budget: 0 });
  assert.equal(report.prefilter.hits, 1);
  assert.equal(report.budget.maxCalls, null);
  assert.equal(report.budget.calls, 1);
  assert.equal(report.budget.exhausted, false);
  assert.equal(report.swap.enabled, false);
  assert.equal(report.swap.checked, 0);
  assert.equal(report.swap.flipRate, 0);
  assert.equal(report.swap.bias, 0);
  assert.equal(report.tasks[1]!.verdict, 'unresolved');
  assert.equal(report.tasks[1]!.correct, null);
  assert.equal(report.tasks[2]!.reason, 'no prediction');

  // answer mode prefilter covers missing reference answers and unequal values
  const answerReport = await evaluateRestBenchWithJudgePort({
    port, mode: 'answer',
    tasks: [
      { id: 'n', instruction: 'no ref', solution: ['GET /a'] },
      { id: 'z', instruction: 'null ref', solution: ['GET /b'], answer: null },
      { id: 'd', instruction: 'diff', solution: ['GET /c'], answer: 'gold' },
    ],
    predictions: { n: 'x', z: 'x', d: { value: 1 } },
  });
  assert.equal(answerReport.judged, 3);
  assert.equal(answerReport.prefilter.hits, 0);

  // path mode prefilter skips non-string non-array predictions and non-matching shapes
  const pathReport = await evaluateRestBenchWithJudgePort({
    port,
    tasks: [
      { id: 'n', instruction: 'number prediction', solution: ['GET /a'] },
      { id: 'w', instruction: 'wrong path', solution: ['GET /b'] },
    ],
    predictions: { n: 7, w: ['GET /other'] },
  });
  assert.equal(pathReport.prefilter.hits, 0);
  assert.equal(pathReport.judged, 2);

  // prefilter disabled sends even exact matches to the port
  const noneReport = await evaluateRestBenchWithJudgePort({
    port, prefilter: 'none',
    tasks: [{ id: 'd', instruction: 'deterministic', solution: ['GET /a'] }],
    predictions: { d: ['GET /a'] },
  });
  assert.equal(noneReport.prefilter.mode, 'none');
  assert.equal(noneReport.prefilter.hits, 0);
  assert.equal(noneReport.judged, 1);
});

test('judge port budget exhaustion, strict mode and swap controls are explicit', async () => {
  const contexts: JudgeContext[] = [];
  let flip = true;
  const port = customPort(async (task, _prediction, ctx) => {
    contexts.push(ctx);
    if (task.id === 'u') return okDecision('unresolved');
    return flip ? okDecision(ctx.swap ? 'incorrect' : 'correct') : okDecision('correct');
  });
  const tasks = [
    { id: 'a', instruction: 'one', solution: ['GET /x'] },
    { id: 'b', instruction: 'two', solution: ['GET /y'] },
    { id: 'c', instruction: 'three', solution: ['GET /z'] },
  ];
  const predictions = { a: ['GET /q'], b: ['GET /q'], c: ['GET /q'] };
  const exhausted = await evaluateRestBenchWithJudgePort({
    port, tasks, predictions, budget: { maxCalls: 1 },
  });
  assert.equal(exhausted.budget.maxCalls, 1);
  assert.equal(exhausted.budget.calls, 1);
  assert.equal(exhausted.budget.exhausted, true);
  assert.equal(exhausted.judged, 1);
  assert.equal(exhausted.unresolved, 2);
  assert.equal(exhausted.tasks[0]!.judged, true);
  assert.equal(exhausted.tasks[1]!.budgetExhausted, true);
  assert.equal(exhausted.tasks[2]!.source, 'budget');
  assert.equal(exhausted.tasks[1]!.judgeCalls, 0);

  const zeroBudget = await evaluateRestBenchWithJudgePort({
    port, tasks, predictions, budget: { maxCalls: 0 },
  });
  assert.equal(zeroBudget.budget.calls, 0);
  assert.equal(zeroBudget.unresolved, 3);
  assert.equal(zeroBudget.judged, 0);
  assert.equal(zeroBudget.tasks[0]!.budgetExhausted, true);

  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port, tasks, predictions, budget: { maxCalls: 0 }, strictBudget: true,
  }), (err) => err instanceof JudgeError && err.code === 'E_JUDGE_BUDGET_EXHAUSTED'
    && err.details.maxCalls === 0 && err.details.calls === 0);

  // swap check reports flips and bias, and can mark flipped items unresolved
  contexts.length = 0;
  flip = true;
  const swapped = await evaluateRestBenchWithJudgePort({
    port, tasks: [tasks[0]], predictions, swapCheck: true,
  });
  assert.equal(swapped.swap.enabled, true);
  assert.equal(swapped.swap.checked, 1);
  assert.equal(swapped.swap.flips, 1);
  assert.equal(swapped.swap.flipRate, 1);
  assert.equal(swapped.swap.bias, 1);
  assert.equal(swapped.tasks[0]!.judgeCalls, 2);
  assert.equal(swapped.tasks[0]!.verdict, 'correct');
  assert.deepEqual(swapped.tasks[0]!.swap, { checked: true, verdict: 'incorrect', correct: false, flipped: true });
  assert.deepEqual(contexts, [{ mode: 'path', swap: false }, { mode: 'path', swap: true }]);

  const marked = await evaluateRestBenchWithJudgePort({
    port, tasks: [tasks[0]], predictions, swapCheck: true, markFlipUnresolved: true,
  });
  assert.equal(marked.tasks[0]!.verdict, 'unresolved');
  assert.equal(marked.tasks[0]!.correct, null);
  assert.equal(marked.tasks[0]!.reason, 'position-flip');
  assert.equal(marked.unresolved, 1);
  assert.equal(marked.correct, 0);

  // no flip: swapped verdict agrees
  flip = false;
  const agreed = await evaluateRestBenchWithJudgePort({
    port, tasks: [tasks[0]], predictions, swapCheck: true,
  });
  assert.equal(agreed.swap.flips, 0);
  assert.equal(agreed.swap.checked, 1);
  assert.equal(agreed.swap.bias, 0);
  assert.equal((agreed.tasks[0]!.swap as { correct: boolean }).correct, true);

  // swap budget exhaustion stops before the second call
  flip = true;
  const swapBudget = await evaluateRestBenchWithJudgePort({
    port, tasks: [tasks[0]], predictions, swapCheck: true, budget: { maxCalls: 1 },
  });
  assert.equal(swapBudget.tasks[0]!.verdict, 'unresolved');
  assert.equal(swapBudget.tasks[0]!.judgeCalls, 1);
  assert.equal((swapBudget.tasks[0]!.swap as { checked: boolean }).checked, false);
  assert.equal((swapBudget.tasks[0]!.swap as { reason: string }).reason, 'budget');
  assert.equal(swapBudget.budget.exhausted, true);
  await assert.rejects(() => evaluateRestBenchWithJudgePort({
    port, tasks: [tasks[0]], predictions, swapCheck: true, budget: { maxCalls: 1 }, strictBudget: true,
  }), isJudgeCode('E_JUDGE_BUDGET_EXHAUSTED'));

  // unresolved decisions aggregate without counting as correct
  const unresolvedReport = await evaluateRestBenchWithJudgePort({
    port, tasks: [tasks[0], { id: 'u', instruction: 'two', solution: ['GET /y'] }],
    predictions: { a: ['GET /q'], u: ['GET /q'] }, swapCheck: true,
  });
  assert.equal(unresolvedReport.unresolved, 1);
  assert.equal(unresolvedReport.judged, 2);
});

test('judge port rejects malformed decisions from a host adapter', async () => {
  const tasks = [{ id: 'a', instruction: 'x', solution: ['GET /a'] }];
  const predictions = { a: ['GET /q'] };
  const invalid = [
    null,
    { verdict: 'maybe', correct: false, reason: '' },
    { verdict: 'correct', correct: false, reason: '' },
    { verdict: 'unresolved', correct: false, reason: '' },
    { verdict: 'correct', correct: true, reason: 5 },
    { verdict: 'correct', correct: true, reason: '', score: 1.5 },
    { verdict: 'correct', correct: true, reason: '', score: Number.NaN },
    { verdict: 'correct', correct: true, reason: '', score: 'high' },
    { verdict: 'correct', correct: true, reason: '', evidence: 'x' },
  ];
  for (const decision of invalid) {
    const port = customPort(async () => decision);
    await assert.rejects(() => evaluateRestBenchWithJudgePort({ port, tasks, predictions }),
      isJudgeCode('E_JUDGE_PORT_INVALID'), JSON.stringify(decision));
  }
  const rich = await evaluateRestBenchWithJudgePort({
    port: customPort(async () => okDecision('correct', {
      score: 0.9, evidence: [{ field: 'path', value: ['GET /a'] }],
    })),
    tasks, predictions,
  });
  assert.equal(rich.tasks[0]!.score, 0.9);
  assert.deepEqual(rich.tasks[0]!.evidence, [{ field: 'path', value: ['GET /a'] }]);
  const unknown = await evaluateRestBenchWithJudgePort({
    port: customPort(async () => ({ verdict: 'correct', correct: true, reason: 'r' })),
    tasks, predictions,
  });
  assert.equal('score' in unknown.tasks[0]!, false);
  assert.equal('evidence' in unknown.tasks[0]!, false);
});

test('wilsonUpper and the fail-closed judge audit gate enforce every condition', () => {
  assert.throws(() => wilsonUpper(1.5, 10), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => wilsonUpper(0, 0), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => wilsonUpper(5, 4), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => wilsonUpper(-1, 4), isCode(API_SKILL_ERRORS.INPUT));
  assert.equal(wilsonUpper(0, 40) < 0.1, true);
  assert.equal(wilsonUpper(5, 40) > 0.1, true);

  const hash = crypto.createHash('sha256').update('judge prompt').digest('hex');
  const descriptor = {
    schema: JUDGE_PORT_VERSION,
    id: 'calibrated.judge',
    promptVersion: '9',
    promptTemplateHash: hash,
    modes: ['path', 'answer'],
    outputs: ['correct', 'incorrect', 'unresolved'],
  };
  const digest = judgePortDigest(descriptor);
  const base = {
    judge: {
      ...descriptor,
      digest,
      calibration: { kappa: 0.82, n: 40, falseAccepts: 0, positionFlipRate: 0.05 },
    },
    interval: { delta: 0.08, low: 0.02, high: 0.14, method: 'paired-bootstrap', resamples: 10000 },
  };
  const pass = auditJudgeEvaluation(base);
  assert.equal(pass.ok, true);
  assert.equal(pass.code, null);
  assert.deepEqual(pass.failures, []);
  assert.deepEqual(pass.checks, {
    identity: true, calibration: true, position: true, falseAccept: true, significance: true,
  });
  assert.equal(Object.isFrozen(pass), true);

  assert.throws(() => auditJudgeEvaluation(
    base, null as unknown as Parameters<typeof auditJudgeEvaluation>[1],
  ), isCode(API_SKILL_ERRORS.INPUT));
  const noReport = auditJudgeEvaluation(null);
  assert.equal(noReport.ok, false);
  assert.equal(noReport.code, 'E_JUDGE_AUDIT_FAILED');
  assert.deepEqual(noReport.failures, [
    'judge-identity', 'judge-calibration', 'judge-position', 'judge-false-accept', 'judge-significance',
  ]);

  const failureCases: Array<[string, unknown]> = [
    ['judge-identity', { ...base, judge: { ...base.judge, digest: '0'.repeat(64) } }],
    ['judge-identity', { ...base, judge: { ...base.judge, id: ' ' } }],
    ['judge-identity', { ...base, judge: { ...base.judge, modes: 'path' } }],
    ['judge-calibration', { ...base, judge: { ...base.judge, calibration: { ...base.judge.calibration, kappa: 0.5 } } }],
    ['judge-calibration', { ...base, judge: { ...base.judge, calibration: { ...base.judge.calibration, n: 20 } } }],
    ['judge-calibration', { ...base, judge: { ...base.judge, calibration: { ...base.judge.calibration, n: 40.5 } } }],
    ['judge-position', { ...base, judge: { ...base.judge, calibration: { ...base.judge.calibration, positionFlipRate: 0.2 } } }],
    ['judge-position', { ...base, judge: { ...base.judge, calibration: { ...base.judge.calibration, positionFlipRate: -0.1 } } }],
    ['judge-false-accept', { ...base, judge: { ...base.judge, calibration: { ...base.judge.calibration, falseAccepts: 5 } } }],
    ['judge-false-accept', { ...base, judge: { ...base.judge, calibration: { ...base.judge.calibration, falseAccepts: 41 } } }],
    ['judge-false-accept', { ...base, judge: { ...base.judge, calibration: { ...base.judge.calibration, falseAccepts: undefined } } }],
    ['judge-false-accept', { ...base, judge: { ...base.judge, calibration: { ...base.judge.calibration, n: 10 } } }],
    ['judge-significance', { ...base, interval: { low: 0 } }],
    ['judge-significance', { ...base, interval: null }],
    ['judge-significance', { ...base, interval: { low: Number.NaN } }],
    ['judge-calibration', { ...base, judge: { ...base.judge, calibration: null } }],
  ];
  for (const [expected, evaluation] of failureCases) {
    const result = auditJudgeEvaluation(evaluation);
    assert.equal(result.ok, false);
    assert.equal(result.failures.includes(expected), true, expected);
  }
  const optional = auditJudgeEvaluation({ ...base, interval: null }, { requireSignificance: false });
  assert.equal(optional.ok, true);
  assert.equal(optional.checks.significance, true);
  const missingCalibration = auditJudgeEvaluation({ ...base, judge: { ...base.judge, calibration: undefined } });
  assert.deepEqual(missingCalibration.checks,
    { identity: true, calibration: false, position: false, falseAccept: false, significance: true });
});

test('judge calibration measures agreement, kappa, false accepts and position stability', () => {
  assert.equal(JUDGE_CALIBRATION_SCHEMA, 'operon.apiskill.judge-calibration/v1');
  const items = [
    // gold true, judged correct, swap agrees
    { gold: true, verdict: 'correct', swappedVerdict: 'correct' },
    // gold true, judged correct, swap flips
    { gold: true, verdict: 'correct', swappedVerdict: 'incorrect' },
    // gold false, judged incorrect, swap flips to correct
    { gold: false, verdict: 'incorrect', swappedVerdict: 'correct' },
    // gold true, judged incorrect (false reject)
    { gold: true, verdict: 'incorrect' },
    // gold true, judged correct
    { gold: true, verdict: 'correct' },
    // gold true, judged correct
    { gold: true, verdict: 'correct' },
    // gold true, judged correct
    { gold: true, verdict: 'correct' },
    // gold false, judged incorrect
    { gold: false, verdict: 'incorrect' },
    // gold false, judged correct (false accept)
    { gold: false, verdict: 'correct' },
    // gold true, unresolved (abstain), swap says correct (position flip)
    { gold: true, verdict: 'unresolved', swappedVerdict: 'correct' },
  ];
  const report = measureJudgeCalibration({ items });
  assert.deepEqual(report, {
    schema: JUDGE_CALIBRATION_SCHEMA,
    n: 10,
    decided: 9,
    abstainRate: 0.1,
    agreement: 7 / 9,
    kappa: 0.5,
    falseAccepts: 1,
    falseAcceptUpper: wilsonUpper(1, 10),
    position: { checked: 4, flips: 3, flipRate: 0.75, bias: 0.25 },
    calibration: { kappa: 0.5, n: 10, falseAccepts: 1, positionFlipRate: 0.75 },
  });
  assert.equal(Object.isFrozen(report), true);
  assert.equal(Object.isFrozen(report.position), true);
  assert.equal(Object.isFrozen(report.calibration), true);

  // Every unresolved item abstains: no decision, no position sample, no divide by zero.
  const abstain = measureJudgeCalibration({
    items: [{ gold: true, verdict: 'unresolved' }, { gold: false, verdict: 'unresolved' }],
  });
  assert.equal(abstain.decided, 0);
  assert.equal(abstain.abstainRate, 1);
  assert.equal(abstain.agreement, 0);
  assert.equal(abstain.kappa, 0);
  assert.equal(abstain.falseAccepts, 0);
  assert.deepEqual(abstain.position, { checked: 0, flips: 0, flipRate: 0, bias: 0 });

  // A single-class sample has undefined kappa; it fails closed as zero.
  const degenerate = measureJudgeCalibration({
    items: [{ gold: true, verdict: 'correct' }, { gold: true, verdict: 'correct' }],
  });
  assert.equal(degenerate.agreement, 1);
  assert.equal(degenerate.kappa, 0);
  const allNegative = measureJudgeCalibration({
    items: [{ gold: false, verdict: 'incorrect' }, { gold: false, verdict: 'incorrect' }],
  });
  assert.equal(allNegative.kappa, 0);

  // Invalid inputs are refused before any arithmetic.
  for (const bad of [null, {}, { items: [] }, { items: 'x' }, { items: [null] },
    { items: [{ gold: 'yes', verdict: 'correct' }] },
    { items: [{ gold: true, verdict: 'maybe' }] },
    { items: [{ gold: true, verdict: 'correct', swappedVerdict: 'maybe' }] },
    { items: [{ gold: true, verdict: 'correct', swappedVerdict: null }] }]) {
    assert.throws(() => measureJudgeCalibration(
      bad as unknown as Parameters<typeof measureJudgeCalibration>[0],
    ), isCode(API_SKILL_ERRORS.INPUT), JSON.stringify(bad));
  }
  assert.throws(() => measureJudgeCalibration(), isCode(API_SKILL_ERRORS.INPUT));

  // A calibrated audit feeds the release gate without hand-written calibration fields.
  const calibratedItems: Array<{ gold: boolean; verdict: string; swappedVerdict?: string }> = [];
  for (let index = 0; index < 25; index += 1) calibratedItems.push({ gold: true, verdict: 'correct' });
  for (let index = 0; index < 15; index += 1) calibratedItems.push({ gold: false, verdict: 'incorrect' });
  for (let index = 0; index < 20; index += 1) {
    calibratedItems[index]!.swappedVerdict =
      index === 0 ? 'incorrect' : calibratedItems[index]!.verdict;
  }
  const calibrated = measureJudgeCalibration({ items: calibratedItems });
  assert.equal(calibrated.kappa, 1);
  assert.equal(calibrated.position.flipRate, 0.05);
  const descriptor = {
    schema: JUDGE_PORT_VERSION,
    id: 'calibrated.judge',
    promptVersion: '1',
    promptTemplateHash: crypto.createHash('sha256').update('calibration prompt').digest('hex'),
    modes: ['path', 'answer'],
    outputs: ['correct', 'incorrect', 'unresolved'],
  };
  const audit = auditJudgeEvaluation({
    judge: { ...descriptor, digest: judgePortDigest(descriptor), calibration: calibrated.calibration },
    interval: { delta: 0.05, low: 0.01, high: 0.09, method: 'paired-bootstrap', resamples: 10000 },
  });
  assert.equal(audit.ok, true);
  assert.equal(audit.code, null);
});
