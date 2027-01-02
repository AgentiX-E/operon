// Benchmark runner for the memory-qa calibration harness.
//
// Each LoCoMo conversation (or LongMemEval question) is ingested into the
// product federation memory facade over an in-process site log, then queried
// with the raw question. The reader and judge are provider-agnostic chat
// callables injected by the caller, so unit tests use deterministic stubs and
// the GitHub workflow wires the budgeted DeepSeek client. This module lives on
// the benchmark side and is never imported by a product package.

import {
  createFederationCortexMemoryBackend, createFederationMemory, createSite,
} from '@agentix-e/operon-federation';
import {
  LOCOMO_CATEGORY_LIST, conversationEntries, inputError, longMemEvalCategoryOf,
  longMemEvalEntries, normalizeLoCoMoCategories, selectLoCoMoQa, selectLongMemEvalSubset,
} from './datasets.js';
import {
  MEMORY_QA_ABSTENTION_PATTERN, buildLongMemEvalJudgePrompt, buildReaderMessages, extractLoCoMoAnswer,
  isMemoryQaReaderPrompt, loCoMoExactMatch, memoryQaPromptDigests, pairedExactMcNemar,
  parseJudgeVerdict, scoreLoCoMoAnswer, summarizeBinary,
} from './scoring.js';
import type { LoCoMoScore, LongMemEvalJudgeInput } from './scoring.js';
import { MEMORY_QA_ERRORS, MemoryQaError } from './types.js';
import type {
  BinarySummary, LoCoMoCategorySummary, LoCoMoConversation, LoCoMoItemRecord, LoCoMoQa,
  LoCoMoReaderPromptAblationSummary, LoCoMoSummary, LongMemEvalCase, LongMemEvalCategoriesSummary,
  LongMemEvalCategory, LongMemEvalCategorySummary, LongMemEvalItemRecord, LongMemEvalKind,
  LongMemEvalReaderPromptAblationSummary, LongMemEvalSummary, JudgeGoldAcceptanceSummary,
  LoCoMoRetrievalAblationSummary, LongMemEvalRetrievalAblationSummary, MemoryQaCategory,
  LoCoMoBackendAblationSummary, LongMemEvalBackendAblationSummary,
  MemoryQaChat, MemoryQaEmbedder, MemoryQaMemoryBackend, MemoryQaReaderPrompt, MemoryQaReport,
  MemoryQaRetrievalMode, MemoryQaSessionsFactory,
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
  readonly categories: readonly MemoryQaCategory[];
  readonly baseline: boolean;
}

interface LongMemEvalArmOptions {
  readonly cases: readonly LongMemEvalCase[];
  readonly kuLimit: number;
  readonly absLimit: number;
  readonly singleSessionUserLimit: number;
  readonly singleSessionAssistantLimit: number;
  readonly multiSessionLimit: number;
  readonly temporalReasoningLimit: number;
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
  readonly readerPrompt: MemoryQaReaderPrompt;
  readonly readerPromptAblation: boolean;
  readonly judgeGoldProbe: boolean;
  readonly retrievalMode: MemoryQaRetrievalMode;
  readonly retrievalAblation: boolean;
  readonly memoryBackend: MemoryQaMemoryBackend;
  readonly memoryBackendAblation: boolean;
  readonly cortexSessions: MemoryQaSessionsFactory | null;
  readonly embedder: MemoryQaEmbedder | null;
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
    categories: raw.categories === undefined
      ? LOCOMO_CATEGORY_LIST
      : normalizeLoCoMoCategories(raw.categories),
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
    singleSessionUserLimit: integerOption(
      raw.singleSessionUserLimit, 'longmemeval.singleSessionUserLimit', 0, 0, 500,
    ),
    singleSessionAssistantLimit: integerOption(
      raw.singleSessionAssistantLimit, 'longmemeval.singleSessionAssistantLimit', 0, 0, 500,
    ),
    multiSessionLimit: integerOption(
      raw.multiSessionLimit, 'longmemeval.multiSessionLimit', 0, 0, 500,
    ),
    temporalReasoningLimit: integerOption(
      raw.temporalReasoningLimit, 'longmemeval.temporalReasoningLimit', 0, 0, 500,
    ),
    baseline: booleanOption(raw.baseline, 'longmemeval.baseline'),
  });
}

