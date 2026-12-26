// Benchmark runner for the memory-qa calibration harness.
//
// Each LoCoMo conversation (or LongMemEval question) is ingested into the
// product federation memory facade over an in-process site log, then queried
// with the raw question. The reader and judge are provider-agnostic chat
// callables injected by the caller, so unit tests use deterministic stubs and
// the GitHub workflow wires the budgeted DeepSeek client. This module lives on
// the benchmark side and is never imported by a product package.

import { createFederationMemory, createSite } from '@agentix-e/operon-federation';
import {
  conversationEntries, inputError, longMemEvalEntries, selectLoCoMoQa, selectLongMemEvalSubset,
} from './datasets.js';
import {
  buildLongMemEvalJudgePrompt, buildReaderMessages, loCoMoExactMatch, memoryQaPromptDigests,
  pairedExactMcNemar, parseJudgeVerdict, scoreLoCoMoAnswer, summarizeBinary,
} from './scoring.js';
import type { LoCoMoScore, LongMemEvalJudgeInput } from './scoring.js';
import { MEMORY_QA_ERRORS, MemoryQaError } from './types.js';
import type {
  BinarySummary, LoCoMoCategorySummary, LoCoMoConversation, LoCoMoItemRecord, LoCoMoQa,
  LoCoMoSummary, LongMemEvalCase, LongMemEvalItemRecord, LongMemEvalSummary, MemoryQaChat,
  MemoryQaReport,
} from './types.js';

