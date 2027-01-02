import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMORY_QA_JUDGE_AUDIT_PROBES, parseLocomo, parseLongMemEval, runMemoryQa,
} from '../dist/index.js';
import type {
  LoCoMoConversation, LongMemEvalCase, MemoryQaChat, MemoryQaEmbedder, MemoryQaMessage,
  MemoryQaSession, MemoryQaSessionStore,
} from '../dist/index.js';

type StubCall = { readonly messages: readonly MemoryQaMessage[]; readonly maxTokens: number | undefined };

interface StubChat extends MemoryQaChat {
  readonly calls: StubCall[];
}

function makeStub(
  respond: (messages: readonly MemoryQaMessage[]) => unknown,
  stats?: () => unknown,
): StubChat {
  const calls: StubCall[] = [];
  const stub: StubChat = {
    calls,
    async chat(messages, options) {
      calls.push({ messages, maxTokens: options?.maxTokens });
      return { content: respond(messages) };
    },
    ...(stats === undefined ? {} : { stats }),
  };
  return stub;
}

function locomoFixture(): readonly LoCoMoConversation[] {
  return parseLocomo([{
    sample_id: 'conv-loco',
    conversation: {
      session_1_date_time: '1 May 2023',
      session_1: [
        { dia_id: 'D1:1', speaker: 'Alice', text: 'I researched adoption agencies.' },
        { dia_id: 'D1:2', speaker: 'Bob', text: 'The cat is blue.' },
      ],
      session_2_date_time: '2 May 2023',
      session_2: [
        { dia_id: 'D2:1', speaker: 'Alice', text: 'I visited Paris in 2023.' },
        { dia_id: 'D2:2', speaker: 'Bob', text: 'Bob eats pizza.' },
      ],
    },
    qa: [
      { question: 'What did Alice research?', answer: 'adoption agencies', evidence: ['D1:1'], category: 1 },
      { question: 'When did Alice visit Paris?', answer: '2023', evidence: ['D2:1'], category: 2 },
      { question: 'What did Bob say about the cat?', answer: 'blue', evidence: ['D1:2'], category: 3 },
      { question: 'What did Bob eat?', answer: 'pizza', evidence: ['D2:2'], category: 4 },
      { question: 'Did Alice visit London?', adversarial_answer: 'yes', evidence: ['D2:1'], category: 5 },
      { question: 'What color is the sky?', answer: 'blue', evidence: [], category: 4 },
    ],
  }]);
}

function locomoRespond(messages: readonly MemoryQaMessage[]): string {
  const user = messages[1]?.content ?? '';
  if (user.includes('(no memory entries)')) return 'No information available.';
  if (user.includes('Alice research?')) return 'Adoption agencies';
  if (user.includes('visit Paris?')) return '2023';
  if (user.includes('about the cat?')) return 'blue';
  if (user.includes('Bob eat?')) return 'pizza';
  if (user.includes('sky?')) return 'blue';
  return 'No information available.';
}

function longMemEvalFixture(): readonly LongMemEvalCase[] {
  return parseLongMemEval([
    {
      question_id: 'ku-1',
      question_type: 'knowledge-update',
      question: 'What is my favorite color?',
      answer: 'blue',
      question_date: '2023/06/01 (Thu) 00:58',
      haystack_dates: ['2023/05/25 (Thu) 20:21'],
      haystack_session_ids: ['s1'],
      haystack_sessions: [[{ role: 'user', content: 'My favorite color is blue.' }]],
      answer_session_ids: ['s1'],
    },
    {
      question_id: 'ku-2',
      question_type: 'knowledge-update',
      question: 'Which city did I move to?',
      answer: 'Paris',
      question_date: '2023/06/02 (Fri) 00:58',
      haystack_dates: ['2023/05/26 (Fri) 10:00'],
      haystack_session_ids: ['s2'],
      haystack_sessions: [[{ role: 'user', content: 'I moved to Paris.' }]],
      answer_session_ids: [],
    },
    {
      question_id: 'miss_abs',
      question_type: 'single-session-user',
      question: 'What is my dog name?',
      answer: 'The information provided is not enough.',
      question_date: '2023/06/03 (Sat) 00:58',
      haystack_dates: ['2023/05/27 (Sat) 10:00'],
      haystack_session_ids: ['s3'],
      haystack_sessions: [[{ role: 'user', content: 'I have a cat.' }]],
      answer_session_ids: ['s3'],
    },
  ]);
}

function longMemEvalRespond(messages: readonly MemoryQaMessage[]): string {
  const user = messages[messages.length - 1]?.content ?? '';
  if (user.startsWith('Memory entries:')) {
    if (user.includes('(no memory entries)')) return 'No information available.';
    if (user.includes('favorite color?')) {
      return user.includes('favorite color is blue') ? 'blue' : 'No information available.';
    }
    if (user.includes('Which city did I move to?')) {
      return user.includes('moved to Paris') ? 'Paris' : 'No information available.';
    }
    return 'No information available.';
  }
  if (user.includes('unanswerable question')) {
    const response = /Model Response: ([\s\S]*?)\n\nDoes the model correctly/.exec(user)?.[1] ?? '';
    return /no information available|not enough/i.test(response) ? 'yes' : 'no';
  }
  const answer = /Correct Answer: ([\s\S]*?)\n\nModel Response:/.exec(user)?.[1] ?? '';
  const response = /Model Response: ([\s\S]*?)\n\nIs the model response correct/.exec(user)?.[1] ?? '';
  if (/green/i.test(response)) return 'no';
  return response.toLowerCase().includes(answer.toLowerCase()) ? 'yes' : 'no';
}

const asyncCodeOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'NO_THROW';
};

