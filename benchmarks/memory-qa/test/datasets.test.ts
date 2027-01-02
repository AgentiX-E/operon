import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMORY_QA_SOURCES, conversationEntries, longMemEvalEntries, parseJsonText, parseLocomo,
  parseLongMemEval, selectLoCoMoQa, selectLongMemEvalSubset, sha256Hex, verifySourceBytes,
  longMemEvalCategoryOf,
} from '../dist/index.js';
import type { LoCoMoConversation, LongMemEvalCase } from '../dist/index.js';

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'NO_THROW';
};
const asyncCodeOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'NO_THROW';
};

const CONV_A = {
  sample_id: 'conv-a',
  conversation: {
    speaker_a: 'Alice',
    speaker_b: 'Bob',
    session_1_date_time: '1:00 pm on 1 May, 2023',
    session_1: [
      { dia_id: 'D1:1', speaker: 'Alice', text: 'I researched adoption agencies.' },
      { dia_id: 'D1:2', speaker: 'Bob', text: 'That sounds important.' },
    ],
    session_2_date_time: '2:00 pm on 2 May, 2023',
    session_2: [
      { dia_id: 'D2:1', speaker: 'Alice', text: 'I went to the park.' },
    ],
  },
  qa: [
    { question: 'What did Alice research?', answer: 'adoption agencies', evidence: ['D1:1'], category: 1 },
    { question: 'When did Alice go?', answer: 2023, evidence: ['D2:1'], category: 2 },
    { question: 'Which fields?', answer: 'a;b', evidence: ['D1:1', 'D2:1'], category: 3 },
    { question: 'Where did Alice go?', answer: 'park', evidence: ['D2:1'], category: 4 },
    { question: 'Did Alice buy a car?', adversarial_answer: 'a red car', evidence: ['D1:2'], category: 5 },
    { question: 'Anything else?', answer: 'x', evidence: [], category: 4 },
  ],
};

const CONV_B = {
  sample_id: 'conv-b',
  conversation: {
    session_1_date_time: '3:00 pm on 3 May, 2023',
    session_1: [{ dia_id: 'B1:1', speaker: 'Cara', text: 'Hello there.' }],
    session_2_date_time: '4:00 pm on 3 May, 2023',
    session_2: [{ dia_id: 'B2:1', speaker: 'Dan', text: 'Goodbye.' }],
  },
  qa: [
    { question: 'Who said hello?', answer: 'Cara', evidence: ['B1:1'], category: 4 },
    { question: 'Who said bye?', answer: 'Dan', evidence: ['B2:1'], category: 1 },
  ],
};

const LME_ITEM = {
  question_id: 'q-ku',
  question_type: 'knowledge-update',
  question: 'What is my favorite color?',
  answer: 'blue',
  question_date: '2023/06/01 (Thu) 00:58',
  haystack_dates: ['2023/05/25 (Thu) 20:21', '2023/05/27 (Sat) 10:20'],
  haystack_session_ids: ['s1', 's2'],
  haystack_sessions: [
    [{ role: 'user', content: 'My favorite color is blue.' }],
    [{ role: 'assistant', content: 'Noted blue.' }],
  ],
  answer_session_ids: ['s1'],
};
const LME_ABS = {
  question_id: 'miss_abs',
  question_type: 'temporal-reasoning',
  question: 'When did I fix the fence?',
  answer: 42,
  question_date: '2023/06/02 (Fri) 00:58',
  haystack_dates: ['2023/05/25 (Thu) 20:21'],
  haystack_session_ids: ['a1'],
  haystack_sessions: [[{ role: 'user', content: 'I fixed the fence last week.' }]],
  answer_session_ids: [],
};

function mutate(base: Record<string, unknown>, change: (copy: Record<string, unknown>) => void) {
  const copy = structuredClone(base);
  change(copy);
  return copy;
}

test('verifySourceBytes checks pinned length and sha256 with injectable sources', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(codeOf(() => verifySourceBytes('missing', new Uint8Array(0))), 'E_MEMORY_QA_INPUT');
  const sources = {
    demo: { url: 'https://example.invalid/demo', sha256: sha256Hex('abc'), bytes: 3 },
  };
  assert.equal(verifySourceBytes('demo', new TextEncoder().encode('abc'), sources), sha256Hex('abc'));
  assert.equal(
    codeOf(() => verifySourceBytes('demo', new TextEncoder().encode('ab'), sources)),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => verifySourceBytes('demo', new TextEncoder().encode('abd'), sources)),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(MEMORY_QA_SOURCES.locomo.bytes, 2805274);
  assert.equal(MEMORY_QA_SOURCES.longmemevalOracle.bytes, 15388478);
});