const OPTION_KEYS = new Set([
  'chat', 'locomo', 'longmemeval', 'retrievalLimit', 'maxTextChars',
  'readerMaxTokens', 'judgeMaxTokens', 'readerPrompt', 'readerPromptAblation',
  'judgeGoldProbe', 'retrievalMode', 'retrievalAblation', 'memoryBackend',
  'memoryBackendAblation',
  'cortexSessions', 'embedder', 'model', 'now',
]);

function retrievalModeOption(value: unknown): MemoryQaRetrievalMode {
  if (value === undefined) return 'lexical';
  if (value !== 'lexical' && value !== 'hybrid') {
    throw inputError('retrievalMode must be lexical or hybrid');
  }
  return value;
}

function embedderOption(value: unknown): MemoryQaEmbedder | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || typeof value.embed !== 'function') {
    throw inputError('memory-qa embedder must provide embed(texts)');
  }
  return value as unknown as MemoryQaEmbedder;
}

function memoryBackendOption(value: unknown): MemoryQaMemoryBackend {
  if (value === undefined) return 'federation';
  if (value !== 'federation' && value !== 'cortex-federation') {
    throw inputError('memoryBackend must be federation or cortex-federation');
  }
  return value;
}

function cortexSessionsOption(value: unknown): MemoryQaSessionsFactory | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'function') {
    throw inputError('memory-qa cortexSessions must be a factory function');
  }
  return value as MemoryQaSessionsFactory;
}

function readerPromptOption(value: unknown): MemoryQaReaderPrompt {
  if (value === undefined) return 'default';
  if (!isMemoryQaReaderPrompt(value)) {
    throw inputError('readerPrompt must be default, strict or temporal');
  }
  return value;
}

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
  const retrievalMode = retrievalModeOption(raw.retrievalMode);
  const retrievalAblation = booleanOption(raw.retrievalAblation, 'retrievalAblation');
  const memoryBackend = memoryBackendOption(raw.memoryBackend);
  const memoryBackendAblation = booleanOption(raw.memoryBackendAblation, 'memoryBackendAblation');
  const cortexSessions = cortexSessionsOption(raw.cortexSessions);
  const embedder = embedderOption(raw.embedder);
  if (memoryBackendAblation) {
    if (retrievalAblation || retrievalMode !== 'lexical') {
      throw inputError('memoryBackendAblation pairs both memory backends on lexical retrieval and does not take hybrid retrieval or retrievalAblation');
    }
    if (cortexSessions === null) {
      throw inputError('memoryBackendAblation needs a cortexSessions factory');
    }
    if (embedder !== null) {
      throw inputError('memoryBackendAblation does not take a memory-qa embedder');
    }
  }
  if (memoryBackend === 'cortex-federation') {
    if (cortexSessions === null) {
      throw inputError('memoryBackend cortex-federation needs a cortexSessions factory');
    }
    if (retrievalMode === 'hybrid' || retrievalAblation) {
      throw inputError('memoryBackend cortex-federation relies on the cortex session ranking and does not take hybrid retrieval or retrievalAblation');
    }
    if (embedder !== null) {
      throw inputError('memoryBackend cortex-federation does not take a memory-qa embedder');
    }
  } else {
    if (cortexSessions !== null && !memoryBackendAblation) {
      throw inputError('cortexSessions is only valid with memoryBackend cortex-federation or memoryBackendAblation');
    }
    if ((retrievalMode === 'hybrid' || retrievalAblation) && embedder === null) {
      throw inputError('memory-qa hybrid retrieval needs an embedder');
    }
  }
  return Object.freeze({
    chat: chat as unknown as MemoryQaChat,
    locomo,
    longmemeval,
    retrievalLimit: integerOption(raw.retrievalLimit, 'retrievalLimit', 8, 1, 64),
    maxTextChars: integerOption(raw.maxTextChars, 'maxTextChars', 2000, 64, 2000),
    readerMaxTokens: integerOption(raw.readerMaxTokens, 'readerMaxTokens', 96, 1, 2048),
    judgeMaxTokens: integerOption(raw.judgeMaxTokens, 'judgeMaxTokens', 8, 1, 128),
    readerPrompt: readerPromptOption(raw.readerPrompt),
    readerPromptAblation: booleanOption(raw.readerPromptAblation, 'readerPromptAblation'),
    judgeGoldProbe: booleanOption(raw.judgeGoldProbe, 'judgeGoldProbe'),
    retrievalMode,
    retrievalAblation,
    memoryBackend,
    memoryBackendAblation,
    cortexSessions,
    embedder,
    model: modelOption(raw.model),
    now: nowOption(raw.now),
  });
}