test('runMemoryQa rejects malformed options with named input errors', async () => {
  const chat = makeStub(() => 'x');
  const conversations = locomoFixture();
  const cases = longMemEvalFixture();
  const bad = async (options: unknown): Promise<void> => {
    assert.equal(await asyncCodeOf(() => runMemoryQa(options)), 'E_MEMORY_QA_INPUT');
  };
  await bad(null);
  await bad([]);
  await bad({ chat, extra: true });
  await bad({});
  await bad({ chat: 'bad' });
  await bad({ chat: { chat: 1 } });
  await bad({ chat });
  await bad({ chat, locomo: null });
  await bad({ chat, locomo: 'bad' });
  await bad({ chat, locomo: { conversations: [] } });
  await bad({ chat, locomo: { conversations: 'bad' } });
  await bad({ chat, locomo: { conversations, limit: '3' } });
  await bad({ chat, locomo: { conversations, limit: 1.5 } });
  await bad({ chat, locomo: { conversations, limit: 0 } });
  await bad({ chat, locomo: { conversations, limit: 1001 } });
  await bad({ chat, locomo: { conversations, baseline: 'yes' } });
  await bad({ chat, locomo: { conversations, categories: [] } });
  await bad({ chat, locomo: { conversations, categories: [2, 2] } });
  await bad({ chat, locomo: { conversations, categories: [7] } });
  await bad({ chat, longmemeval: null });
  await bad({ chat, longmemeval: 'bad' });
  await bad({ chat, longmemeval: { cases: [] } });
  await bad({ chat, longmemeval: { cases: 'bad' } });
  await bad({ chat, longmemeval: { cases, kuLimit: -1 } });
  await bad({ chat, longmemeval: { cases, absLimit: 1.5 } });
  await bad({ chat, longmemeval: { cases, singleSessionUserLimit: -1 } });
  await bad({ chat, longmemeval: { cases, singleSessionAssistantLimit: 1.5 } });
  await bad({ chat, longmemeval: { cases, multiSessionLimit: '1' } });
  await bad({ chat, longmemeval: { cases, temporalReasoningLimit: 501 } });
  await bad({ chat, longmemeval: { cases, baseline: 1 } });
  await bad({ chat, locomo: { conversations }, retrievalLimit: 0 });
  await bad({ chat, locomo: { conversations }, retrievalLimit: 65 });
  await bad({ chat, locomo: { conversations }, maxTextChars: 10 });
  await bad({ chat, locomo: { conversations }, readerMaxTokens: 0 });
  await bad({ chat, locomo: { conversations }, judgeMaxTokens: 0 });
  await bad({ chat, locomo: { conversations }, model: '' });
  await bad({ chat, locomo: { conversations }, model: 5 });
  await bad({ chat, locomo: { conversations }, now: 'tomorrow' });
  await bad({ chat, locomo: { conversations }, readerPrompt: 'loose' });
  await bad({ chat, locomo: { conversations }, readerPromptAblation: 'yes' });
  await bad({ chat, locomo: { conversations }, judgeGoldProbe: 1 });
});

test('LoCoMo arm scores answers, baseline and paired statistics', async () => {
  const chat = makeStub(locomoRespond, () => ({ requests: 12 }));
  const report = await runMemoryQa({
    chat,
    locomo: { conversations: locomoFixture(), limit: 6, baseline: true },
    retrievalLimit: 8,
    model: 'stub-model',
    now: () => '2026-12-26T00:00:00.000Z',
    readerMaxTokens: 64,
  });
  assert.equal(report.schema, 'operon.benchmark.memory-qa/v1');
  assert.equal(report.generatedAt, '2026-12-26T00:00:00.000Z');
  assert.equal(report.model, 'stub-model');
  assert.equal(report.longmemeval, null);
  assert.deepEqual(report.usage, { requests: 12 });
  const locomo = report.locomo!;
  assert.equal(locomo.sampleN, 6);
  assert.equal(locomo.conversationCount, 1);
  // The final item's query carries only stop words and one absent term, so the
  // scored memory arm recalls nothing and abstains instead of matching a
  // stop-word-only entry.
  assert.equal(locomo.exact.n, 5);
  assert.equal(locomo.exact.correct, 4);
  assert.equal(locomo.abstention.n, 1);
  assert.equal(locomo.abstention.correct, 1);
  assert.equal(locomo.meanF1, 0.8);
  assert.equal(locomo.paired?.leftOnly, 4);
  assert.equal(locomo.paired?.rightOnly, 0);
  assert.equal(locomo.paired?.pValue, 0.125);
  assert.equal(locomo.baseline?.meanF1, 0);
  assert.equal(locomo.baseline?.exact.correct, 0);
  assert.equal(locomo.baseline?.exact.n, 5);
  assert.equal(locomo.baseline?.abstention.correct, 1);
  assert.equal(locomo.byCategory['4']?.n, 2);
  assert.equal(locomo.byCategory['5']?.meanEvidenceRecall, 1);
  assert.equal(locomo.items[4]?.abstained, true);
  assert.equal(locomo.items[4]?.f1, null);
  assert.equal(locomo.items[4]?.baselineF1, null);
  const emptyEvidence = locomo.items.find((item) => item.id === 'conv-loco:5');
  assert.equal(emptyEvidence?.evidenceRecall, 0);
  assert.equal(chat.calls.length, 12);
  assert.equal(chat.calls[0]?.maxTokens, 64);
});

test('LoCoMo arm without baseline keeps baseline fields null', async () => {
  const chat = makeStub(locomoRespond);
  const limited = await runMemoryQa({ chat, locomo: { conversations: locomoFixture(), limit: 1 } });
  assert.equal(limited.usage, null);
  assert.equal(limited.locomo?.baseline, null);
  assert.equal(limited.locomo?.paired, null);
  assert.deepEqual(Object.keys(limited.locomo?.byCategory ?? {}), ['1']);
  assert.equal(limited.locomo?.items[0]?.baselinePrediction, null);
  const full = await runMemoryQa({ chat, locomo: { conversations: locomoFixture() } });
  assert.equal(full.locomo?.sampleN, 6);
  assert.equal(full.locomo?.conversationCount, 1);
});

test('empty LoCoMo selections summarize safely', async () => {
  const chat = makeStub(() => 'No information available.');
  const emptyConversation = parseLocomo([{
    sample_id: 'empty',
    conversation: {
      session_1_date_time: 'd',
      session_1: [{ dia_id: 'E1', speaker: 'A', text: 'hello' }],
    },
    qa: [],
  }]);
  const report = await runMemoryQa({
    chat, locomo: { conversations: emptyConversation, limit: 1, baseline: false },
  });
  assert.equal(report.locomo?.sampleN, 0);
  assert.equal(report.locomo?.meanF1, 0);
  assert.equal(report.locomo?.exact.n, 0);
  assert.equal(report.locomo?.abstention.n, 0);
  assert.equal(report.locomo?.meanEvidenceRecall, 0);
  assert.equal(chat.calls.length, 0);
});