test('parseJsonText reports malformed JSON as a dataset error', () => {
  assert.deepEqual(parseJsonText('{"ok":true}', 'fixture'), { ok: true });
  assert.equal(codeOf(() => parseJsonText('{', 'fixture')), 'E_MEMORY_QA_DATASET');
});

test('parseLocomo normalizes conversations, turns, categories and numeric answers', () => {
  const parsed = parseLocomo([CONV_A, CONV_B]);
  assert.equal(parsed.length, 2);
  const first = parsed[0] as LoCoMoConversation;
  assert.equal(first.id, 'conv-a');
  assert.equal(first.turns.length, 3);
  assert.deepEqual(first.turns.map((turn) => turn.id), ['D1:1', 'D1:2', 'D2:1']);
  assert.equal(first.turns[2]?.date, '2:00 pm on 2 May, 2023');
  assert.equal(first.qa.length, 6);
  assert.equal(first.qa[1]?.answer, '2023');
  assert.equal(first.qa[4]?.answer, null);
  assert.equal(first.qa[4]?.adversarialAnswer, 'a red car');
  assert.equal(first.qa[0]?.adversarialAnswer, null);
  assert.deepEqual([...(first.qa[5]?.evidence ?? [])], []);
  assert.equal(first.qa[0]?.id, 'conv-a:0');
  assert.equal(Object.isFrozen(first), true);
});

test('parseLocomo rejects malformed conversation and QA shapes', () => {
  assert.equal(codeOf(() => parseLocomo({})), 'E_MEMORY_QA_DATASET');
  assert.equal(codeOf(() => parseLocomo([])), 'E_MEMORY_QA_DATASET');
  assert.equal(codeOf(() => parseLocomo([null])), 'E_MEMORY_QA_DATASET');
  assert.equal(codeOf(() => parseLocomo([mutate(CONV_A, (c) => { c.sample_id = ''; })])), 'E_MEMORY_QA_DATASET');
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => { c.conversation = 'bad'; })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(codeOf(() => parseLocomo([mutate(CONV_A, (c) => { c.qa = {}; })])), 'E_MEMORY_QA_DATASET');
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => { c.conversation = { speaker_a: 'A' }; })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const conv = c.conversation as Record<string, unknown>;
      delete conv.session_1_date_time;
    })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const conv = c.conversation as Record<string, unknown>;
      conv.session_1 = 'bad';
    })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const conv = c.conversation as Record<string, unknown>;
      conv.session_1 = ['bad'];
    })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const conv = c.conversation as Record<string, unknown>;
      const turns = conv.session_1 as Array<Record<string, unknown>>;
      turns[1]!.dia_id = 'D1:1';
    })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const conv = c.conversation as Record<string, unknown>;
      const turns = conv.session_1 as Array<Record<string, unknown>>;
      turns[0]!.speaker = '';
    })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const conv = c.conversation as Record<string, unknown>;
      const turns = conv.session_1 as Array<Record<string, unknown>>;
      turns[0]!.text = '';
    })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => { c.qa = [null]; })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const qa = c.qa as Array<Record<string, unknown>>;
      qa[0]!.question = '';
    })])),
    'E_MEMORY_QA_DATASET',
  );
  for (const badCategory of ['1', 1.5, 6]) {
    assert.equal(
      codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
        const qa = c.qa as Array<Record<string, unknown>>;
        qa[0]!.category = badCategory;
      })])),
      'E_MEMORY_QA_DATASET',
    );
  }
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const qa = c.qa as Array<Record<string, unknown>>;
      qa[0]!.evidence = 'D1:1';
    })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const qa = c.qa as Array<Record<string, unknown>>;
      qa[0]!.evidence = [1];
    })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const qa = c.qa as Array<Record<string, unknown>>;
      delete qa[4]!.adversarial_answer;
    })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const qa = c.qa as Array<Record<string, unknown>>;
      qa[0]!.answer = true;
    })])),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    codeOf(() => parseLocomo([mutate(CONV_A, (c) => {
      const qa = c.qa as Array<Record<string, unknown>>;
      qa[0]!.answer = '  ';
    })])),
    'E_MEMORY_QA_DATASET',
  );
});