// Pair the default prompt with the strict evidence-discipline variant and
// every other variant (strict or temporal) back against the default prompt.
function alternateReaderPrompt(variant: MemoryQaReaderPrompt): MemoryQaReaderPrompt {
  return variant === 'default' ? 'strict' : 'default';
}

function alternateRetrievalMode(mode: MemoryQaRetrievalMode): MemoryQaRetrievalMode {
  return mode === 'lexical' ? 'hybrid' : 'lexical';
}

function memoryFacadeOptions(
  mode: MemoryQaRetrievalMode,
  embedder: MemoryQaEmbedder | null,
): { readonly embedder: MemoryQaEmbedder } | undefined {
  // parseOptions rejects a hybrid arm (or a hybrid ablation) without an embedder.
  return mode === 'hybrid' ? { embedder: embedder as MemoryQaEmbedder } : undefined;
}

function createArmMemory(
  site: ReturnType<typeof createSite>,
  options: ParsedOptions,
): ReturnType<typeof createFederationMemory> {
  if (options.memoryBackend === 'cortex-federation') {
    // parseOptions rejects the cortex arm without a session factory.
    return createFederationMemory(site, {
      backend: createFederationCortexMemoryBackend({ cortex: options.cortexSessions }),
    });
  }
  return createFederationMemory(site, memoryFacadeOptions(options.retrievalMode, options.embedder));
}

function alternateMemoryBackend(backend: MemoryQaMemoryBackend): MemoryQaMemoryBackend {
  return backend === 'federation' ? 'cortex-federation' : 'federation';
}

function createBackendMemory(
  site: ReturnType<typeof createSite>,
  options: ParsedOptions,
  backend: MemoryQaMemoryBackend,
): ReturnType<typeof createFederationMemory> {
  if (backend === 'cortex-federation') {
    return createFederationMemory(site, {
      backend: createFederationCortexMemoryBackend({ cortex: options.cortexSessions }),
    });
  }
  return createFederationMemory(site);
}

// The paired memory runs the other ablation dimension on the same items: the
// alternate retrieval mode when `retrievalAblation` is on, or the alternate
// memory backend (product federation vs injected cortex-federation) when
// `memoryBackendAblation` is on.
function createPairedMemory(
  site: ReturnType<typeof createSite>,
  options: ParsedOptions,
): ReturnType<typeof createFederationMemory> | null {
  if (options.memoryBackendAblation) {
    return createBackendMemory(site, options, alternateMemoryBackend(options.memoryBackend));
  }
  if (options.retrievalAblation) {
    return createFederationMemory(
      site,
      memoryFacadeOptions(alternateRetrievalMode(options.retrievalMode), options.embedder),
    );
  }
  return null;
}

function pairedMapsByText(options: ParsedOptions): boolean {
  if (options.memoryBackendAblation) {
    return alternateMemoryBackend(options.memoryBackend) === 'cortex-federation';
  }
  return options.memoryBackend === 'cortex-federation';
}

