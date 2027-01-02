import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMORY_QA_JUDGE_TEMPLATES, MEMORY_QA_READER_PROMPTS, MEMORY_QA_READER_PROMPT_NAMES,
  MEMORY_QA_READER_COT_SYSTEM, MEMORY_QA_READER_STRICT_SYSTEM, MEMORY_QA_READER_SYSTEM,
  MEMORY_QA_READER_TEMPORAL_SYSTEM,
  buildLongMemEvalJudgePrompt,
  buildReaderMessages, isMemoryQaReaderPrompt, loCoMoExactMatch, loCoMoTokenF1,
  extractLoCoMoAnswer, memoryQaPromptDigests, normalizeLoCoMoAnswer, pairedExactMcNemar, parseJudgeVerdict,
  scoreLoCoMoAnswer, summarizeBinary, wilsonInterval,
} from '../dist/index.js';

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'NO_THROW';
};

test('normalizeLoCoMoAnswer matches the upstream normalization', () => {
  assert.equal(normalizeLoCoMoAnswer('The Cat, a Dog and a Bird!'), 'cat dog bird');
  assert.equal(normalizeLoCoMoAnswer('  7 May, 2023  '), '7 may 2023');
  assert.equal(normalizeLoCoMoAnswer('---'), '');
});

test('loCoMoTokenF1 and exact match cover empty and multiset cases', () => {
  assert.equal(loCoMoTokenF1('blue', 'blue'), 1);
  assert.ok(Math.abs(loCoMoTokenF1('dark blue', 'blue') - 2 / 3) < 1e-12);
  assert.equal(loCoMoTokenF1('red', 'blue'), 0);
  assert.equal(loCoMoTokenF1('', ''), 1);
  assert.equal(loCoMoTokenF1('x', ''), 0);
  assert.equal(loCoMoTokenF1('', 'blue'), 0);
  assert.ok(Math.abs(loCoMoTokenF1('blue blue', 'blue') - 2 / 3) < 1e-12);
  assert.equal(loCoMoExactMatch('blue red', 'red blue'), true);
  assert.equal(loCoMoExactMatch('blue blue', 'blue'), true);
  assert.equal(loCoMoExactMatch('blue', 'blue red'), false);
  assert.equal(loCoMoExactMatch('blue', 'red'), false);
});

test('scoreLoCoMoAnswer applies the category 5 abstention rule', () => {
  const abstained = scoreLoCoMoAnswer(5, 'No information available.', null);
  assert.deepEqual({ ...abstained }, {
    f1: null, exact: null, abstained: true, correct: true,
  });
  assert.equal(scoreLoCoMoAnswer(5, 'This was NOT MENTIONED', null).correct, true);
  assert.equal(scoreLoCoMoAnswer(5, 'a red car', null).correct, false);
  const scored = scoreLoCoMoAnswer(1, 'agencies adoption', 'Adoption agencies');
  assert.equal(scored.exact, true);
  assert.equal(scored.f1, 1);
  assert.equal(scored.abstained, false);
  assert.equal(codeOf(() => scoreLoCoMoAnswer(2, 'x', null)), 'E_MEMORY_QA_INPUT');
});

test('extractLoCoMoAnswer takes the final answer line of a chain-of-note prediction', () => {
  assert.equal(extractLoCoMoAnswer('Target'), 'Target');
  assert.equal(extractLoCoMoAnswer('Step 1: list the coupons.\nStep 2: match the store.\n\n**Answer:** Target'), 'Target');
  assert.equal(extractLoCoMoAnswer('- Final answer: 7'), '7');
  assert.equal(extractLoCoMoAnswer('reasoning over entries\n\nFebruary 14th'), 'February 14th');
  assert.equal(extractLoCoMoAnswer('   '), '');
  assert.equal(extractLoCoMoAnswer('**'), '**');
  assert.equal(extractLoCoMoAnswer('reasoning\n**Answer:** '), '**Answer:**');
});