test('parseLongMemEval normalizes cases, sessions and abstention flags', () => {
  const parsed = parseLongMemEval([LME_ITEM, LME_ABS]);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.id, 'q-ku');
  assert.equal(parsed[0]?.abstention, false);
  assert.equal(parsed[0]?.sessions.length, 2);
  assert.equal(parsed[0]?.sessions[1]?.turns[0]?.content, 'Noted blue.');
  assert.deepEqual([...(parsed[0]?.answerSessionIds ?? [])], ['s1']);
  assert.equal(parsed[1]?.abstention, true);
  assert.equal(parsed[1]?.answer, '42');
  assert.equal(Object.isFrozen(parsed[0]?.sessions[0]), true);
});

test('parseLongMemEval rejects malformed shapes', () => {
  assert.equal(codeOf(() => parseLongMemEval({})), 'E_MEMORY_QA_DATASET');
  assert.equal(codeOf(() => parseLongMemEval([])), 'E_MEMORY_QA_DATASET');
  assert.equal(codeOf(() => parseLongMemEval([null])), 'E_MEMORY_QA_DATASET');
  const bad = (change: (copy: Record<string, unknown>) => void) =>
    codeOf(() => parseLongMemEval([mutate(LME_ITEM, change)]));
  assert.equal(bad((c) => { c.question_id = ''; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.question_type = ''; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.question_type = 'single-session'; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.question_type = 'bogus-category'; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.question = ''; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.question_date = ''; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.answer = true; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.answer = ' '; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.haystack_dates = 'x'; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.haystack_dates = [1]; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.haystack_session_ids = 'x'; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.haystack_session_ids = [1]; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.haystack_sessions = 'x'; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.haystack_sessions = [1]; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.haystack_dates = ['d']; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.haystack_session_ids = ['s1']; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.answer_session_ids = 'x'; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.answer_session_ids = [1]; }), 'E_MEMORY_QA_DATASET');
  assert.equal(bad((c) => { c.haystack_sessions = [[null], []]; }), 'E_MEMORY_QA_DATASET');
  assert.equal(
    bad((c) => { c.haystack_sessions = [[{ role: '', content: 'x' }], []]; }),
    'E_MEMORY_QA_DATASET',
  );
  assert.equal(
    bad((c) => { c.haystack_sessions = [[{ role: 'user', content: '' }], []]; }),
    'E_MEMORY_QA_DATASET',
  );
});

test('selectLoCoMoQa round-robins categories and conversations', () => {
  const conversations = parseLocomo([CONV_A, CONV_B]);
  assert.equal(codeOf(() => selectLoCoMoQa(conversations, 0)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => selectLoCoMoQa(conversations, 1.5)), 'E_MEMORY_QA_INPUT');
  const picked = selectLoCoMoQa(conversations, 7);
  assert.deepEqual(picked.map((sample) => sample.qa.category), [1, 2, 3, 4, 5, 1, 4]);
  assert.deepEqual(
    picked.map((sample) => sample.qa.id),
    ['conv-a:0', 'conv-a:1', 'conv-a:2', 'conv-a:3', 'conv-a:4', 'conv-b:1', 'conv-b:0'],
  );
  assert.deepEqual(
    [...new Set(picked.map((sample) => sample.conversation.id))],
    ['conv-a', 'conv-b'],
  );
  const all = selectLoCoMoQa(conversations, 100);
  assert.equal(all.length, 8);
  assert.equal(Object.isFrozen(picked), true);
});

test('selectLoCoMoQa filters requested categories in the given order', () => {
  const conversations = parseLocomo([CONV_A, CONV_B]);
  const onlyFour = selectLoCoMoQa(conversations, 100, [4]);
  assert.deepEqual(onlyFour.map((sample) => sample.qa.id), ['conv-a:3', 'conv-b:0', 'conv-a:5']);
  const twoThenFour = selectLoCoMoQa(conversations, 100, [2, 4]);
  assert.deepEqual(
    twoThenFour.map((sample) => sample.qa.id),
    ['conv-a:1', 'conv-a:3', 'conv-b:0', 'conv-a:5'],
  );
  assert.deepEqual(
    selectLoCoMoQa(conversations, 2, [4]).map((sample) => sample.qa.id),
    ['conv-a:3', 'conv-b:0'],
  );
  for (const bad of [[], [0], [6], [1.5], ['1'], [1, 1], null]) {
    assert.equal(
      codeOf(() => selectLoCoMoQa(conversations, 3, bad as never)),
      'E_MEMORY_QA_INPUT',
    );
  }
});