// The federation cortex adapter maps a session store whose search hits carry
// text, score and timestamp but no entry id. Resolve each recalled hit back to
// every ingested entry id whose text it carries so evidence and session recall
// stay comparable with the built-in backend; an unmatched hit keeps its
// synthetic id.
function resolveRetrievedIds(
  items: readonly { readonly id: string; readonly text: string }[],
  entries: readonly { readonly id: string; readonly text: string }[],
  mapByText: boolean,
): readonly string[] {
  if (!mapByText) return items.map((item) => item.id);
  const idsByText = new Map<string, string[]>();
  for (const entry of entries) {
    const bucket = idsByText.get(entry.text);
    if (bucket === undefined) idsByText.set(entry.text, [entry.id]);
    else bucket.push(entry.id);
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const mapped = idsByText.get(item.text);
    if (mapped === undefined) {
      ids.push(item.id);
      continue;
    }
    for (const id of mapped) {
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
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
  variant: MemoryQaReaderPrompt,
  questionDate?: string | null,
): Promise<string> {
  const reply = await chat.chat(buildReaderMessages(entries, question, variant, questionDate), { maxTokens });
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
  const samples = selectLoCoMoQa(arm.conversations, arm.limit, arm.categories);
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
    const site = createSite({ epoch: 1, role: 'home' });
    const memory = createArmMemory(site, options);
    const pairedMemory = createPairedMemory(site, options);
    const entries = conversationEntries(group.conversation, options.maxTextChars);
    await ingestEntries(memory, conversationId, entries);
    if (options.memoryBackendAblation && pairedMemory !== null) {
      await ingestEntries(pairedMemory, conversationId, entries);
    }
    for (const qa of group.items) {
      const recalled = await memory.recall({
        owner: conversationId, query: qa.question, limit: options.retrievalLimit,
      });
      const items = recalled.items;
      const retrievedIds = resolveRetrievedIds(
        items, entries, options.memoryBackend === 'cortex-federation',
      );
      let hits = 0;
      for (const evidenceId of qa.evidence) {
        if (retrievedIds.includes(evidenceId)) hits += 1;
      }
      const evidenceRecall = qa.evidence.length === 0 ? 0 : hits / qa.evidence.length;
      let pairedRetrievedIds: readonly string[] | null = null;
      let pairedEvidenceRecall: number | null = null;
      let pairedPrediction: string | null = null;
      let pairedScore: LoCoMoScore | null = null;
      if (pairedMemory !== null) {
        const pairedRecalled = await pairedMemory.recall({
          owner: conversationId, query: qa.question, limit: options.retrievalLimit,
        });
        pairedRetrievedIds = resolveRetrievedIds(
          pairedRecalled.items, entries, pairedMapsByText(options),
        );
        let pairedHits = 0;
        for (const evidenceId of qa.evidence) {
          if (pairedRetrievedIds.includes(evidenceId)) pairedHits += 1;
        }
        pairedEvidenceRecall = qa.evidence.length === 0 ? 0 : pairedHits / qa.evidence.length;
        pairedPrediction = await readAnswer(
          options.chat, pairedRecalled.items, qa.question, options.readerMaxTokens, options.readerPrompt,
        );
        pairedScore = scoreLoCoMoAnswer(qa.category, extractLoCoMoAnswer(pairedPrediction), qa.answer);
      }
      const prediction = await readAnswer(
        options.chat, items, qa.question, options.readerMaxTokens, options.readerPrompt,
      );
      const score: LoCoMoScore = scoreLoCoMoAnswer(qa.category, extractLoCoMoAnswer(prediction), qa.answer);
      let baselinePrediction: string | null = null;
      let baselineScore: LoCoMoScore | null = null;
      if (arm.baseline) {
        baselinePrediction = await readAnswer(
          options.chat, [], qa.question, options.readerMaxTokens, options.readerPrompt,
        );
        baselineScore = scoreLoCoMoAnswer(qa.category, extractLoCoMoAnswer(baselinePrediction), qa.answer);
      }
      let alternativePrediction: string | null = null;
      let alternativeScore: LoCoMoScore | null = null;
      if (options.readerPromptAblation) {
        alternativePrediction = await readAnswer(
          options.chat, items, qa.question, options.readerMaxTokens,
          alternateReaderPrompt(options.readerPrompt),
        );
        alternativeScore = scoreLoCoMoAnswer(qa.category, extractLoCoMoAnswer(alternativePrediction), qa.answer);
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
        readerAbstained: MEMORY_QA_ABSTENTION_PATTERN.test(prediction),
        alternativePrediction,
        alternativeF1: alternativeScore === null ? null : alternativeScore.f1,
        alternativeExact: alternativeScore === null ? null : alternativeScore.exact,
        alternativeCorrect: alternativeScore === null ? null : alternativeScore.correct,
        pairedRetrievedIds,
        pairedEvidenceRecall,
        pairedPrediction,
        pairedF1: pairedScore === null ? null : pairedScore.f1,
        pairedExact: pairedScore === null ? null : pairedScore.exact,
        pairedCorrect: pairedScore === null ? null : pairedScore.correct,
      }));
    }
  }
  return summarizeLoCoMo(records, groups.size, summaryOptionsOf(options, arm.baseline));
}

