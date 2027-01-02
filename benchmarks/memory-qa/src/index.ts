// @agentix-e/operon-bench-memory-qa -- benchmark-side memory calibration.
//
// LoCoMo conversation recall plus the LongMemEval knowledge-update and
// abstention subset against the product federation memory facade, with a
// pinned reader prompt and the official LongMemEval judge prompts. Nothing
// here is exported from a product package.

export {
  MEMORY_QA_SOURCES, LOCOMO_CATEGORY_LIST, LONGMEMEVAL_CATEGORIES, normalizeLoCoMoCategories,
  datasetError, inputError, sha256Hex, verifySourceBytes, parseJsonText,
  parseLocomo, parseLongMemEval, selectLoCoMoQa, selectLongMemEvalSubset,
  longMemEvalCategoryOf, conversationEntries, longMemEvalEntries,
} from './datasets.js';
export {
  MEMORY_QA_EMBEDDING_STORE_SCHEMA, MEMORY_QA_EMBEDDING_STORE_MAX_ENTRIES,
  createMemoryQaEmbeddingCache,
} from './embed-cache.js';
export type {
  MemoryQaEmbeddingCache, MemoryQaEmbeddingCacheOptions, MemoryQaEmbeddingCacheStats,
  MemoryQaEmbeddingFlushResult,
} from './embed-cache.js';
export type {
  MemoryQaSource, LoCoMoSample, LongMemEvalSelection, LongMemEvalCategoryLimits,
} from './datasets.js';
export {
  MEMORY_QA_ABSTENTION_PATTERN, MEMORY_QA_READER_SYSTEM, MEMORY_QA_READER_STRICT_SYSTEM,
  MEMORY_QA_READER_TEMPORAL_SYSTEM, MEMORY_QA_READER_COT_SYSTEM,
  MEMORY_QA_READER_PROMPTS, MEMORY_QA_READER_PROMPT_NAMES, MEMORY_QA_JUDGE_TEMPLATES,
  isMemoryQaReaderPrompt, normalizeLoCoMoAnswer, loCoMoTokenF1, loCoMoExactMatch,
  scoreLoCoMoAnswer, wilsonInterval, summarizeBinary, pairedExactMcNemar,
  buildReaderMessages, buildLongMemEvalJudgePrompt, parseJudgeVerdict, memoryQaPromptDigests, extractLoCoMoAnswer,
} from './scoring.js';
export type { LoCoMoScore, PairedTest, LongMemEvalJudgeInput } from './scoring.js';
export {
  MEMORY_QA_REPORT_SCHEMA, MEMORY_QA_JUDGE_AUDIT_PROBES, runMemoryQa,
} from './runner.js';
export type { JudgeAuditProbe } from './runner.js';
export {
  MEMORY_QA_ERRORS, MemoryQaError,
} from './types.js';
export type {
  MemoryQaCategory, LoCoMoTurn, LoCoMoQa, LoCoMoConversation, LongMemEvalTurn,
  LongMemEvalSession, LongMemEvalCase, MemoryEntryInput, MemoryQaMessage,
  MemoryQaChatResult, MemoryQaChat, WilsonInterval, BinarySummary, LoCoMoItemRecord,
  LoCoMoCategorySummary, LoCoMoSummary, LongMemEvalCategory, LongMemEvalKind,
  LongMemEvalCategorySummary, LongMemEvalCategoriesSummary, LongMemEvalItemRecord,
  JudgeAuditSummary, LongMemEvalSummary, MemoryQaReport, MemoryQaReaderPrompt,
  LoCoMoReaderPromptAblationSummary,
  LongMemEvalReaderPromptAblationSummary, JudgeGoldAcceptanceSummary,
  MemoryQaEmbedder, MemoryQaRetrievalMode, LoCoMoRetrievalAblationSummary,
  LongMemEvalRetrievalAblationSummary, MemoryQaMemoryBackend, MemoryQaSessionHit,
  MemoryQaSessionTurn, MemoryQaSession, MemoryQaSessionStore, MemoryQaSessionsFactory,
} from './types.js';