test('selectLongMemEvalSubset filters update and abstention subsets', () => {
  const cases = parseLongMemEval([LME_ITEM, LME_ABS, {
    ...LME_ITEM, question_id: 'q-other', question_type: 'multi-session',
  }, { ...LME_ITEM, question_id: 'q-ku_abs', question_type: 'knowledge-update' }]);
  assert.equal(codeOf(() => selectLongMemEvalSubset(cases, -1, 1)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => selectLongMemEvalSubset(cases, 1, 1.5)), 'E_MEMORY_QA_INPUT');
  const selection = selectLongMemEvalSubset(cases, 1, 2);
  assert.deepEqual(selection.knowledgeUpdate.map((item) => item.id), ['q-ku']);
  assert.deepEqual(selection.abstention.map((item) => item.id), ['miss_abs', 'q-ku_abs']);
  assert.deepEqual(selection.available, {
    singleSessionUser: 0,
    singleSessionAssistant: 0,
    multiSession: 1,
    knowledgeUpdate: 1,
    temporalReasoning: 0,
    abstention: 2,
  });
  const zero = selectLongMemEvalSubset(cases, 0, 0);
  assert.equal(zero.knowledgeUpdate.length, 0);
  assert.equal(zero.abstention.length, 0);
});

test('selectLongMemEvalSubset counts and limits all five categories independently', () => {
  const lmeCase = (id: string, questionType: string) => ({
    ...LME_ITEM,
    question_id: id,
    question_type: questionType,
  });
  const cases = parseLongMemEval([
    lmeCase('u1', 'single-session-user'),
    lmeCase('u2', 'single-session-user'),
    lmeCase('a1', 'single-session-assistant'),
    lmeCase('a2', 'single-session-assistant'),
    lmeCase('m1', 'multi-session'),
    lmeCase('k1', 'knowledge-update'),
    lmeCase('k2', 'knowledge-update'),
    lmeCase('t1', 'temporal-reasoning'),
    lmeCase('t_abs', 'temporal-reasoning'),
    lmeCase('u_abs', 'single-session-user'),
  ]);
  assert.deepEqual(selectLongMemEvalSubset(cases, 0, 0).available, {
    singleSessionUser: 2,
    singleSessionAssistant: 2,
    multiSession: 1,
    knowledgeUpdate: 2,
    temporalReasoning: 1,
    abstention: 2,
  });

  // Defaults leave the four new categories empty so old callers are unchanged.
  const legacy = selectLongMemEvalSubset(cases, 1, 1);
  assert.deepEqual(legacy.knowledgeUpdate.map((item) => item.id), ['k1']);
  assert.deepEqual(legacy.abstention.map((item) => item.id), ['t_abs']);
  assert.deepEqual(legacy.singleSessionUser, []);
  assert.deepEqual(legacy.singleSessionAssistant, []);
  assert.deepEqual(legacy.multiSession, []);
  assert.deepEqual(legacy.temporalReasoning, []);

  const limited = selectLongMemEvalSubset(cases, 1, 0, {
    singleSessionUser: 2,
    singleSessionAssistant: 1,
    multiSession: 1,
    temporalReasoning: 1,
  });
  assert.deepEqual(limited.singleSessionUser.map((item) => item.id), ['u1', 'u2']);
  assert.deepEqual(limited.singleSessionAssistant.map((item) => item.id), ['a1']);
  assert.deepEqual(limited.multiSession.map((item) => item.id), ['m1']);
  assert.deepEqual(limited.knowledgeUpdate.map((item) => item.id), ['k1']);
  assert.deepEqual(limited.temporalReasoning.map((item) => item.id), ['t1']);
  assert.deepEqual(limited.abstention, []);

  const ssuOnly = selectLongMemEvalSubset(cases, 0, 0, { singleSessionUser: 1 });
  assert.deepEqual(ssuOnly.singleSessionUser.map((item) => item.id), ['u1']);
  assert.equal(ssuOnly.singleSessionAssistant.length, 0);
  assert.equal(ssuOnly.knowledgeUpdate.length, 0);
  assert.equal(ssuOnly.abstention.length, 0);

  for (const badLimits of [
    { singleSessionUser: -1 },
    { singleSessionAssistant: 1.5 },
    { multiSession: '1' },
    { temporalReasoning: Number.NaN },
    { bogusCategory: 2 },
    null,
  ]) {
    assert.equal(
      codeOf(() => selectLongMemEvalSubset(cases, 0, 0, badLimits as never)),
      'E_MEMORY_QA_INPUT',
    );
  }
  const forged = { ...(cases[0] as LongMemEvalCase), questionType: 'forged-category' };
  assert.equal(
    codeOf(() => selectLongMemEvalSubset([forged], 1, 0)),
    'E_MEMORY_QA_INPUT',
  );
});