interface ArmSummaryOptions {
  readonly baseline: boolean;
  readonly readerAblation: boolean;
  readonly goldProbe: boolean;
  readonly retrievalAblation: boolean;
  readonly backendAblation: boolean;
  readonly memoryBackend: MemoryQaMemoryBackend;
  readonly readerPrompt: MemoryQaReaderPrompt;
  readonly retrievalMode: MemoryQaRetrievalMode;
}

function summaryOptionsOf(options: ParsedOptions, baseline: boolean): ArmSummaryOptions {
  return {
    baseline,
    readerAblation: options.readerPromptAblation,
    goldProbe: options.judgeGoldProbe,
    retrievalAblation: options.retrievalAblation,
    backendAblation: options.memoryBackendAblation,
    memoryBackend: options.memoryBackend,
    readerPrompt: options.readerPrompt,
    retrievalMode: options.retrievalMode,
  };
}

function summarizeLoCoMo(
  records: readonly LoCoMoItemRecord[],
  conversationCount: number,
  summaryOptions: Readonly<Pick<
    ArmSummaryOptions,
    'baseline' | 'readerAblation' | 'readerPrompt' | 'retrievalAblation' | 'retrievalMode'
    | 'backendAblation' | 'memoryBackend'
  >>,
): LoCoMoSummary {
  const withBaseline = summaryOptions.baseline;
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
  const answerableAbstained = records.filter(
    (record) => record.category !== 5 && record.readerAbstained,
  ).length;
  const unanswerableAnswered = records.filter(
    (record) => record.category === 5 && !record.readerAbstained,
  ).length;
  let readerPromptAblation: LoCoMoReaderPromptAblationSummary | null = null;
  if (summaryOptions.readerAblation) {
    const altF1: number[] = [];
    const altExact: boolean[] = [];
    const altCorrect: boolean[] = [];
    for (const record of records) {
      if (record.alternativeF1 !== null) altF1.push(record.alternativeF1);
      if (record.alternativeExact !== null) altExact.push(record.alternativeExact);
      altCorrect.push(record.alternativeCorrect === true);
    }
    readerPromptAblation = Object.freeze({
      secondary: alternateReaderPrompt(summaryOptions.readerPrompt),
      paired: pairedExactMcNemar(correctFlags, altCorrect),
      secondaryMeanF1: meanOf(altF1),
      secondaryExact: summarizeBinary(altExact),
    });
  }
  let retrievalAblation: LoCoMoRetrievalAblationSummary | null = null;
  if (summaryOptions.retrievalAblation) {
    const pairedF1: number[] = [];
    const pairedExact: boolean[] = [];
    const pairedCorrect: boolean[] = [];
    for (const record of records) {
      if (record.pairedF1 !== null) pairedF1.push(record.pairedF1);
      if (record.pairedExact !== null) pairedExact.push(record.pairedExact);
      pairedCorrect.push(record.pairedCorrect === true);
    }
    retrievalAblation = Object.freeze({
      secondary: alternateRetrievalMode(summaryOptions.retrievalMode),
      paired: pairedExactMcNemar(correctFlags, pairedCorrect),
      secondaryMeanF1: meanOf(pairedF1),
      secondaryExact: summarizeBinary(pairedExact),
      secondaryMeanEvidenceRecall: meanOf(records.map((record) => record.pairedEvidenceRecall as number)),
    });
  }
  let backendAblation: LoCoMoBackendAblationSummary | null = null;
  if (summaryOptions.backendAblation) {
    const pairedF1: number[] = [];
    const pairedExact: boolean[] = [];
    const pairedCorrect: boolean[] = [];
    for (const record of records) {
      if (record.pairedF1 !== null) pairedF1.push(record.pairedF1);
      if (record.pairedExact !== null) pairedExact.push(record.pairedExact);
      pairedCorrect.push(record.pairedCorrect === true);
    }
    backendAblation = Object.freeze({
      secondary: alternateMemoryBackend(summaryOptions.memoryBackend),
      paired: pairedExactMcNemar(correctFlags, pairedCorrect),
      secondaryMeanF1: meanOf(pairedF1),
      secondaryExact: summarizeBinary(pairedExact),
      secondaryMeanEvidenceRecall: meanOf(records.map((record) => record.pairedEvidenceRecall as number)),
    });
  }
  return Object.freeze({
    sampleN: records.length,
    conversationCount,
    meanF1: meanOf(f1Values),
    exact: summarizeBinary(exactFlags),
    meanEvidenceRecall: meanOf(records.map((record) => record.evidenceRecall)),
    abstention: summarizeBinary(abstentionFlags),
    answerableAbstained,
    unanswerableAnswered,
    readerPromptAblation,
    retrievalAblation,
    backendAblation,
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
  const selection = selectLongMemEvalSubset(arm.cases, arm.kuLimit, arm.absLimit, {
    singleSessionUser: arm.singleSessionUserLimit,
    singleSessionAssistant: arm.singleSessionAssistantLimit,
    multiSession: arm.multiSessionLimit,
    temporalReasoning: arm.temporalReasoningLimit,
  });
  const judgeAudit = await runJudgeAudit(options.chat, options.judgeMaxTokens);
  const items = [
    ...selection.singleSessionUser,
    ...selection.singleSessionAssistant,
    ...selection.multiSession,
    ...selection.knowledgeUpdate,
    ...selection.temporalReasoning,
    ...selection.abstention,
  ];
  const records: LongMemEvalItemRecord[] = [];
  let judgeInvalid = 0;
  for (const item of items) {
    const category = longMemEvalCategoryOf(item);
    const kind: LongMemEvalKind = category === null ? 'abstention' : category;
    const site = createSite({ epoch: 1, role: 'home' });
    const memory = createArmMemory(site, options);
    const pairedMemory = createPairedMemory(site, options);
    const entries = longMemEvalEntries(item, options.maxTextChars);
    await ingestEntries(memory, item.id, entries);
    if (options.memoryBackendAblation && pairedMemory !== null) {
      await ingestEntries(pairedMemory, item.id, entries);
    }
    const recalled = await memory.recall({
      owner: item.id, query: item.question, limit: options.retrievalLimit,
    });
    const retrievedIds = resolveRetrievedIds(
      recalled.items, entries, options.memoryBackend === 'cortex-federation',
    );
    const sessionRecall = sessionRecallOf(retrievedIds, item.answerSessionIds);
    let pairedRetrievedIds: readonly string[] | null = null;
    let pairedSessionRecall: number | null = null;
    let pairedPrediction: string | null = null;
    let pairedCorrect: boolean | null = null;
    if (pairedMemory !== null) {
      const pairedRecalled = await pairedMemory.recall({
        owner: item.id, query: item.question, limit: options.retrievalLimit,
      });
      pairedRetrievedIds = resolveRetrievedIds(
        pairedRecalled.items, entries, pairedMapsByText(options),
      );
      pairedSessionRecall = sessionRecallOf(pairedRetrievedIds, item.answerSessionIds);
      pairedPrediction = await readAnswer(
        options.chat, pairedRecalled.items, item.question, options.readerMaxTokens,
        options.readerPrompt, item.questionDate,
      );
      const pairedVerdict = await callJudge(options.chat, buildLongMemEvalJudgePrompt({
        questionType: item.questionType,
        question: item.question,
        answer: item.answer,
        response: pairedPrediction,
        abstention: item.abstention,
      }), options.judgeMaxTokens);
      pairedCorrect = pairedVerdict === true;
    }
    const prediction = await readAnswer(
      options.chat, recalled.items, item.question, options.readerMaxTokens, options.readerPrompt,
      item.questionDate,
    );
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
    let judgeGoldAccepted: boolean | null = null;
    if (options.judgeGoldProbe) {
      const goldVerdict = await callJudge(options.chat, buildLongMemEvalJudgePrompt({
        questionType: item.questionType,
        question: item.question,
        answer: item.answer,
        response: item.abstention ? 'No information available.' : item.answer,
        abstention: item.abstention,
      }), options.judgeMaxTokens);
      judgeGoldAccepted = goldVerdict === true;
    }
    let alternativePrediction: string | null = null;
    let alternativeVerdict: boolean | null = null;
    let alternativeCorrect: boolean | null = null;
    if (options.readerPromptAblation) {
      alternativePrediction = await readAnswer(
        options.chat, recalled.items, item.question, options.readerMaxTokens,
        alternateReaderPrompt(options.readerPrompt), item.questionDate,
      );
      alternativeVerdict = await callJudge(options.chat, buildLongMemEvalJudgePrompt({
        questionType: item.questionType,
        question: item.question,
        answer: item.answer,
        response: alternativePrediction,
        abstention: item.abstention,
      }), options.judgeMaxTokens);
      alternativeCorrect = alternativeVerdict === true;
    }
    let baselinePrediction: string | null = null;
    let baselineCorrect: boolean | null = null;
    if (arm.baseline) {
      baselinePrediction = await readAnswer(
        options.chat, [], item.question, options.readerMaxTokens, options.readerPrompt,
        item.questionDate,
      );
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
      readerAbstained: MEMORY_QA_ABSTENTION_PATTERN.test(prediction),
      judgeGoldAccepted,
      alternativePrediction,
      alternativeVerdict,
      alternativeCorrect,
      pairedRetrievedIds,
      pairedSessionRecall,
      pairedPrediction,
      pairedCorrect,
    }));
  }
  return summarizeLongMemEval(records, judgeAudit, judgeInvalid, summaryOptionsOf(options, arm.baseline));
}

