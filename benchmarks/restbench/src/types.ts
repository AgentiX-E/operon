// Types owned by the RESTBench evaluation harness.
//
// These shapes describe scoring, judge and answer-episode results only; they
// never appear on the product export surface.

export interface RestBenchPath { method: string; path: string }

export type SkillTransferOutcome = 'improved' | 'regressed' | 'unchanged-pass' | 'unchanged-fail';

export interface RestBenchTaskScore {
  goldSteps: number;
  predictedSteps: number;
  exactTemplate: boolean;
  exactShape: boolean;
  /** RESTBench's official Correct Path: gold is a subsequence of the prediction. */
  correctPath: boolean;
  sequenceF1: number;
  goldShapes: string[];
  predictedShapes: string[];
}

export interface RestBenchTask {
  id: string;
  instruction: string;
  solution: unknown;
}

export interface RestBenchLengthStratum {
  n: number;
  exactTemplate: number;
  exactShape: number;
  exactShapeRate: number;
  correctPath: number;
  correctPathRate: number;
  meanSequenceF1: number;
}

export interface RestBenchSummary {
  schema: string;
  total: number;
  exactTemplate: number;
  exactTemplateRate: number;
  exactShape: number;
  exactShapeRate: number;
  correctPath: number;
  correctPathRate: number;
  meanSequenceF1: number;
  avgPredictedSteps: number;
  avgGoldSteps: number;
  judgeDigest: string | null;
  sourceCounts: Readonly<{ deterministic: number; judge: number; none: number; unspecified: number }>;
  byGoldLength: Record<string, RestBenchLengthStratum>;
  tasks: Array<{
    id: string; goldSteps: number; predictedSteps: number;
    exactTemplate: boolean; exactShape: boolean; correctPath: boolean; sequenceF1: number;
  }>;
}

export interface PairedDeltaSummary {
  schema: string;
  n: number;
  mean: number;
  resamples: number;
  seed: string;
  alpha: number;
  ci: [number, number];
  p: number;
}

export interface JudgeVerdict { verdict: 'correct' | 'incorrect'; correct: boolean; reason: string }

export interface RestBenchJudgeReport {
  schema: string;
  mode: 'path' | 'answer';
  total: number;
  judged: number;
  correct: number;
  rate: number;
  judgedRate: number;
  tasks: Array<{ id: string; verdict: 'correct' | 'incorrect'; correct: boolean; reason: string; judged: boolean }>;
}

export interface JudgePortDescriptor {
  id: string;
  promptVersion: string;
  promptTemplateHash: string;
  modes: ReadonlyArray<'path' | 'answer'>;
  outputs: ReadonlyArray<'correct' | 'incorrect' | 'unresolved'>;
}

export interface JudgeDecision {
  verdict: 'correct' | 'incorrect' | 'unresolved';
  correct: boolean | null;
  reason: string;
  score?: number;
  evidence?: Array<{ field: string; value: string | string[] | null }>;
  judge?: { id: string; digest: string; promptVersion: string };
}

export interface JudgePort extends JudgePortDescriptor {
  digest: string;
  decide(task: Record<string, unknown>, prediction: unknown, context?: { mode?: 'path' | 'answer'; swap?: boolean }): Promise<JudgeDecision>;
}

export interface JudgePortEvaluationReport {
  schema: string;
  mode: 'path' | 'answer';
  total: number;
  judged: number;
  correct: number;
  incorrect: number;
  unresolved: number;
  rate: number;
  judgedRate: number;
  unresolvedRate: number;
  sourceCounts: Readonly<{ deterministic: number; judge: number; none: number; budget: number }>;
  prefilter: Readonly<{ mode: 'deterministic' | 'none'; hits: number; hitRate: number }>;
  budget: Readonly<{ maxCalls: number | null; calls: number; exhausted: boolean }>;
  swap: Readonly<{ enabled: boolean; checked: number; flips: number; flipRate: number; bias: number }>;
  judge: Readonly<{ id: string; digest: string; promptVersion: string }>;
  tasks: Array<Record<string, unknown>>;
}

export interface JudgeCalibrationItem {
  gold: boolean;
  verdict: 'correct' | 'incorrect' | 'unresolved';
  swappedVerdict?: 'correct' | 'incorrect' | 'unresolved';
}

export interface JudgeCalibrationReport {
  schema: 'operon.apiskill.judge-calibration/v1';
  n: number;
  decided: number;
  abstainRate: number;
  agreement: number;
  kappa: number;
  falseAccepts: number;
  falseAcceptUpper: number;
  position: Readonly<{ checked: number; flips: number; flipRate: number; bias: number }>;
  calibration: Readonly<{ kappa: number; n: number; falseAccepts: number; positionFlipRate: number }>;
}

export interface CatalogObservation {
  ok: boolean;
  status: number;
  body: unknown;
  truncated?: true;
}

export interface CatalogHttpExecutor {
  execute(operationId: string, args?: {
    path?: Record<string, string | number | boolean>;
    query?: Record<string, string | number | boolean>;
    body?: unknown;
  }): Promise<CatalogObservation>;
}

export interface AnswerEpisodeStep {
  step: number;
  action: 'call' | 'answer' | 'invalid';
  operationId?: string;
  errorCode?: string | null;
}

export interface AnswerEpisodeRecord {
  schema: 'operon.apiskill.answer/v1';
  taskId: string | null;
  answered: boolean;
  answer: unknown;
  stopReason: 'answer' | 'max-steps';
  steps: AnswerEpisodeStep[];
  modelCalls: number;
  toolCalls: number;
  toolErrors: number;
  invalidActions: number;
}