test('LongMemEval arm scores judged knowledge-update and abstention with audit', async () => {
  assert.equal(MEMORY_QA_JUDGE_AUDIT_PROBES.length, 5);
  const chat = makeStub(longMemEvalRespond);
  const report = await runMemoryQa({
    chat,
    longmemeval: { cases: longMemEvalFixture(), kuLimit: 2, absLimit: 1, baseline: true },
  });
  const lme = report.longmemeval!;
  assert.equal(report.locomo, null);
  assert.equal(report.usage, null);
  assert.equal(lme.sampleN, 3);
  assert.equal(lme.judgeAudit.probes, 5);
  assert.equal(lme.judgeAudit.correct, 5);
  assert.equal(lme.judgeAudit.errorRate, 0);
  assert.equal(lme.judgeAudit.invalid, 0);
  assert.equal(lme.overall.correct, 3);
  assert.equal(lme.knowledgeUpdate.correct, 2);
  assert.equal(lme.abstention.correct, 1);
  assert.equal(lme.judgeInvalid, 0);
  assert.equal(lme.judgeDisagreements, 1);
  assert.equal(lme.judgeAcceptedTokenMismatch, 1);
  assert.equal(lme.judgeRejectedTokenMatch, 0);
  assert.equal(lme.items[2]?.judgeAcceptedTokenMismatch, true);
  assert.equal(lme.items[2]?.judgeRejectedTokenMatch, false);
  assert.ok(Math.abs(lme.meanSessionRecall - 1 / 3) < 1e-12);
  assert.equal(lme.baseline?.overall.correct, 1);
  assert.equal(lme.baseline?.knowledgeUpdate.correct, 0);
  assert.equal(lme.baseline?.abstention.correct, 1);
  assert.equal(lme.paired?.leftOnly, 2);
  assert.equal(lme.paired?.rightOnly, 0);
  assert.equal(lme.paired?.pValue, 0.5);
  assert.equal(chat.calls.length, 17);
  assert.equal(chat.calls[0]?.maxTokens, 8);
  assert.equal(lme.items[0]?.kind, 'knowledge-update');
  assert.equal(lme.items[1]?.sessionRecall, 0);
  assert.equal(lme.items[2]?.kind, 'abstention');
  assert.equal(lme.items[2]?.verdict, true);
});

function longMemEvalCategoryFixture(): readonly LongMemEvalCase[] {
  const lmeCase = (
    id: string,
    questionType: string,
    question: string,
    answer: string,
    content: string,
    answerSessionIds: readonly string[] = ['s1'],
  ) => ({
    question_id: id,
    question_type: questionType,
    question,
    answer,
    question_date: '2023/06/01 (Thu) 00:58',
    haystack_dates: ['2023/05/25 (Thu) 20:21'],
    haystack_session_ids: ['s1'],
    haystack_sessions: [[{ role: 'user', content }]],
    answer_session_ids: [...answerSessionIds],
  });
  return parseLongMemEval([
    lmeCase('ssu-1', 'single-session-user', 'What is my dog name?', 'Rex', 'My dog is named Rex.'),
    lmeCase(
      'ssa-1', 'single-session-assistant', 'What dinner did you suggest?', 'pasta',
      'I suggested pasta for dinner.',
    ),
    lmeCase('ms-1', 'multi-session', 'Where did I travel twice?', 'Rome', 'I traveled to Rome twice.'),
    lmeCase(
      'ku-1', 'knowledge-update', 'What is my favorite color?', 'blue',
      'My favorite color is blue.',
    ),
    lmeCase(
      'tr-1', 'temporal-reasoning', 'When did I fix the fence?', 'last week',
      'I fixed the fence last week.',
    ),
    lmeCase(
      'ssu_abs', 'single-session-user', 'What is my cat name?',
      'The information provided is not enough.', 'I have a dog.', [],
    ),
  ]);
}

function categoryLongMemRespond(messages: readonly MemoryQaMessage[]): string {
  const last = messages[messages.length - 1]?.content ?? '';
  if (last.startsWith('Memory entries:')) {
    if (last.includes('(no memory entries)')) return 'No information available.';
    const pairs: readonly (readonly [string, string | null, string])[] = [
      ['What is my dog name?', 'My dog is named Rex.', 'Rex'],
      ['What dinner did you suggest?', 'I suggested pasta for dinner.', 'pasta'],
      ['Where did I travel twice?', 'I traveled to Rome twice.', 'Rome'],
      ['What is my favorite color?', 'My favorite color is blue.', 'blue'],
      ['When did I fix the fence?', 'I fixed the fence last week.', 'last week'],
      ['What is my cat name?', null, 'No information available.'],
    ];
    for (const [question, evidence, answer] of pairs) {
      if (!last.includes(question)) continue;
      if (evidence === null) return answer;
      return last.includes(evidence) ? answer : 'No information available.';
    }
    return 'No information available.';
  }
  return longMemEvalRespond(messages);
}

test('LongMemEval arm scores all five categories with per-category sampleN', async () => {
  const report = await runMemoryQa({
    chat: makeStub(categoryLongMemRespond),
    longmemeval: {
      cases: longMemEvalCategoryFixture(),
      kuLimit: 1,
      absLimit: 1,
      singleSessionUserLimit: 1,
      singleSessionAssistantLimit: 1,
      multiSessionLimit: 1,
      temporalReasoningLimit: 1,
    },
  });
  const lme = report.longmemeval!;
  assert.equal(lme.sampleN, 6);
  assert.equal(lme.overall.correct, 6);
  const expected = {
    singleSessionUser: 1,
    singleSessionAssistant: 1,
    multiSession: 1,
    knowledgeUpdate: 1,
    temporalReasoning: 1,
  };
  for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
    const category = lme.categories[key];
    assert.equal(category.sampleN, expected[key]);
    assert.equal(category.n, 1);
    assert.equal(category.correct, 1);
    assert.equal(category.rate, 1);
  }
  assert.equal(lme.knowledgeUpdate.correct, 1);
  assert.equal(lme.categories.knowledgeUpdate.correct, lme.knowledgeUpdate.correct);
  assert.equal(lme.categories.knowledgeUpdate.n, lme.knowledgeUpdate.n);
  assert.equal(lme.abstention.correct, 1);
  assert.equal(lme.items[5]?.kind, 'abstention');
  assert.deepEqual(
    lme.items.slice(0, 5).map((item) => item.kind),
    ['single-session-user', 'single-session-assistant', 'multi-session', 'knowledge-update', 'temporal-reasoning'],
  );
  assert.deepEqual(
    {
      ...(report.config.longmemeval as Record<string, unknown>),
    },
    {
      knowledgeUpdateLimit: 1,
      abstentionLimit: 1,
      singleSessionUserLimit: 1,
      singleSessionAssistantLimit: 1,
      multiSessionLimit: 1,
      temporalReasoningLimit: 1,
      baseline: false,
    },
  );

  const onlySsu = await runMemoryQa({
    chat: makeStub(categoryLongMemRespond),
    longmemeval: {
      cases: longMemEvalCategoryFixture(),
      kuLimit: 0,
      absLimit: 0,
      singleSessionUserLimit: 1,
      singleSessionAssistantLimit: 0,
      multiSessionLimit: 0,
      temporalReasoningLimit: 0,
    },
  });
  const only = onlySsu.longmemeval!;
  assert.equal(only.sampleN, 1);
  assert.equal(only.overall.correct, 1);
  assert.equal(only.categories.singleSessionUser.sampleN, 1);
  assert.equal(only.categories.singleSessionAssistant.sampleN, 0);
  assert.equal(only.categories.multiSession.sampleN, 0);
  assert.equal(only.categories.knowledgeUpdate.sampleN, 0);
  assert.equal(only.categories.temporalReasoning.sampleN, 0);
  assert.equal(only.abstention.n, 0);
  assert.equal(only.items[0]?.id, 'ssu-1');
  assert.equal(only.items[0]?.kind, 'single-session-user');
});