function sessionRecallOf(
  retrievedIds: readonly string[],
  answerSessionIds: readonly string[],
): number {
  if (answerSessionIds.length === 0) return 0;
  let recalled = 0;
  for (const sessionId of answerSessionIds) {
    const prefix = `${sessionId}:`;
    if (retrievedIds.some((id) => id.startsWith(prefix))) recalled += 1;
  }
  return recalled / answerSessionIds.length;
}

function summarizeLongMemEval(
  records: readonly LongMemEvalItemRecord[],
  judgeAudit: { readonly probes: number; readonly correct: number; readonly errorRate: number; readonly invalid: number },
  judgeInvalid: number,
  summaryOptions: Readonly<ArmSummaryOptions>,
): LongMemEvalSummary {
  const withBaseline = summaryOptions.baseline;
  const judgeAcceptedTokenMismatch = records.filter((record) => record.judgeAcceptedTokenMismatch).length;
  const judgeRejectedTokenMatch = records.filter((record) => record.judgeRejectedTokenMatch).length;
  const judgeDisagreements = judgeAcceptedTokenMismatch + judgeRejectedTokenMatch;
  const correctAll = records.map((record) => record.correct);
  const rowsFor = (category: LongMemEvalCategory): readonly LongMemEvalItemRecord[] =>
    records.filter((record) => record.kind === category);
  const categorySummary = (category: LongMemEvalCategory): LongMemEvalCategorySummary => {
    const rows = rowsFor(category);
    return Object.freeze({
      sampleN: rows.length,
      ...summarizeBinary(rows.map((row) => row.correct)),
    });
  };
  const categories: LongMemEvalCategoriesSummary = Object.freeze({
    singleSessionUser: categorySummary('single-session-user'),
    singleSessionAssistant: categorySummary('single-session-assistant'),
    multiSession: categorySummary('multi-session'),
    knowledgeUpdate: categorySummary('knowledge-update'),
    temporalReasoning: categorySummary('temporal-reasoning'),
  });
  const kuRows = rowsFor('knowledge-update');
  const absRows = records.filter((record) => record.kind === 'abstention');
  const baselineAll = records.map((record) => record.baselineCorrect === true);
  const baselineSummary = (rows: readonly LongMemEvalItemRecord[]): BinarySummary =>
    summarizeBinary(rows.map((row) => row.baselineCorrect === true));
  const answerableFalseAbstention = records.filter(
    (row) => row.kind !== 'abstention' && row.readerAbstained,
  ).length;
  const abstentionOverAnswered = absRows.filter((row) => !row.readerAbstained).length;
  let judgeGoldAcceptance: JudgeGoldAcceptanceSummary | null = null;
  if (summaryOptions.goldProbe) {
    const goldRows = records.filter((record) => record.judgeGoldAccepted !== null);
    judgeGoldAcceptance = Object.freeze({
      overall: summarizeBinary(goldRows.map((row) => row.judgeGoldAccepted === true)),
      knowledgeUpdate: summarizeBinary(
        goldRows.filter((row) => row.kind === 'knowledge-update').map((row) => row.judgeGoldAccepted === true),
      ),
      abstention: summarizeBinary(
        goldRows.filter((row) => row.kind === 'abstention').map((row) => row.judgeGoldAccepted === true),
      ),
    });
  }
  let readerPromptAblation: LongMemEvalReaderPromptAblationSummary | null = null;
  if (summaryOptions.readerAblation) {
    const alternativeAll = records.map((record) => record.alternativeCorrect === true);
    readerPromptAblation = Object.freeze({
      secondary: alternateReaderPrompt(summaryOptions.readerPrompt),
      paired: pairedExactMcNemar(correctAll, alternativeAll),
      secondaryOverall: summarizeBinary(alternativeAll),
      secondaryKnowledgeUpdate: summarizeBinary(
        kuRows.map((row) => row.alternativeCorrect === true),
      ),
      secondaryAbstention: summarizeBinary(
        absRows.map((row) => row.alternativeCorrect === true),
      ),
    });
  }
  let retrievalAblation: LongMemEvalRetrievalAblationSummary | null = null;
  if (summaryOptions.retrievalAblation) {
    const pairedAll = records.map((record) => record.pairedCorrect === true);
    retrievalAblation = Object.freeze({
      secondary: alternateRetrievalMode(summaryOptions.retrievalMode),
      paired: pairedExactMcNemar(correctAll, pairedAll),
      secondaryOverall: summarizeBinary(pairedAll),
      secondaryKnowledgeUpdate: summarizeBinary(
        kuRows.map((row) => row.pairedCorrect === true),
      ),
      secondaryAbstention: summarizeBinary(
        absRows.map((row) => row.pairedCorrect === true),
      ),
      secondaryMeanSessionRecall: meanOf(records.map((record) => record.pairedSessionRecall as number)),
    });
  }
  let backendAblation: LongMemEvalBackendAblationSummary | null = null;
  if (summaryOptions.backendAblation) {
    const pairedAll = records.map((record) => record.pairedCorrect === true);
    backendAblation = Object.freeze({
      secondary: alternateMemoryBackend(summaryOptions.memoryBackend),
      paired: pairedExactMcNemar(correctAll, pairedAll),
      secondaryOverall: summarizeBinary(pairedAll),
      secondaryKnowledgeUpdate: summarizeBinary(
        kuRows.map((row) => row.pairedCorrect === true),
      ),
      secondaryAbstention: summarizeBinary(
        absRows.map((row) => row.pairedCorrect === true),
      ),
      secondaryMeanSessionRecall: meanOf(records.map((record) => record.pairedSessionRecall as number)),
    });
  }
  return Object.freeze({
    sampleN: records.length,
    overall: summarizeBinary(correctAll),
    categories,
    knowledgeUpdate: summarizeBinary(kuRows.map((row) => row.correct)),
    abstention: summarizeBinary(absRows.map((row) => row.correct)),
    meanSessionRecall: meanOf(records.map((record) => record.sessionRecall)),
    judgeAudit,
    judgeInvalid,
    judgeDisagreements,
    judgeAcceptedTokenMismatch,
    judgeRejectedTokenMatch,
    answerableFalseAbstention,
    abstentionOverAnswered,
    judgeGoldAcceptance,
    readerPromptAblation,
    retrievalAblation,
    backendAblation,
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
      readerPrompt: options.readerPrompt,
      readerPromptAblation: options.readerPromptAblation,
      judgeGoldProbe: options.judgeGoldProbe,
      retrievalMode: options.retrievalMode,
      retrievalAblation: options.retrievalAblation,
      memoryBackend: options.memoryBackend,
      memoryBackendAblation: options.memoryBackendAblation,
      locomo: options.locomo === null
        ? null
        : Object.freeze({
          limit: options.locomo.limit,
          conversations: options.locomo.conversations.length,
          categories: options.locomo.categories,
          baseline: options.locomo.baseline,
        }),
      longmemeval: options.longmemeval === null
        ? null
        : Object.freeze({
          knowledgeUpdateLimit: options.longmemeval.kuLimit,
          abstentionLimit: options.longmemeval.absLimit,
          singleSessionUserLimit: options.longmemeval.singleSessionUserLimit,
          singleSessionAssistantLimit: options.longmemeval.singleSessionAssistantLimit,
          multiSessionLimit: options.longmemeval.multiSessionLimit,
          temporalReasoningLimit: options.longmemeval.temporalReasoningLimit,
          baseline: options.longmemeval.baseline,
        }),
    }),
    prompts: memoryQaPromptDigests(options.readerPrompt),
    locomo,
    longmemeval,
    usage,
  });
}
