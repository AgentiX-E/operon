// Shared types for the memory-qa benchmark harness (benchmark side only).
//
// The harness drives the product federation memory facade with real LoCoMo
// conversations and the LongMemEval oracle subset, then scores the answers
// with the pinned reader and a fixed DeepSeek judge. Nothing here is exported
// from a product package.

export const MEMORY_QA_ERRORS = Object.freeze({
  INPUT: 'E_MEMORY_QA_INPUT',
  DATASET: 'E_MEMORY_QA_DATASET',
});

export class MemoryQaError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'MemoryQaError';
    this.code = code;
    this.details = details;
  }
}

export type MemoryQaCategory = 1 | 2 | 3 | 4 | 5;

export interface LoCoMoTurn {
  readonly id: string;
  readonly speaker: string;
  readonly text: string;
  readonly date: string;
}

export interface LoCoMoQa {
  readonly id: string;
  readonly category: MemoryQaCategory;
  readonly question: string;
  readonly answer: string | null;
  readonly adversarialAnswer: string | null;
  readonly evidence: readonly string[];
}

export interface LoCoMoConversation {
  readonly id: string;
  readonly turns: readonly LoCoMoTurn[];
  readonly qa: readonly LoCoMoQa[];
}

export type LongMemEvalCategory =
  | 'single-session-user'
  | 'single-session-assistant'
  | 'multi-session'
  | 'knowledge-update'
  | 'temporal-reasoning';

export type LongMemEvalKind = LongMemEvalCategory | 'abstention';

export interface LongMemEvalTurn {
  readonly role: string;
  readonly content: string;
}

export interface LongMemEvalSession {
  readonly id: string;
  readonly date: string;
  readonly turns: readonly LongMemEvalTurn[];
}

export interface LongMemEvalCase {
  readonly id: string;
  readonly questionType: string;
  readonly abstention: boolean;
  readonly question: string;
  readonly answer: string;
  readonly questionDate: string;
  readonly answerSessionIds: readonly string[];
  readonly sessions: readonly LongMemEvalSession[];
}

export interface MemoryEntryInput {
  readonly id: string;
  readonly text: string;
}

export interface MemoryQaMessage {
  readonly role: string;
  readonly content: string;
}

export interface MemoryQaChatResult {
  readonly content: unknown;
}

export interface MemoryQaChat {
  chat(
    messages: readonly MemoryQaMessage[],
    options?: { readonly maxTokens?: number },
  ): Promise<MemoryQaChatResult>;
  stats?(): unknown;
}

export interface WilsonInterval {
  readonly low: number;
  readonly high: number;
}

export interface BinarySummary {
  readonly n: number;
  readonly correct: number;
  readonly rate: number;
  readonly wilson95: WilsonInterval;
}

export interface LoCoMoItemRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly category: MemoryQaCategory;
  readonly evidenceRecall: number;
  readonly retrievedIds: readonly string[];
  readonly f1: number | null;
  readonly exact: boolean | null;
  readonly correct: boolean;
  readonly abstained: boolean;
  readonly prediction: string;
  readonly baselineF1: number | null;
  readonly baselineExact: boolean | null;
  readonly baselineCorrect: boolean | null;
  readonly baselineAbstained: boolean | null;
  readonly baselinePrediction: string | null;
  readonly readerAbstained: boolean;
  readonly alternativePrediction: string | null;
  readonly alternativeF1: number | null;
  readonly alternativeExact: boolean | null;
  readonly alternativeCorrect: boolean | null;
  readonly pairedRetrievedIds: readonly string[] | null;
  readonly pairedEvidenceRecall: number | null;
  readonly pairedPrediction: string | null;
  readonly pairedF1: number | null;
  readonly pairedExact: boolean | null;
  readonly pairedCorrect: boolean | null;
}

export interface LoCoMoCategorySummary {
  readonly n: number;
  readonly meanF1: number;
  readonly exact: BinarySummary;
  readonly meanEvidenceRecall: number;
}