test('judge direction decomposes acceptance mismatches from rejected exact matches', async () => {
  const chat = makeStub((messages) => {
    const user = messages[messages.length - 1]?.content ?? '';
    if (user.startsWith('Memory entries:')) return 'blue';
    return 'no';
  });
  const report = await runMemoryQa({
    chat, longmemeval: { cases: longMemEvalFixture(), kuLimit: 1, absLimit: 0 },
  });
  const lme = report.longmemeval!;
  // A judge that always answers `no` passes the three negative audit probes.
  assert.equal(lme.judgeAudit.correct, 3);
  assert.equal(lme.judgeAudit.errorRate, 0.4);
  assert.equal(lme.judgeAudit.invalid, 0);
  assert.equal(lme.judgeInvalid, 0);
  assert.equal(lme.judgeAcceptedTokenMismatch, 0);
  assert.equal(lme.judgeRejectedTokenMatch, 1);
  assert.equal(lme.judgeDisagreements, 1);
  assert.equal(lme.overall.correct, 0);
  assert.equal(lme.items[0]?.tokenExact, true);
  assert.equal(lme.items[0]?.verdict, false);
  assert.equal(lme.items[0]?.judgeRejectedTokenMatch, true);
  assert.equal(lme.items[0]?.judgeAcceptedTokenMismatch, false);
  assert.equal(chat.calls.length, 7);
});

test('invalid judge replies are counted as invalid and incorrect', async () => {
  const chat = makeStub(() => 'unsure');
  const report = await runMemoryQa({
    chat, longmemeval: { cases: longMemEvalFixture(), kuLimit: 1, absLimit: 0 },
  });
  const lme = report.longmemeval!;
  assert.equal(lme.judgeAudit.invalid, 5);
  assert.equal(lme.judgeAudit.errorRate, 1);
  assert.equal(lme.overall.correct, 0);
  assert.equal(lme.judgeInvalid, 1);
  assert.equal(lme.items.length, 1);
  assert.equal(lme.items[0]?.verdict, null);
  assert.equal(lme.items[0]?.invalidJudge, true);
  assert.equal(lme.baseline, null);
  assert.equal(lme.paired, null);
  assert.equal(lme.abstention.n, 0);
});

test('non-string chat content is coerced and default limits apply', async () => {
  const chat = makeStub(() => ({ text: 'object' }));
  const report = await runMemoryQa({ chat, locomo: { conversations: locomoFixture(), limit: 1 } });
  assert.equal(report.locomo?.items[0]?.prediction, '[object Object]');
  const defaults = await runMemoryQa({
    chat: makeStub(longMemEvalRespond),
    longmemeval: { cases: longMemEvalFixture() },
  });
  assert.equal(defaults.longmemeval?.sampleN, 3);
  assert.equal(defaults.longmemeval?.baseline, null);
  assert.equal(defaults.longmemeval?.categories.knowledgeUpdate.sampleN, 2);
  assert.equal(defaults.longmemeval?.categories.singleSessionUser.sampleN, 0);
  assert.equal(defaults.longmemeval?.categories.singleSessionAssistant.sampleN, 0);
  assert.equal(defaults.longmemeval?.categories.multiSession.sampleN, 0);
  assert.equal(defaults.longmemeval?.categories.temporalReasoning.sampleN, 0);
});

function strictAwareLocomoRespond(messages: readonly MemoryQaMessage[]): string {
  const system = messages[0]?.content ?? '';
  if (system.includes('Before answering')) return 'No information available.';
  return locomoRespond(messages);
}

function strictAwareLongMemRespond(messages: readonly MemoryQaMessage[]): string {
  const last = messages[messages.length - 1]?.content ?? '';
  if (last.startsWith('Memory entries:')) {
    const strict = (messages[0]?.content ?? '').includes('Before answering');
    if (last.includes('(no memory entries)')) return 'No information available.';
    if (last.includes('favorite color?')) {
      return last.includes('favorite color is blue') ? 'blue' : 'No information available.';
    }
    if (last.includes('Which city did I move to?')) {
      if (!last.includes('moved to Paris')) return 'No information available.';
      return strict ? 'No information available.' : 'Paris';
    }
    return 'No information available.';
  }
  return longMemEvalRespond(messages);
}

test('LoCoMo reader prompt ablation scores both variants on the same recalled entries', async () => {
  const chat = makeStub(strictAwareLocomoRespond);
  const report = await runMemoryQa({
    chat,
    locomo: { conversations: locomoFixture(), limit: 6, baseline: false },
    readerPromptAblation: true,
  });
  const locomo = report.locomo!;
  assert.equal(report.config.readerPrompt, 'default');
  assert.equal(report.config.readerPromptAblation, true);
  assert.equal(locomo.exact.correct, 4);
  assert.equal(locomo.abstention.correct, 1);
  // The empty-evidence category 4 item is the only answerable question whose
  // default answer abstains; no category 5 item over-answers.
  assert.equal(locomo.answerableAbstained, 1);
  assert.equal(locomo.unanswerableAnswered, 0);
  assert.equal(locomo.items[0]?.readerAbstained, false);
  assert.equal(locomo.items[5]?.readerAbstained, true);
  assert.equal(locomo.items[0]?.alternativePrediction, 'No information available.');
  const ablation = locomo.readerPromptAblation!;
  assert.equal(ablation.secondary, 'strict');
  assert.equal(ablation.secondaryExact.correct, 0);
  assert.equal(ablation.secondaryMeanF1, 0);
  assert.equal(ablation.paired.leftOnly, 4);
  assert.equal(ablation.paired.rightOnly, 0);
  assert.equal(ablation.paired.pValue, 0.125);
  assert.equal(chat.calls.some((call) => call.messages[0]?.content.includes('Before answering')), true);
});