test('wilsonInterval and summarizeBinary report confidence intervals', () => {
  assert.deepEqual({ ...wilsonInterval(0, 0) }, { low: 0, high: 1 });
  const perfect = wilsonInterval(8, 8);
  assert.ok(Math.abs(perfect.low - 0.6756) < 1e-3);
  assert.equal(perfect.high, 1);
  assert.equal(codeOf(() => wilsonInterval(1, -1)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => wilsonInterval(1, 1.5)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => wilsonInterval(-1, 2)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => wilsonInterval(3, 2)), 'E_MEMORY_QA_INPUT');
  assert.deepEqual({ ...summarizeBinary([]) }, {
    n: 0, correct: 0, rate: 0, wilson95: { low: 0, high: 1 },
  });
  const mixed = summarizeBinary([true, false, true]);
  assert.equal(mixed.n, 3);
  assert.equal(mixed.correct, 2);
  assert.ok(Math.abs(mixed.rate - 2 / 3) < 1e-12);
});

test('pairedExactMcNemar computes exact two-sided p-values', () => {
  assert.equal(codeOf(() => pairedExactMcNemar([true], [true, false])), 'E_MEMORY_QA_INPUT');
  assert.deepEqual({ ...pairedExactMcNemar([true, false], [true, false]) }, {
    leftOnly: 0, rightOnly: 0, pValue: 1,
  });
  assert.deepEqual({ ...pairedExactMcNemar([true], [false]) }, {
    leftOnly: 1, rightOnly: 0, pValue: 1,
  });
  assert.equal(pairedExactMcNemar(
    [true, true, true, true, true], [false, false, false, false, false],
  ).pValue, 0.0625);
  assert.equal(pairedExactMcNemar(
    [true, true, true, false], [false, false, false, true],
  ).pValue, 0.625);
  assert.equal(pairedExactMcNemar([false, true], [true, false]).leftOnly, 1);
});

test('reader messages and judge prompts are pinned templates', () => {
  const empty = buildReaderMessages([], 'What happened?');
  assert.equal(empty[0]?.content, MEMORY_QA_READER_SYSTEM);
  assert.match(empty[1]?.content ?? '', /\(no memory entries\)/);
  const filled = buildReaderMessages([{ id: 'D1:1', text: 'blue sky' }], 'Color?');
  assert.match(filled[1]?.content ?? '', /\[D1:1\] blue sky/);
  const ku = buildLongMemEvalJudgePrompt({
    questionType: 'knowledge-update',
    question: 'Q?',
    answer: 'A',
    response: 'R',
    abstention: false,
  });
  assert.ok(ku.includes('updated answer is the required answer'));
  assert.ok(ku.includes('Question: Q?'));
  const abs = buildLongMemEvalJudgePrompt({
    questionType: 'multi-session',
    question: 'Q?',
    answer: 'A',
    response: 'R',
    abstention: true,
  });
  assert.ok(abs.includes('unanswerable'));
  assert.ok(abs.includes('Explanation: A'));
  for (const questionType of [
    'single-session-user', 'single-session-assistant', 'multi-session',
    'knowledge-update', 'temporal-reasoning',
  ]) {
    const prompt = buildLongMemEvalJudgePrompt({
      questionType,
      question: 'Q?',
      answer: 'A',
      response: 'R',
      abstention: false,
    });
    assert.ok(prompt.includes('Question: Q?'));
    assert.ok(prompt.includes('Correct Answer: A'));
  }
  assert.equal(codeOf(() => buildLongMemEvalJudgePrompt({
    questionType: 'forged-category',
    question: 'Q?',
    answer: 'A',
    response: 'R',
    abstention: false,
  })), 'E_MEMORY_QA_INPUT');
  assert.equal(MEMORY_QA_JUDGE_TEMPLATES.knowledgeUpdate.includes('{}'), true);
});