test('conversationEntries chunks long turns and skips blank chunks', () => {
  const conversations = parseLocomo([CONV_A]);
  const conversation = conversations[0] as LoCoMoConversation;
  assert.equal(codeOf(() => conversationEntries(conversation, 0)), 'E_MEMORY_QA_INPUT');
  const entries = conversationEntries(conversation);
  assert.equal(entries[0]?.id, 'D1:1');
  assert.equal(entries[0]?.text, '[1:00 pm on 1 May, 2023] Alice: I researched adoption agencies.');

  const longConversation = parseLocomo([mutate(CONV_A, (c) => {
    const conv = c.conversation as Record<string, unknown>;
    conv.session_1 = [{ dia_id: 'L1', speaker: 'A', text: 'a'.repeat(100) }];
    conv.session_2 = [];
  })])[0] as LoCoMoConversation;
  const chunked = conversationEntries(longConversation, 64);
  assert.equal(chunked.length, 3);
  assert.deepEqual(chunked.map((entry) => entry.id), ['L1', 'L1#1', 'L1#2']);
  for (const entry of chunked) assert.ok(entry.text.length <= 64);

  const blankFirst = parseLocomo([mutate(CONV_A, (c) => {
    const conv = c.conversation as Record<string, unknown>;
    conv.session_1 = [{
      dia_id: 'W1', speaker: 'A', text: `${' '.repeat(53)}hello`,
    }];
    conv.session_2 = [];
  })])[0] as LoCoMoConversation;
  const skipped = conversationEntries(blankFirst, 64);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0]?.id, 'W1');
  assert.match(skipped[0]?.text ?? '', /hello$/);

  const longPrefix = parseLocomo([mutate(CONV_A, (c) => {
    const conv = c.conversation as Record<string, unknown>;
    conv.session_1_date_time = 'x'.repeat(60);
    conv.session_1 = [{ dia_id: 'P1', speaker: 'A', text: 'hello' }];
    conv.session_2 = [];
  })])[0] as LoCoMoConversation;
  assert.equal(codeOf(() => conversationEntries(longPrefix, 64)), 'E_MEMORY_QA_INPUT');
});

test('longMemEvalEntries flattens sessions with dates and chunk suffixes', () => {
  const cases = parseLongMemEval([LME_ITEM, {
    ...LME_ITEM,
    question_id: 'q-long',
    haystack_dates: ['d1'],
    haystack_session_ids: ['sess'],
    haystack_sessions: [[
      { role: 'user', content: 'x'.repeat(100) },
      { role: 'assistant', content: 'short' },
    ]],
    answer_session_ids: ['sess'],
  }]);
  const item = cases[1] as LongMemEvalCase;
  assert.equal(codeOf(() => longMemEvalEntries(item, 0)), 'E_MEMORY_QA_INPUT');
  const entries = longMemEvalEntries(item, 64);
  assert.deepEqual(entries.map((entry) => entry.id), ['sess:0', 'sess:0#1', 'sess:1']);
  for (const entry of entries) assert.ok(entry.text.length <= 64);
  assert.equal(entries[2]?.text, '[d1] assistant: short');
});

// Keep the async helper referenced so the import stays intentional for future
// async dataset fetchers without tripping noUnusedLocals.
void asyncCodeOf;

test('single-session-preference rows parse but stay out of the five scored categories', () => {
  const cases = parseLongMemEval([
    { ...LME_ITEM, question_id: 'pref-1', question_type: 'single-session-preference' },
    { ...LME_ITEM, question_id: 'q-ssu', question_type: 'single-session-user' },
  ]);
  const selection = selectLongMemEvalSubset(cases, 0, 0, { singleSessionUser: 5 });
  assert.equal(selection.available.singleSessionUser, 1);
  assert.equal(selection.available.multiSession, 0);
  assert.equal(selection.available.abstention, 0);
  assert.equal(selection.singleSessionUser.length, 1);
  assert.equal(longMemEvalCategoryOf(cases[0]!), null);
});