test('temporal reader prompt pairs against default and filters LoCoMo categories', async () => {
  const chat = makeStub((messages) => {
    const system = messages[0]?.content ?? '';
    return system.includes('relative time words') ? '2023' : 'No information available.';
  });
  const report = await runMemoryQa({
    chat,
    locomo: { conversations: locomoFixture(), limit: 3, categories: [2], baseline: false },
    readerPrompt: 'temporal',
    readerPromptAblation: true,
  });
  const locomo = report.locomo!;
  assert.equal(report.config.readerPrompt, 'temporal');
  assert.deepEqual({ ...(report.config.locomo as Record<string, unknown>) }, {
    limit: 3, conversations: 1, baseline: false, categories: [2],
  });
  assert.equal(report.prompts.readerSystem, report.prompts.readerSystemTemporal);
  assert.equal(locomo.sampleN, 1);
  assert.equal(locomo.exact.correct, 1);
  assert.equal(locomo.items[0]?.id, 'conv-loco:1');
  assert.equal(locomo.items[0]?.alternativePrediction, 'No information available.');
  const ablation = locomo.readerPromptAblation!;
  assert.equal(ablation.secondary, 'default');
  assert.equal(ablation.secondaryExact.correct, 0);
  assert.equal(ablation.paired.leftOnly, 1);
  assert.equal(ablation.paired.rightOnly, 0);
  assert.equal(chat.calls.every((call) => call.maxTokens === 96), true);
});

test('LongMemEval reader ablation, strict diagnostics and judge gold probes', async () => {
  const chat = makeStub(strictAwareLongMemRespond);
  const report = await runMemoryQa({
    chat,
    longmemeval: { cases: longMemEvalFixture(), kuLimit: 2, absLimit: 1, baseline: false },
    readerPromptAblation: true,
    judgeGoldProbe: true,
  });
  const lme = report.longmemeval!;
  assert.equal(report.config.judgeGoldProbe, true);
  assert.equal(lme.overall.correct, 3);
  assert.equal(lme.answerableFalseAbstention, 0);
  assert.equal(lme.abstentionOverAnswered, 0);
  assert.equal(lme.items[0]?.readerAbstained, false);
  assert.equal(lme.items[1]?.alternativePrediction, 'No information available.');
  assert.equal(lme.items[1]?.alternativeVerdict, false);
  assert.equal(lme.items[1]?.alternativeCorrect, false);
  assert.equal(lme.items[0]?.alternativeCorrect, true);
  assert.deepEqual({ ...lme.judgeGoldAcceptance?.overall }, {
    n: 3, correct: 3, rate: 1, wilson95: lme.judgeGoldAcceptance?.overall.wilson95,
  });
  assert.equal(lme.judgeGoldAcceptance?.knowledgeUpdate.correct, 2);
  assert.equal(lme.judgeGoldAcceptance?.abstention.correct, 1);
  assert.equal(lme.items[2]?.judgeGoldAccepted, true);
  const ablation = lme.readerPromptAblation!;
  assert.equal(ablation.secondary, 'strict');
  assert.equal(ablation.secondaryOverall.correct, 2);
  assert.equal(ablation.secondaryKnowledgeUpdate.correct, 1);
  assert.equal(ablation.secondaryAbstention.correct, 1);
  assert.equal(ablation.paired.leftOnly, 1);
  assert.equal(ablation.paired.rightOnly, 0);
  assert.equal(ablation.paired.pValue, 1);

  const strictChat = makeStub(strictAwareLongMemRespond);
  const strictReport = await runMemoryQa({
    chat: strictChat,
    longmemeval: { cases: longMemEvalFixture(), kuLimit: 2, absLimit: 1 },
    readerPrompt: 'strict',
  });
  const strictLme = strictReport.longmemeval!;
  assert.equal(strictReport.config.readerPrompt, 'strict');
  assert.equal(strictReport.prompts.readerSystem, strictReport.prompts.readerSystemStrict);
  assert.equal(strictLme.overall.correct, 2);
  assert.equal(strictLme.answerableFalseAbstention, 1);
  assert.equal(strictLme.abstentionOverAnswered, 0);
  assert.equal(strictLme.judgeGoldAcceptance, null);
  assert.equal(strictLme.readerPromptAblation, null);

  const strictLocomoChat = makeStub(strictAwareLocomoRespond);
  const strictLocomo = await runMemoryQa({
    chat: strictLocomoChat,
    locomo: { conversations: locomoFixture(), limit: 5, baseline: false },
    readerPrompt: 'strict',
    readerPromptAblation: true,
  });
  const strictLocomoSummary = strictLocomo.locomo!;
  // The strict reader abstains on the four answerable categories.
  assert.equal(strictLocomoSummary.answerableAbstained, 4);
  assert.equal(strictLocomoSummary.unanswerableAnswered, 0);
  assert.equal(strictLocomoSummary.exact.correct, 0);
  assert.equal(strictLocomoSummary.abstention.correct, 1);
  assert.equal(strictLocomoSummary.readerPromptAblation?.secondary, 'default');
  assert.equal(strictLocomoSummary.readerPromptAblation?.secondaryExact.correct, 4);
  assert.equal(strictLocomoSummary.readerPromptAblation?.paired.rightOnly, 4);
});

function semanticLocomoFixture(): readonly LoCoMoConversation[] {
  return parseLocomo([{
    sample_id: 'conv-semantic',
    conversation: {
      session_1_date_time: '1 May 2023',
      session_1: [
        { dia_id: 'D1:1', speaker: 'Alice', text: 'I visited Paris last spring.' },
        { dia_id: 'D1:2', speaker: 'Bob', text: 'The soup was salty.' },
      ],
    },
    qa: [
      {
        question: 'Which European capital did they see during the trip?',
        answer: 'Paris', evidence: ['D1:1'], category: 1,
      },
      { question: 'How did the soup taste?', answer: 'salty', evidence: ['D1:2'], category: 4 },
      { question: 'What color is the sky?', answer: 'blue', evidence: [], category: 4 },
    ],
  }]);
}

function semanticLocomoRespond(messages: readonly MemoryQaMessage[]): string {
  const user = messages[1]?.content ?? '';
  if (user.includes('European capital')) {
    return user.includes('visited Paris') ? 'Paris' : 'No information available.';
  }
  if (user.includes('How did the soup taste?')) {
    return user.includes('salty') ? 'salty' : 'No information available.';
  }
  return 'No information available.';
}

function semanticEmbedder(counter: { calls: number }): MemoryQaEmbedder {
  return {
    async embed(texts) {
      counter.calls += 1;
      return texts.map((text) => (
        text.includes('European capital') || text.includes('visited Paris')
          || text.includes('went to Paris')
          ? [1, 0]
          : [0.2, 0.98]
      ));
    },
  };
}

function semanticLongMemRespond(messages: readonly MemoryQaMessage[]): string {
  const user = messages[messages.length - 1]?.content ?? '';
  if (user.startsWith('Memory entries:') && user.includes('European capital')) {
    return user.includes('went to Paris') ? 'Paris' : 'No information available.';
  }
  return longMemEvalRespond(messages);
}

