import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMORY_QA_JUDGE_AUDIT_PROBES, parseLocomo, parseLongMemEval, runMemoryQa,
} from '../dist/index.js';
import type {
  LoCoMoConversation, LongMemEvalCase, MemoryQaChat, MemoryQaMessage,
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
  await bad({ chat, longmemeval: null });
  await bad({ chat, longmemeval: 'bad' });
  await bad({ chat, longmemeval: { cases: [] } });
  await bad({ chat, longmemeval: { cases: 'bad' } });
  await bad({ chat, longmemeval: { cases, kuLimit: -1 } });
  await bad({ chat, longmemeval: { cases, absLimit: 1.5 } });
  await bad({ chat, longmemeval: { cases, baseline: 1 } });
  await bad({ chat, locomo: { conversations }, retrievalLimit: 0 });
  await bad({ chat, locomo: { conversations }, retrievalLimit: 17 });
  await bad({ chat, locomo: { conversations }, maxTextChars: 10 });
  await bad({ chat, locomo: { conversations }, readerMaxTokens: 0 });
  await bad({ chat, locomo: { conversations }, judgeMaxTokens: 0 });
  await bad({ chat, locomo: { conversations }, model: '' });
  await bad({ chat, locomo: { conversations }, model: 5 });
  await bad({ chat, locomo: { conversations }, now: 'tomorrow' });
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
});