test('parseJudgeVerdict reads yes/no and flags invalid replies', () => {
  assert.equal(parseJudgeVerdict('YES'), true);
  assert.equal(parseJudgeVerdict('yes, correct'), true);
  assert.equal(parseJudgeVerdict('No'), false);
  assert.equal(parseJudgeVerdict('no.'), false);
  assert.equal(parseJudgeVerdict('correct'), null);
  assert.equal(parseJudgeVerdict(''), null);
  assert.equal(parseJudgeVerdict(null), null);
  assert.equal(parseJudgeVerdict({ verdict: 'yes' }), null);
});

test('prompt digests are pinned', () => {
  assert.deepEqual({ ...memoryQaPromptDigests() }, {
    readerSystem: '56e93a37bf5ef5e5e7075a72df593451dd95b725bfbdd053e48c32a8700befcb',
    readerSystemDefault: '56e93a37bf5ef5e5e7075a72df593451dd95b725bfbdd053e48c32a8700befcb',
    readerSystemStrict: '80cdaf402e8a784ff82ca488c15d6fe5afd778ea1e1c54b08f35cc828201bb99',
    readerSystemTemporal: '10f86bd760620631e6d1bc1d7dcac6f1b31b14be9aa4509f3c3b0d7a18847e59',
    readerSystemCot: '61e1ef5f216d5ba471be66b5666079054bcc76c5d5269f7e748044d581273f72',
    judgeGeneral: 'fba020ba3d57982efdc9a937c1c01f897b789a608c7f88e60244121f6505e5bc',
    judgeTemporal: '8d33a5fdd83afeeb4592454a965eab43d1fcb2dedc042d1d3892f4254be6c273',
    judgeKnowledgeUpdate: '183a9b3a6197ec620940f610cdc1207201ec98c1113dd633ea685cfc322fafac',
    judgeAbstention: '5c0b365a1e1d06db36377c735432b56e122ca3c428f89faf61d43a0d5a7e050b',
  });
  assert.equal(memoryQaPromptDigests('strict').readerSystem, memoryQaPromptDigests().readerSystemStrict);
  assert.equal(memoryQaPromptDigests('temporal').readerSystem, memoryQaPromptDigests().readerSystemTemporal);
  assert.equal(memoryQaPromptDigests('cot').readerSystem, memoryQaPromptDigests().readerSystemCot);
  assert.equal(codeOf(() => memoryQaPromptDigests('bogus' as never)), 'E_MEMORY_QA_INPUT');
});

test('strict reader prompt keeps the output contract and rejects unknown variants', () => {
  assert.deepEqual([...MEMORY_QA_READER_PROMPT_NAMES], ['default', 'strict', 'temporal', 'cot']);
  assert.equal(MEMORY_QA_READER_PROMPTS.default, MEMORY_QA_READER_SYSTEM);
  assert.equal(MEMORY_QA_READER_PROMPTS.strict, MEMORY_QA_READER_STRICT_SYSTEM);
  assert.equal(MEMORY_QA_READER_PROMPTS.temporal, MEMORY_QA_READER_TEMPORAL_SYSTEM);
  assert.equal(MEMORY_QA_READER_PROMPTS.cot, MEMORY_QA_READER_COT_SYSTEM);
  assert.equal(isMemoryQaReaderPrompt('cot'), true);
  assert.notEqual(MEMORY_QA_READER_STRICT_SYSTEM, MEMORY_QA_READER_SYSTEM);
  assert.ok(MEMORY_QA_READER_STRICT_SYSTEM.includes('No information available.'));
  assert.equal(isMemoryQaReaderPrompt('default'), true);
  assert.equal(isMemoryQaReaderPrompt('strict'), true);
  assert.equal(isMemoryQaReaderPrompt('temporal'), true);
  assert.equal(isMemoryQaReaderPrompt('loose'), false);
  assert.equal(isMemoryQaReaderPrompt(null), false);
  const strict = buildReaderMessages([{ id: 'D1:1', text: 'blue sky' }], 'Color?', 'strict');
  assert.equal(strict[0]?.content, MEMORY_QA_READER_STRICT_SYSTEM);
  assert.match(strict[1]?.content ?? '', /Question: Color\?/);
  assert.equal(codeOf(() => buildReaderMessages([], 'Q?', 'loose' as never)), 'E_MEMORY_QA_INPUT');
});