function semanticLongMemEvalFixture(): readonly LongMemEvalCase[] {
  return parseLongMemEval([{
    question_id: 'ku-sem',
    question_type: 'knowledge-update',
    question: 'Which European capital did they see during the trip?',
    answer: 'Paris',
    question_date: '2023/06/01 (Thu) 00:58',
    haystack_dates: ['2023/05/25 (Thu) 20:21'],
    haystack_session_ids: ['s1'],
    haystack_sessions: [[{ role: 'user', content: 'I went to Paris last spring.' }]],
    answer_session_ids: ['s1'],
  }]);
}

test('memory-qa validates retrieval mode and embedder options', async () => {
  const chat = makeStub(() => 'x');
  const conversations = locomoFixture();
  const bad = async (options: unknown): Promise<void> => {
    assert.equal(await asyncCodeOf(() => runMemoryQa(options)), 'E_MEMORY_QA_INPUT');
  };
  await bad({ chat, locomo: { conversations }, retrievalMode: 'semantic' });
  await bad({ chat, locomo: { conversations }, retrievalMode: 'hybrid' });
  await bad({ chat, locomo: { conversations }, retrievalAblation: true });
  await bad({ chat, locomo: { conversations }, embedder: {} });
  await bad({ chat, locomo: { conversations }, embedder: 'x' });
  await bad({ chat, locomo: { conversations }, embedder: [] });
  await bad({ chat, locomo: { conversations }, retrievalAblation: 'yes' });
  const lexical = await runMemoryQa({
    chat,
    locomo: { conversations, limit: 1, baseline: false },
    embedder: null,
  });
  assert.equal(lexical.config.retrievalMode, 'lexical');
  assert.equal(lexical.config.retrievalAblation, false);
  assert.equal(lexical.locomo!.retrievalAblation, null);
});

test('LoCoMo retrieval ablation pairs lexical and hybrid recall over identical entries', async () => {
  const counter = { calls: 0 };
  const embedder = semanticEmbedder(counter);
  const chat = makeStub(semanticLocomoRespond);
  const report = await runMemoryQa({
    chat,
    locomo: { conversations: semanticLocomoFixture(), limit: 3, baseline: false },
    retrievalMode: 'lexical',
    retrievalAblation: true,
    embedder,
  });
  assert.equal(report.config.retrievalMode, 'lexical');
  assert.equal(report.config.retrievalAblation, true);
  const locomo = report.locomo!;
  assert.equal(locomo.exact.correct, 1);
  assert.equal(locomo.readerPromptAblation, null);
  assert.ok(Math.abs(locomo.meanEvidenceRecall - 1 / 3) < 1e-12);
  const ablation = locomo.retrievalAblation!;
  assert.equal(ablation.secondary, 'hybrid');
  assert.equal(ablation.secondaryExact.correct, 2);
  assert.ok(Math.abs(ablation.secondaryMeanF1 - 2 / 3) < 1e-12);
  assert.ok(Math.abs(ablation.secondaryMeanEvidenceRecall - 2 / 3) < 1e-12);
  assert.equal(ablation.paired.leftOnly, 0);
  assert.equal(ablation.paired.rightOnly, 1);
  assert.equal(ablation.paired.pValue, 1);
  const first = locomo.items[0]!;
  assert.deepEqual(first.retrievedIds, []);
  assert.deepEqual(first.pairedRetrievedIds, ['D1:1', 'D1:2']);
  assert.equal(first.pairedEvidenceRecall, 1);
  assert.equal(first.pairedPrediction, 'Paris');
  assert.equal(first.pairedF1, 1);
  assert.equal(first.pairedExact, true);
  assert.equal(first.pairedCorrect, true);
  assert.equal(locomo.items[2]!.pairedEvidenceRecall, 0);
  // One embedding request per question: entry vectors are cached across recalls.
  assert.equal(counter.calls, 3);

  const hybridReport = await runMemoryQa({
    chat: makeStub(semanticLocomoRespond),
    locomo: { conversations: semanticLocomoFixture(), limit: 3, baseline: false },
    retrievalMode: 'hybrid',
    retrievalAblation: true,
    embedder: semanticEmbedder({ calls: 0 }),
  });
  const hybrid = hybridReport.locomo!;
  assert.equal(hybrid.exact.correct, 2);
  assert.equal(hybrid.retrievalAblation!.secondary, 'lexical');
  assert.equal(hybrid.retrievalAblation!.secondaryExact.correct, 1);
  assert.equal(hybrid.retrievalAblation!.paired.leftOnly, 1);
  assert.equal(hybrid.retrievalAblation!.paired.rightOnly, 0);
  assert.ok(Math.abs(hybrid.retrievalAblation!.secondaryMeanF1 - 1 / 3) < 1e-12);
  assert.ok(Math.abs(hybrid.retrievalAblation!.secondaryMeanEvidenceRecall - 1 / 3) < 1e-12);

  const plainHybrid = await runMemoryQa({
    chat: makeStub(semanticLocomoRespond),
    locomo: { conversations: semanticLocomoFixture(), limit: 3, baseline: false },
    retrievalMode: 'hybrid',
    embedder: semanticEmbedder({ calls: 0 }),
  });
  assert.equal(plainHybrid.locomo!.exact.correct, 2);
  assert.equal(plainHybrid.locomo!.retrievalAblation, null);
});