export interface PairedTestSummary {
  readonly leftOnly: number;
  readonly rightOnly: number;
  readonly pValue: number;
}

export type MemoryQaReaderPrompt = 'default' | 'strict' | 'temporal' | 'cot';

export type MemoryQaRetrievalMode = 'lexical' | 'hybrid';

export interface MemoryQaEmbedder {
  embed(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
}

export type MemoryQaMemoryBackend = 'federation' | 'cortex-federation';

export interface MemoryQaSessionHit {
  readonly text: string;
  readonly score?: number;
  readonly at?: number;
}

export interface MemoryQaSessionTurn {
  readonly role: string;
  readonly content: string;
}

export interface MemoryQaSession {
  readonly id: string;
  readonly at: number;
  readonly turns: readonly MemoryQaSessionTurn[];
}

// Structural contract of a linked cortex session memory (`ingest` whole
// sessions, `search` ranked text hits). The benchmark keeps the type local so
// no product package or benchmark source imports `@agentix-e/cortex-memory`.
export interface MemoryQaSessionStore {
  ingest(sessions: readonly MemoryQaSession[]): unknown;
  search(query: string, options: { readonly limit: number }): unknown;
}

export type MemoryQaSessionsFactory = (owner: string) => MemoryQaSessionStore;

export interface LoCoMoRetrievalAblationSummary {
  readonly secondary: MemoryQaRetrievalMode;
  readonly paired: PairedTestSummary;
  readonly secondaryMeanF1: number;
  readonly secondaryExact: BinarySummary;
  readonly secondaryMeanEvidenceRecall: number;
}

export interface LongMemEvalRetrievalAblationSummary {
  readonly secondary: MemoryQaRetrievalMode;
  readonly paired: PairedTestSummary;
  readonly secondaryOverall: BinarySummary;
  readonly secondaryKnowledgeUpdate: BinarySummary;
  readonly secondaryAbstention: BinarySummary;
  readonly secondaryMeanSessionRecall: number;
}

export interface LoCoMoBackendAblationSummary {
  readonly secondary: MemoryQaMemoryBackend;
  readonly paired: PairedTestSummary;
  readonly secondaryMeanF1: number;
  readonly secondaryExact: BinarySummary;
  readonly secondaryMeanEvidenceRecall: number;
}

export interface LongMemEvalBackendAblationSummary {
  readonly secondary: MemoryQaMemoryBackend;
  readonly paired: PairedTestSummary;
  readonly secondaryOverall: BinarySummary;
  readonly secondaryKnowledgeUpdate: BinarySummary;
  readonly secondaryAbstention: BinarySummary;
  readonly secondaryMeanSessionRecall: number;
}

export interface LoCoMoReaderPromptAblationSummary {
  readonly secondary: MemoryQaReaderPrompt;
  readonly paired: PairedTestSummary;
  readonly secondaryMeanF1: number;
  readonly secondaryExact: BinarySummary;
}

export interface LongMemEvalReaderPromptAblationSummary {
  readonly secondary: MemoryQaReaderPrompt;
  readonly paired: PairedTestSummary;
  readonly secondaryOverall: BinarySummary;
  readonly secondaryKnowledgeUpdate: BinarySummary;
  readonly secondaryAbstention: BinarySummary;
}

export interface JudgeGoldAcceptanceSummary {
  readonly overall: BinarySummary;
  readonly knowledgeUpdate: BinarySummary;
  readonly abstention: BinarySummary;
}

export interface LoCoMoSummary {
  readonly sampleN: number;
  readonly conversationCount: number;
  readonly meanF1: number;
  readonly exact: BinarySummary;
  readonly meanEvidenceRecall: number;
  readonly abstention: BinarySummary;
  readonly answerableAbstained: number;
  readonly unanswerableAnswered: number;
  readonly readerPromptAblation: LoCoMoReaderPromptAblationSummary | null;
  readonly retrievalAblation: LoCoMoRetrievalAblationSummary | null;
  readonly backendAblation: LoCoMoBackendAblationSummary | null;
  readonly baseline: {
    readonly meanF1: number;
    readonly exact: BinarySummary;
    readonly abstention: BinarySummary;
  } | null;
  readonly paired: PairedTestSummary | null;
  readonly byCategory: Readonly<Record<string, LoCoMoCategorySummary>>;
  readonly items: readonly LoCoMoItemRecord[];
}

export interface LongMemEvalCategorySummary extends BinarySummary {
  readonly sampleN: number;
}

export interface LongMemEvalCategoriesSummary {
  readonly singleSessionUser: LongMemEvalCategorySummary;
  readonly singleSessionAssistant: LongMemEvalCategorySummary;
  readonly multiSession: LongMemEvalCategorySummary;
  readonly knowledgeUpdate: LongMemEvalCategorySummary;
  readonly temporalReasoning: LongMemEvalCategorySummary;
}

export interface LongMemEvalItemRecord {
  readonly id: string;
  readonly kind: LongMemEvalKind;
  readonly questionType: string;
  readonly correct: boolean;
  readonly verdict: boolean | null;
  readonly invalidJudge: boolean;
  readonly tokenExact: boolean;
  readonly judgeAcceptedTokenMismatch: boolean;
  readonly judgeRejectedTokenMatch: boolean;
  readonly sessionRecall: number;
  readonly retrievedIds: readonly string[];
  readonly prediction: string;
  readonly baselineCorrect: boolean | null;
  readonly baselinePrediction: string | null;
  readonly readerAbstained: boolean;
  readonly judgeGoldAccepted: boolean | null;
  readonly alternativePrediction: string | null;
  readonly alternativeVerdict: boolean | null;
  readonly alternativeCorrect: boolean | null;
  readonly pairedRetrievedIds: readonly string[] | null;
  readonly pairedSessionRecall: number | null;
  readonly pairedPrediction: string | null;
  readonly pairedCorrect: boolean | null;
}

export interface JudgeAuditSummary {
  readonly probes: number;
  readonly correct: number;
  readonly errorRate: number;
  readonly invalid: number;
}

export interface LongMemEvalSummary {
  readonly sampleN: number;
  readonly overall: BinarySummary;
  readonly categories: LongMemEvalCategoriesSummary;
  readonly knowledgeUpdate: BinarySummary;
  readonly abstention: BinarySummary;
  readonly meanSessionRecall: number;
  readonly judgeAudit: JudgeAuditSummary;
  readonly judgeInvalid: number;
  readonly judgeDisagreements: number;
  readonly judgeAcceptedTokenMismatch: number;
  readonly judgeRejectedTokenMatch: number;
  readonly answerableFalseAbstention: number;
  readonly abstentionOverAnswered: number;
  readonly judgeGoldAcceptance: JudgeGoldAcceptanceSummary | null;
  readonly readerPromptAblation: LongMemEvalReaderPromptAblationSummary | null;
  readonly retrievalAblation: LongMemEvalRetrievalAblationSummary | null;
  readonly backendAblation: LongMemEvalBackendAblationSummary | null;
  readonly baseline: {
    readonly overall: BinarySummary;
    readonly knowledgeUpdate: BinarySummary;
    readonly abstention: BinarySummary;
  } | null;
  readonly paired: PairedTestSummary | null;
  readonly items: readonly LongMemEvalItemRecord[];
}

export interface MemoryQaReport {
  readonly schema: 'operon.benchmark.memory-qa/v1';
  readonly generatedAt: string;
  readonly model: string | null;
  readonly config: Readonly<Record<string, unknown>>;
  readonly prompts: Readonly<Record<string, string>>;
  readonly locomo: LoCoMoSummary | null;
  readonly longmemeval: LongMemEvalSummary | null;
  readonly usage: unknown;
}