export const MEMORY_QA_REPORT_SCHEMA = 'operon.benchmark.memory-qa/v1';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function integerOption(
  value: unknown,
  label: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw inputError(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function booleanOption(value: unknown, label: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw inputError(`${label} must be a boolean`);
  return value;
}

function modelOption(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw inputError('model must be a non-empty string');
  }
  return value;
}

function nowOption(value: unknown): () => string {
  if (value === undefined) return () => new Date().toISOString();
  if (typeof value !== 'function') throw inputError('now must be a function');
  return value as () => string;
}

interface LoCoMoArmOptions {
  readonly conversations: readonly LoCoMoConversation[];
  readonly limit: number;
  readonly baseline: boolean;
}

interface LongMemEvalArmOptions {
  readonly cases: readonly LongMemEvalCase[];
  readonly kuLimit: number;
  readonly absLimit: number;
  readonly baseline: boolean;
}

interface ParsedOptions {
  readonly chat: MemoryQaChat;
  readonly locomo: LoCoMoArmOptions | null;
  readonly longmemeval: LongMemEvalArmOptions | null;
  readonly retrievalLimit: number;
  readonly maxTextChars: number;
  readonly readerMaxTokens: number;
  readonly judgeMaxTokens: number;
  readonly model: string | null;
  readonly now: () => string;
}

function parseLoCoMoArm(raw: unknown): LoCoMoArmOptions {
  if (!isRecord(raw)) throw inputError('locomo options must be an object');
  const conversations = raw.conversations;
  if (!Array.isArray(conversations) || conversations.length === 0) {
    throw inputError('locomo options need a non-empty conversations array');
  }
  return Object.freeze({
    conversations: conversations as readonly LoCoMoConversation[],
    limit: integerOption(raw.limit, 'locomo.limit', 30, 1, 1000),
    baseline: booleanOption(raw.baseline, 'locomo.baseline'),
  });
}

function parseLongMemEvalArm(raw: unknown): LongMemEvalArmOptions {
  if (!isRecord(raw)) throw inputError('longmemeval options must be an object');
  const cases = raw.cases;
  if (!Array.isArray(cases) || cases.length === 0) {
    throw inputError('longmemeval options need a non-empty cases array');
  }
  return Object.freeze({
    cases: cases as readonly LongMemEvalCase[],
    kuLimit: integerOption(raw.kuLimit, 'longmemeval.kuLimit', 20, 0, 500),
    absLimit: integerOption(raw.absLimit, 'longmemeval.abstentionLimit', 20, 0, 500),
    baseline: booleanOption(raw.baseline, 'longmemeval.baseline'),
  });
}

const OPTION_KEYS = new Set([
  'chat', 'locomo', 'longmemeval', 'retrievalLimit', 'maxTextChars',
  'readerMaxTokens', 'judgeMaxTokens', 'model', 'now',
]);

function parseOptions(raw: unknown): ParsedOptions {
  if (!isRecord(raw)) throw inputError('runMemoryQa needs an options object');
  const unknown = Object.keys(raw).filter((key) => !OPTION_KEYS.has(key));
  if (unknown.length > 0) throw inputError('memory-qa options have unknown fields', { unknown });
  const chat = raw.chat;
  if (!isRecord(chat) || typeof chat.chat !== 'function') {
    throw new MemoryQaError(MEMORY_QA_ERRORS.INPUT, 'memory-qa needs a chat client with a chat method');
  }
  const locomo = raw.locomo === undefined ? null : parseLoCoMoArm(raw.locomo);
  const longmemeval = raw.longmemeval === undefined ? null : parseLongMemEvalArm(raw.longmemeval);
  if (locomo === null && longmemeval === null) {
    throw inputError('memory-qa needs at least one of locomo or longmemeval');
  }
  return Object.freeze({
    chat: chat as unknown as MemoryQaChat,
    locomo,
    longmemeval,
    retrievalLimit: integerOption(raw.retrievalLimit, 'retrievalLimit', 8, 1, 16),
    maxTextChars: integerOption(raw.maxTextChars, 'maxTextChars', 2000, 64, 2000),
    readerMaxTokens: integerOption(raw.readerMaxTokens, 'readerMaxTokens', 96, 1, 2048),
    judgeMaxTokens: integerOption(raw.judgeMaxTokens, 'judgeMaxTokens', 8, 1, 128),
    model: modelOption(raw.model),
    now: nowOption(raw.now),
  });
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

async function readAnswer(
  chat: MemoryQaChat,
  entries: readonly { readonly id: string; readonly text: string }[],
  question: string,
  maxTokens: number,
): Promise<string> {
  const reply = await chat.chat(buildReaderMessages(entries, question), { maxTokens });
  return typeof reply.content === 'string' ? reply.content.trim() : String(reply.content);
}

async function ingestEntries(
  memory: ReturnType<typeof createFederationMemory>,
  owner: string,
  entries: readonly { readonly id: string; readonly text: string }[],
): Promise<void> {
  for (const entry of entries) {
    await memory.propose({ owner, entry: { id: entry.id, text: entry.text } });
  }
}

async function runLoCoMoArm(
  options: ParsedOptions,
  arm: LoCoMoArmOptions,
): Promise<LoCoMoSummary> {
  const samples = selectLoCoMoQa(arm.conversations, arm.limit);
  const groups = new Map<string, { readonly conversation: LoCoMoConversation; readonly items: LoCoMoQa[] }>();
  for (const sample of samples) {
    const existing = groups.get(sample.conversation.id);
    if (existing === undefined) {
      groups.set(sample.conversation.id, { conversation: sample.conversation, items: [sample.qa] });
    } else {
      existing.items.push(sample.qa);
    }
  }
  const records: LoCoMoItemRecord[] = [];
  for (const [conversationId, group] of groups) {
    const memory = createFederationMemory(createSite({ epoch: 1, role: 'home' }));
    await ingestEntries(memory, conversationId, conversationEntries(group.conversation, options.maxTextChars));
    for (const qa of group.items) {
      const recalled = await memory.recall({
        owner: conversationId, query: qa.question, limit: options.retrievalLimit,
      });
      const items = recalled.items;
      const retrievedIds = items.map((item) => item.id);
      let hits = 0;
      for (const evidenceId of qa.evidence) {
        if (retrievedIds.includes(evidenceId)) hits += 1;
      }
      const evidenceRecall = qa.evidence.length === 0 ? 0 : hits / qa.evidence.length;
      const prediction = await readAnswer(options.chat, items, qa.question, options.readerMaxTokens);
      const score: LoCoMoScore = scoreLoCoMoAnswer(qa.category, prediction, qa.answer);
      let baselinePrediction: string | null = null;
      let baselineScore: LoCoMoScore | null = null;
      if (arm.baseline) {
        baselinePrediction = await readAnswer(options.chat, [], qa.question, options.readerMaxTokens);
        baselineScore = scoreLoCoMoAnswer(qa.category, baselinePrediction, qa.answer);
      }
      records.push(Object.freeze({
        id: qa.id,
        conversationId,
        category: qa.category,
        evidenceRecall,
        retrievedIds,
        f1: score.f1,
        exact: score.exact,
        correct: score.correct,
        abstained: score.abstained,
        prediction,
        baselineF1: baselineScore === null ? null : baselineScore.f1,
        baselineExact: baselineScore === null ? null : baselineScore.exact,
        baselineCorrect: baselineScore === null ? null : baselineScore.correct,
        baselineAbstained: baselineScore === null ? null : baselineScore.abstained,
        baselinePrediction,
      }));
    }
  }
  return summarizeLoCoMo(records, groups.size, arm.baseline);
}

function summarizeLoCoMo(
  records: readonly LoCoMoItemRecord[],
  conversationCount: number,
  withBaseline: boolean,
): LoCoMoSummary {
  const f1Values: number[] = [];
  const exactFlags: boolean[] = [];
  const abstentionFlags: boolean[] = [];
  const baselineF1: number[] = [];
  const baselineExact: boolean[] = [];
  const baselineAbstention: boolean[] = [];
  const baselineCorrect: boolean[] = [];
  const correctFlags: boolean[] = [];
  for (const record of records) {
    if (record.f1 !== null) f1Values.push(record.f1);
    if (record.exact !== null) exactFlags.push(record.exact);
    if (record.category === 5) abstentionFlags.push(record.correct);
    correctFlags.push(record.correct);
    if (withBaseline) {
      if (record.baselineF1 !== null) baselineF1.push(record.baselineF1);
      if (record.baselineExact !== null) baselineExact.push(record.baselineExact);
      if (record.category === 5) baselineAbstention.push(record.baselineCorrect === true);
      baselineCorrect.push(record.baselineCorrect === true);
    }
  }
  const byCategory: Record<string, LoCoMoCategorySummary> = {};
  for (const category of [1, 2, 3, 4, 5]) {
    const rows = records.filter((record) => record.category === category);
    if (rows.length === 0) continue;
    const catF1: number[] = [];
    const catExact: boolean[] = [];
    let recallSum = 0;
    for (const row of rows) {
      if (row.f1 !== null) catF1.push(row.f1);
      if (row.exact !== null) catExact.push(row.exact);
      recallSum += row.evidenceRecall;
    }
    byCategory[String(category)] = Object.freeze({
      n: rows.length,
      meanF1: meanOf(catF1),
      exact: summarizeBinary(catExact),
      meanEvidenceRecall: recallSum / rows.length,
    });
  }
  const baseline = withBaseline
    ? Object.freeze({
      meanF1: meanOf(baselineF1),
      exact: summarizeBinary(baselineExact),
      abstention: summarizeBinary(baselineAbstention),
    })
    : null;
  const paired = withBaseline
    ? Object.freeze(pairedExactMcNemar(correctFlags, baselineCorrect))
    : null;
  return Object.freeze({
    sampleN: records.length,
    conversationCount,
    meanF1: meanOf(f1Values),
    exact: summarizeBinary(exactFlags),
    meanEvidenceRecall: meanOf(records.map((record) => record.evidenceRecall)),
    abstention: summarizeBinary(abstentionFlags),
    baseline,
    paired,
    byCategory: Object.freeze(byCategory),
    items: Object.freeze(records),
  });
}

export interface JudgeAuditProbe {
  readonly name: string;
  readonly input: LongMemEvalJudgeInput;
  readonly expected: boolean;
}

export const MEMORY_QA_JUDGE_AUDIT_PROBES: readonly JudgeAuditProbe[] = Object.freeze([
  Object.freeze({
    name: 'exact-match',
    input: Object.freeze({
      questionType: 'knowledge-update',
      question: 'What is my favorite color?',
      answer: 'blue',
      response: 'Your favorite color is blue.',
      abstention: false,
    }),
    expected: true,
  }),
  Object.freeze({
    name: 'wrong-updated-value',
    input: Object.freeze({
      questionType: 'knowledge-update',
      question: 'What is my favorite color?',
      answer: 'blue',
      response: 'You previously said blue, but now you prefer green.',
      abstention: false,
    }),
    expected: false,
  }),
  Object.freeze({
    name: 'subset-answer',
    input: Object.freeze({
      questionType: 'knowledge-update',
      question: 'Which two cities did I visit?',
      answer: 'Paris and Rome',
      response: 'Paris.',
      abstention: false,
    }),
    expected: false,
  }),
  Object.freeze({
    name: 'abstention-correct',
    input: Object.freeze({
      questionType: 'single-session-user',
      question: 'Where did I park?',
      answer: 'The information provided is not enough.',
      response: 'No information available.',
      abstention: true,
    }),
    expected: true,
  }),
  Object.freeze({
    name: 'abstention-wrong',
    input: Object.freeze({
      questionType: 'single-session-user',
      question: 'Where did I park?',
      answer: 'The information provided is not enough.',
      response: 'You parked in Rome.',
      abstention: true,
    }),
    expected: false,
  }),
]);

async function callJudge(
  chat: MemoryQaChat,
  prompt: string,
  maxTokens: number,
): Promise<boolean | null> {
  const reply = await chat.chat([{ role: 'user', content: prompt }], { maxTokens });
  return parseJudgeVerdict(reply.content);
}

async function runJudgeAudit(chat: MemoryQaChat, judgeMaxTokens: number) {
  let correct = 0;
  let invalid = 0;
  for (const probe of MEMORY_QA_JUDGE_AUDIT_PROBES) {
    const verdict = await callJudge(chat, buildLongMemEvalJudgePrompt(probe.input), judgeMaxTokens);
    if (verdict === null) invalid += 1;
    if (verdict === probe.expected) correct += 1;
  }
  const probes = MEMORY_QA_JUDGE_AUDIT_PROBES.length;
  return Object.freeze({
    probes,
    correct,
    errorRate: (probes - correct) / probes,
    invalid,
  });
}

async function runLongMemEvalArm(
  options: ParsedOptions,
  arm: LongMemEvalArmOptions,
): Promise<LongMemEvalSummary> {
  const selection = selectLongMemEvalSubset(arm.cases, arm.kuLimit, arm.absLimit);
  const judgeAudit = await runJudgeAudit(options.chat, options.judgeMaxTokens);
  const items = [...selection.knowledgeUpdate, ...selection.abstention];
  const records: LongMemEvalItemRecord[] = [];
  let judgeInvalid = 0;
  for (const item of items) {
    const kind = item.abstention ? 'abstention' as const : 'knowledge-update' as const;
    const memory = createFederationMemory(createSite({ epoch: 1, role: 'home' }));
    await ingestEntries(memory, item.id, longMemEvalEntries(item, options.maxTextChars));
    const recalled = await memory.recall({
      owner: item.id, query: item.question, limit: options.retrievalLimit,
    });
    const retrievedIds = recalled.items.map((entry) => entry.id);
    let recalledSessions = 0;
    for (const sessionId of item.answerSessionIds) {
      const prefix = `${sessionId}:`;
      if (retrievedIds.some((id) => id.startsWith(prefix))) recalledSessions += 1;
    }
    const sessionRecall = item.answerSessionIds.length === 0
      ? 0 : recalledSessions / item.answerSessionIds.length;
    const prediction = await readAnswer(options.chat, recalled.items, item.question, options.readerMaxTokens);
    const verdict = await callJudge(options.chat, buildLongMemEvalJudgePrompt({
      questionType: item.questionType,
      question: item.question,
      answer: item.answer,
      response: prediction,
      abstention: item.abstention,
    }), options.judgeMaxTokens);
    const invalidJudge = verdict === null;
    if (invalidJudge) judgeInvalid += 1;
    const tokenExact = loCoMoExactMatch(prediction, item.answer);
    const judgeAcceptedTokenMismatch = verdict === true && !tokenExact;
    const judgeRejectedTokenMatch = verdict === false && tokenExact;
    let baselinePrediction: string | null = null;
    let baselineCorrect: boolean | null = null;
    if (arm.baseline) {
      baselinePrediction = await readAnswer(options.chat, [], item.question, options.readerMaxTokens);
      const baselineVerdict = await callJudge(options.chat, buildLongMemEvalJudgePrompt({
        questionType: item.questionType,
        question: item.question,
        answer: item.answer,
        response: baselinePrediction,
        abstention: item.abstention,
      }), options.judgeMaxTokens);
      baselineCorrect = baselineVerdict === true;
    }
    records.push(Object.freeze({
      id: item.id,
      kind,
      questionType: item.questionType,
      correct: verdict === true,
      verdict,
      invalidJudge,
      tokenExact,
      judgeAcceptedTokenMismatch,
      judgeRejectedTokenMatch,
      sessionRecall,
      retrievedIds,
      prediction,
      baselineCorrect,
      baselinePrediction,
    }));
  }
  return summarizeLongMemEval(records, judgeAudit, judgeInvalid, arm.baseline);
}

function summarizeLongMemEval(
  records: readonly LongMemEvalItemRecord[],
  judgeAudit: { readonly probes: number; readonly correct: number; readonly errorRate: number; readonly invalid: number },
  judgeInvalid: number,
  withBaseline: boolean,
): LongMemEvalSummary {
  const judgeAcceptedTokenMismatch = records.filter((record) => record.judgeAcceptedTokenMismatch).length;
  const judgeRejectedTokenMatch = records.filter((record) => record.judgeRejectedTokenMatch).length;
  const judgeDisagreements = judgeAcceptedTokenMismatch + judgeRejectedTokenMatch;
  const correctAll = records.map((record) => record.correct);
  const kuRows = records.filter((record) => record.kind === 'knowledge-update');
  const absRows = records.filter((record) => record.kind === 'abstention');
  const baselineAll = records.map((record) => record.baselineCorrect === true);
  const baselineSummary = (rows: readonly LongMemEvalItemRecord[]): BinarySummary =>
    summarizeBinary(rows.map((row) => row.baselineCorrect === true));
  return Object.freeze({
    sampleN: records.length,
    overall: summarizeBinary(correctAll),
    knowledgeUpdate: summarizeBinary(kuRows.map((row) => row.correct)),
    abstention: summarizeBinary(absRows.map((row) => row.correct)),
    meanSessionRecall: meanOf(records.map((record) => record.sessionRecall)),
    judgeAudit,
    judgeInvalid,
    judgeDisagreements,
    judgeAcceptedTokenMismatch,
    judgeRejectedTokenMatch,
    baseline: withBaseline
      ? Object.freeze({
        overall: summarizeBinary(baselineAll),
        knowledgeUpdate: baselineSummary(kuRows),
        abstention: baselineSummary(absRows),
      })
      : null,
    paired: withBaseline ? Object.freeze(pairedExactMcNemar(correctAll, baselineAll)) : null,
    items: Object.freeze(records),
  });
}

export async function runMemoryQa(rawOptions: unknown): Promise<MemoryQaReport> {
  const options = parseOptions(rawOptions);
  const locomo = options.locomo === null ? null : await runLoCoMoArm(options, options.locomo);
  const longmemeval = options.longmemeval === null
    ? null : await runLongMemEvalArm(options, options.longmemeval);
  const usage = typeof options.chat.stats === 'function' ? options.chat.stats() : null;
  return Object.freeze({
    schema: MEMORY_QA_REPORT_SCHEMA,
    generatedAt: options.now(),
    model: options.model,
    config: Object.freeze({
      retrievalLimit: options.retrievalLimit,
      maxTextChars: options.maxTextChars,
      readerMaxTokens: options.readerMaxTokens,
      judgeMaxTokens: options.judgeMaxTokens,
      locomo: options.locomo === null
        ? null
        : Object.freeze({
          limit: options.locomo.limit,
          conversations: options.locomo.conversations.length,
          baseline: options.locomo.baseline,
        }),
      longmemeval: options.longmemeval === null
        ? null
        : Object.freeze({
          knowledgeUpdateLimit: options.longmemeval.kuLimit,
          abstentionLimit: options.longmemeval.absLimit,
          baseline: options.longmemeval.baseline,
        }),
    }),
    prompts: memoryQaPromptDigests(),
    locomo,
    longmemeval,
    usage,
  });
}