test('LongMemEval retrieval ablation pairs lexical and hybrid recall over identical sessions', async () => {
  const report = await runMemoryQa({
    chat: makeStub(semanticLongMemRespond),
    longmemeval: { cases: semanticLongMemEvalFixture(), kuLimit: 1, absLimit: 0 },
    retrievalMode: 'lexical',
    retrievalAblation: true,
    embedder: semanticEmbedder({ calls: 0 }),
  });
  const lme = report.longmemeval!;
  assert.equal(lme.overall.correct, 0);
  assert.equal(lme.answerableFalseAbstention, 1);
  assert.equal(lme.meanSessionRecall, 0);
  const ablation = lme.retrievalAblation!;
  assert.equal(ablation.secondary, 'hybrid');
  assert.equal(ablation.secondaryOverall.correct, 1);
  assert.equal(ablation.secondaryKnowledgeUpdate.correct, 1);
  assert.equal(ablation.secondaryAbstention.n, 0);
  assert.equal(ablation.secondaryMeanSessionRecall, 1);
  assert.equal(ablation.paired.leftOnly, 0);
  assert.equal(ablation.paired.rightOnly, 1);
  assert.equal(ablation.paired.pValue, 1);
  const item = lme.items[0]!;
  assert.deepEqual(item.retrievedIds, []);
  assert.deepEqual(item.pairedRetrievedIds, ['s1:0']);
  assert.equal(item.pairedSessionRecall, 1);
  assert.equal(item.pairedPrediction, 'Paris');
  assert.equal(item.pairedCorrect, true);

  const hybridReport = await runMemoryQa({
    chat: makeStub(semanticLongMemRespond),
    longmemeval: { cases: semanticLongMemEvalFixture(), kuLimit: 1, absLimit: 0 },
    retrievalMode: 'hybrid',
    retrievalAblation: true,
    embedder: semanticEmbedder({ calls: 0 }),
  });
  const hybrid = hybridReport.longmemeval!;
  assert.equal(hybrid.overall.correct, 1);
  assert.equal(hybrid.retrievalAblation!.secondary, 'lexical');
  assert.equal(hybrid.retrievalAblation!.secondaryOverall.correct, 0);
  assert.equal(hybrid.retrievalAblation!.secondaryKnowledgeUpdate.correct, 0);
  assert.equal(hybrid.retrievalAblation!.secondaryMeanSessionRecall, 0);
  assert.equal(hybrid.retrievalAblation!.paired.leftOnly, 1);
  assert.equal(hybrid.retrievalAblation!.paired.rightOnly, 0);

  // An abstention case exercises the abstention slice of the paired summary.
  const abstentionReport = await runMemoryQa({
    chat: makeStub(semanticLongMemRespond),
    longmemeval: {
      cases: parseLongMemEval([{
        question_id: 'dog_name_abs',
        question_type: 'single-session-user',
        question: 'What is my dog name?',
        answer: 'The information provided is not enough.',
        question_date: '2023/06/03 (Sat) 00:58',
        haystack_dates: ['2023/05/27 (Sat) 10:00'],
        haystack_session_ids: ['s1'],
        haystack_sessions: [[{ role: 'user', content: 'I have a cat.' }]],
        answer_session_ids: ['s1'],
      }]),
      kuLimit: 0,
      absLimit: 1,
    },
    retrievalMode: 'lexical',
    retrievalAblation: true,
    embedder: semanticEmbedder({ calls: 0 }),
  });
  const abstention = abstentionReport.longmemeval!;
  assert.equal(abstention.abstention.n, 1);
  assert.equal(abstention.abstention.correct, 1);
  assert.equal(abstention.retrievalAblation!.secondaryAbstention.n, 1);
  assert.equal(abstention.retrievalAblation!.secondaryAbstention.correct, 1);
});

function makeCortexSessions(options: { phantom?: boolean } = {}) {
  const owners: string[] = [];
  const ingested: MemoryQaSession[][] = [];
  const factory = (owner: string): MemoryQaSessionStore => {
    owners.push(owner);
    const sessions: MemoryQaSession[] = [];
    ingested.push(sessions);
    return {
      async ingest(batch) {
        sessions.push(...batch);
        return {
          sessions: sessions.length,
          turns: sessions.reduce((total, session) => total + session.turns.length, 0),
          skipped: [],
          duplicates: 0,
          replaced: 0,
        };
      },
      async search(query, searchOptions) {
        const stopwords = new Set(['the', 'what', 'when', 'did', 'about', 'is', 'my', 'this', 'that', 'and', 'for', 'with']);
        const terms = (query.toLowerCase().match(/[a-z0-9]+/g) ?? [])
          .filter((term) => term.length > 2 && !stopwords.has(term));
        const hits = sessions.map((session) => {
          const text = session.turns.map((turn) => turn.content).join('\n');
          const score = terms.filter((term) => text.toLowerCase().includes(term)).length;
          return { text, score, at: session.at };
        }).filter((hit) => hit.score > 0);
        hits.sort((a, b) => b.score - a.score);
        const selected = hits.slice(0, searchOptions.limit);
        if (options.phantom === true) selected.unshift({ text: 'phantom memory', score: 99, at: 0 });
        return selected.slice(0, searchOptions.limit);
      },
    };
  };
  return { factory, owners, ingested };
}

test('memory-qa validates memory backend and cortex session options', async () => {
  const chat = makeStub(() => 'x');
  const conversations = locomoFixture();
  const bad = async (options: unknown): Promise<void> => {
    assert.equal(await asyncCodeOf(() => runMemoryQa(options)), 'E_MEMORY_QA_INPUT');
  };
  await bad({ chat, locomo: { conversations }, memoryBackend: 'sqlite' });
  await bad({ chat, locomo: { conversations }, memoryBackend: 'cortex-federation' });
  await bad({ chat, locomo: { conversations }, memoryBackend: 'cortex-federation', cortexSessions: 'x' });
  await bad({ chat, locomo: { conversations }, memoryBackend: 'cortex-federation', cortexSessions: null });
  await bad({
    chat, locomo: { conversations }, memoryBackend: 'cortex-federation',
    cortexSessions: makeCortexSessions().factory, retrievalMode: 'hybrid',
  });
  await bad({
    chat, locomo: { conversations }, memoryBackend: 'cortex-federation',
    cortexSessions: makeCortexSessions().factory, retrievalAblation: true,
  });
  await bad({
    chat, locomo: { conversations }, memoryBackend: 'cortex-federation',
    cortexSessions: makeCortexSessions().factory, embedder: semanticEmbedder({ calls: 0 }),
  });
  await bad({ chat, locomo: { conversations }, cortexSessions: makeCortexSessions().factory });
  const lexical = await runMemoryQa({ chat, locomo: { conversations, limit: 1, baseline: false } });
  assert.equal(lexical.config.memoryBackend, 'federation');
});

test('cortex-federation arm recalls through session stores and maps hit text to entry ids', async () => {
  const cortex = makeCortexSessions();
  const chat = makeStub(locomoRespond);
  const report = await runMemoryQa({
    chat,
    locomo: { conversations: locomoFixture(), limit: 6, baseline: false },
    memoryBackend: 'cortex-federation',
    cortexSessions: cortex.factory,
  });
  assert.equal(report.config.memoryBackend, 'cortex-federation');
  assert.deepEqual(cortex.owners, ['conv-loco']);
  assert.deepEqual(cortex.ingested[0]?.map((session) => session.id), ['D1:1', 'D1:2', 'D2:1', 'D2:2']);
  assert.equal(cortex.ingested[0]?.[0]?.turns[0]?.role, 'user');
  const locomo = report.locomo!;
  assert.equal(locomo.exact.correct, 4);
  assert.equal(locomo.abstention.correct, 1);
  assert.ok(locomo.items[0]?.retrievedIds.includes('D1:1'));
  assert.equal(locomo.items[0]?.evidenceRecall, 1);
  assert.ok(locomo.items.every((item) => item.retrievedIds.every((id) => !id.startsWith('cortex:'))));
});