test('temporal reader prompt anchors relative time words to entry dates', () => {
  assert.ok(MEMORY_QA_READER_TEMPORAL_SYSTEM.includes('No information available.'));
  assert.ok(MEMORY_QA_READER_TEMPORAL_SYSTEM.includes('square brackets'));
  assert.ok(MEMORY_QA_READER_TEMPORAL_SYSTEM.includes('relative time words'));
  assert.notEqual(MEMORY_QA_READER_TEMPORAL_SYSTEM, MEMORY_QA_READER_SYSTEM);
  assert.notEqual(MEMORY_QA_READER_TEMPORAL_SYSTEM, MEMORY_QA_READER_STRICT_SYSTEM);
  const temporal = buildReaderMessages([{ id: 'D1:3', text: '[8 May 2023] Alice: I went yesterday.' }], 'When?', 'temporal');
  assert.equal(temporal[0]?.content, MEMORY_QA_READER_TEMPORAL_SYSTEM);
  assert.equal(temporal[1]?.content?.includes('[D1:3] [8 May 2023] Alice: I went yesterday.'), true);
});

test('judge prompts follow the official per-type templates', () => {
  const base = { question: 'Q?', answer: 'A', response: 'R' };
  const general = buildLongMemEvalJudgePrompt({
    ...base, questionType: 'multi-session', abstention: false,
  });
  assert.ok(general.includes('contains all the intermediate steps'));
  assert.ok(general.includes('only contains a subset of the information'));
  assert.ok(!general.includes('off-by-one'));
  const temporal = buildLongMemEvalJudgePrompt({
    ...base, questionType: 'temporal-reasoning', abstention: false,
  });
  assert.ok(temporal.includes('do not penalize off-by-one errors for the number of days'));
  assert.ok(temporal.includes('e.g., predicting 19 days when the answer is 18'));
  const updated = buildLongMemEvalJudgePrompt({
    ...base, questionType: 'knowledge-update', abstention: false,
  });
  assert.ok(updated.includes('previous information along with an updated answer'));
  assert.ok(!updated.includes('intermediate steps'));
  const singleUser = buildLongMemEvalJudgePrompt({
    ...base, questionType: 'single-session-user', abstention: false,
  });
  const singleAssistant = buildLongMemEvalJudgePrompt({
    ...base, questionType: 'single-session-assistant', abstention: false,
  });
  assert.equal(singleUser, general);
  assert.equal(singleAssistant, general);
});

test('reader messages include the question date when supplied', () => {
  const entries = [{ id: 'e1', text: '[2023/05/20 (Sat) 10:00] user: hello' }];
  const withDate = buildReaderMessages(entries, 'How many days ago?', 'default', '2023/05/30 (Tue) 09:00');
  assert.ok(withDate[1]?.content.includes('Current Date: 2023/05/30 (Tue) 09:00\nQuestion: How many days ago?'));
  const withoutDate = buildReaderMessages(entries, 'How many days ago?', 'default');
  assert.ok(!withoutDate[1]?.content.includes('Current Date:'));
  assert.ok(withoutDate[1]?.content.includes('\n\nQuestion: How many days ago?'));
  const blank = buildReaderMessages(entries, 'Q?', 'default', '   ');
  assert.ok(!blank[1]?.content.includes('Current Date:'));
  assert.ok(MEMORY_QA_READER_COT_SYSTEM.includes('step by step'));
  assert.ok(MEMORY_QA_READER_COT_SYSTEM.includes('No information available.'));
});