test('cortex-federation maps duplicate texts and keeps unmatched synthetic hit ids', async () => {
  const conversations = parseLocomo([{
    sample_id: 'conv-dup',
    conversation: {
      session_1_date_time: '1 May 2023',
      session_1: [
        { dia_id: 'D1:1', speaker: 'Alice', text: 'The cat is blue.' },
        { dia_id: 'D1:2', speaker: 'Bob', text: 'The cat is blue.' },
      ],
    },
    qa: [
      { question: 'What color is the cat?', answer: 'blue', evidence: ['D1:2'], category: 4 },
    ],
  }]);
  const chat = makeStub((messages) => {
    const user = messages[1]?.content ?? '';
    return user.includes('cat is blue') ? 'blue' : 'No information available.';
  });
  const cortex = makeCortexSessions({ phantom: true });
  const report = await runMemoryQa({
    chat,
    locomo: { conversations, limit: 1, baseline: false },
    memoryBackend: 'cortex-federation',
    cortexSessions: cortex.factory,
  });
  const item = report.locomo!.items[0]!;
  assert.deepEqual(item.retrievedIds, ['cortex:0', 'D1:1', 'D1:2']);
  assert.equal(item.evidenceRecall, 1);
  assert.equal(item.correct, true);
});

test('cortex-federation LongMemEval arm maps recalled session text to session ids', async () => {
  const cortex = makeCortexSessions();
  const chat = makeStub(longMemEvalRespond);
  const report = await runMemoryQa({
    chat,
    longmemeval: { cases: longMemEvalFixture(), kuLimit: 2, absLimit: 1, baseline: false },
    memoryBackend: 'cortex-federation',
    cortexSessions: cortex.factory,
  });
  const lme = report.longmemeval!;
  assert.equal(lme.overall.correct, 3);
  assert.deepEqual(
    lme.items.map((item) => [item.id, item.sessionRecall, item.retrievedIds]),
    [['ku-1', 1, ['s1:0']], ['ku-2', 0, ['s2:0']], ['miss_abs', 0, []]],
  );
  assert.ok(Math.abs(lme.meanSessionRecall - 1 / 3) < 1e-12);
  assert.deepEqual(cortex.owners, ['ku-1', 'ku-2', 'miss_abs']);
  assert.deepEqual(lme.items[0]?.retrievedIds, ['s1:0']);
});

test('cortex-federation reports a factory that does not return a session store', async () => {
  const chat = makeStub(() => 'x');
  const code = await asyncCodeOf(() => runMemoryQa({
    chat,
    locomo: { conversations: locomoFixture(), limit: 1, baseline: false },
    memoryBackend: 'cortex-federation',
    cortexSessions: () => ({} as never),
  }));
  assert.equal(code, 'E_FEDERATION_MEMORY_BACKEND');
});

test('memory-qa validates backend ablation options', async () => {
  const chat = makeStub(() => 'x');
  const conversations = locomoFixture();
  const bad = async (options: unknown): Promise<void> => {
    assert.equal(await asyncCodeOf(() => runMemoryQa(options)), 'E_MEMORY_QA_INPUT');
  };
  await bad({ chat, locomo: { conversations }, memoryBackendAblation: 'true' });
  await bad({ chat, locomo: { conversations }, memoryBackendAblation: true });
  await bad({
    chat, locomo: { conversations }, memoryBackendAblation: true,
    retrievalMode: 'hybrid', cortexSessions: makeCortexSessions().factory,
  });
  await bad({
    chat, locomo: { conversations }, memoryBackendAblation: true, retrievalAblation: true,
    cortexSessions: makeCortexSessions().factory,
  });
  await bad({
    chat, locomo: { conversations }, memoryBackendAblation: true,
    cortexSessions: makeCortexSessions().factory, embedder: semanticEmbedder({ calls: 0 }),
  });
  await bad({
    chat, locomo: { conversations },
    memoryBackend: 'cortex-federation', memoryBackendAblation: true,
  });
});

test('memory backend ablation pairs federation primary with cortex-federation on the same items', async () => {
  const cortex = makeCortexSessions();
  const chat = makeStub(locomoRespond);
  const report = await runMemoryQa({
    chat,
    locomo: { conversations: locomoFixture(), limit: 6, baseline: false },
    memoryBackend: 'federation',
    memoryBackendAblation: true,
    cortexSessions: cortex.factory,
  });
  assert.equal(report.config.memoryBackend, 'federation');
  assert.equal(report.config.memoryBackendAblation, true);
  assert.equal(report.config.retrievalAblation, false);
  const locomo = report.locomo!;
  assert.equal(locomo.retrievalAblation, null);
  assert.equal(locomo.backendAblation?.secondary, 'cortex-federation');
  assert.equal(locomo.exact.correct, 4);
  assert.equal(locomo.backendAblation?.secondaryExact.correct, 4);
  assert.deepEqual(locomo.backendAblation?.paired, { leftOnly: 0, rightOnly: 0, pValue: 1 });
  assert.equal(locomo.backendAblation?.secondaryMeanEvidenceRecall, locomo.meanEvidenceRecall);
  assert.deepEqual(cortex.owners, ['conv-loco']);
  assert.ok(locomo.items[1]?.pairedRetrievedIds?.includes('D2:1'));
  assert.ok(locomo.items[0]?.retrievedIds.includes('D1:1'));
});

test('memory backend ablation from a cortex primary pairs with federation on LongMemEval', async () => {
  const cortex = makeCortexSessions();
  const chat = makeStub(longMemEvalRespond);
  const report = await runMemoryQa({
    chat,
    longmemeval: { cases: longMemEvalFixture(), kuLimit: 2, absLimit: 1, baseline: false },
    memoryBackend: 'cortex-federation',
    memoryBackendAblation: true,
    cortexSessions: cortex.factory,
  });
  assert.equal(report.config.memoryBackendAblation, true);
  const lme = report.longmemeval!;
  assert.equal(lme.backendAblation?.secondary, 'federation');
  assert.equal(lme.overall.correct, 3);
  assert.equal(lme.backendAblation?.secondaryOverall.correct, 3);
  assert.deepEqual(lme.backendAblation?.paired, { leftOnly: 0, rightOnly: 0, pValue: 1 });
  assert.equal(lme.items[0]?.pairedCorrect, true);
  assert.deepEqual(lme.items[0]?.pairedRetrievedIds, ['s1:0']);
  assert.equal(lme.backendAblation?.secondaryMeanSessionRecall, lme.meanSessionRecall);
});
