// Deterministic scoring and pinned prompts for the memory-qa benchmark.
//
// LoCoMo answers are scored with the upstream LoCoMo normalization (lowercase,
// punctuation strip, article removal) for token F1 and set equality for exact
// match; category 5 is the upstream abstention check. Unlike the Python
// originals this implementation does not run NLTK's Porter stemmer, so the
// reported F1 is the pinned unstemmed variant recorded in the report schema.
// LongMemEval answers are scored with the official LongMemEval judge prompts
// (knowledge-update and abstention) evaluated by the fixed runner model.

import { inputError, sha256Hex } from './datasets.js';
import type {
  BinarySummary, MemoryQaMessage, MemoryQaReaderPrompt, WilsonInterval,
} from './types.js';

const PUNCTUATION = new Set('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');

/** Normalization ported from LoCoMo `task_eval/evaluation.py`. */
export function normalizeLoCoMoAnswer(value: string): string {
  const commaFree = value.replace(/,/g, '').toLowerCase();
  let stripped = '';
  for (const character of commaFree) {
    if (!PUNCTUATION.has(character)) stripped += character;
  }
  return stripped
    .replace(/\b(a|an|the|and)\b/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .join(' ');
}

function tokenList(value: string): readonly string[] {
  const normalized = normalizeLoCoMoAnswer(value);
  return normalized.length === 0 ? [] : normalized.split(' ');
}

/** Token-level multiset F1 over normalized answers (unstemmed variant). */
export function loCoMoTokenF1(prediction: string, gold: string): number {
  const predicted = tokenList(prediction);
  const expected = tokenList(gold);
  if (expected.length === 0) return predicted.length === 0 ? 1 : 0;
  if (predicted.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of expected) counts.set(token, (counts.get(token) ?? 0) + 1);
  let common = 0;
  for (const token of predicted) {
    const remaining = counts.get(token) ?? 0;
    if (remaining > 0) {
      common += 1;
      counts.set(token, remaining - 1);
    }
  }
  if (common === 0) return 0;
  const precision = common / predicted.length;
  const recall = common / expected.length;
  return (2 * precision * recall) / (precision + recall);
}

/** Set equality after normalization, matching LoCoMo `exact_match_score`. */
export function loCoMoExactMatch(prediction: string, gold: string): boolean {
  const predicted = new Set(tokenList(prediction));
  const expected = new Set(tokenList(gold));
  if (predicted.size !== expected.size) return false;
  for (const token of expected) {
    if (!predicted.has(token)) return false;
  }
  return true;
}

export const MEMORY_QA_ABSTENTION_PATTERN = /no information available|not mentioned/i;

/**
 * Extract the answer line to score from a reader prediction. A concise reader
 * answers on one line; the chain-of-note reader reasons first and puts the
 * short answer on its final non-empty line, optionally behind a label or
 * markdown emphasis. The last non-empty line loses a leading bullet, emphasis
 * markers and an `Answer:`/`Final answer:` label; a blank removal falls back to
 * that last line.
 */
export function extractLoCoMoAnswer(prediction: string): string {
  const lines = prediction
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines.length === 0 ? prediction.trim() : (lines[lines.length - 1] as string);
  const stripped = last
    .replace(/^[\s>*_`-]+/, '')
    .replace(/^(?:\*\*|__)?(?:final\s+)?answer\s*:(?:\*\*|__)?\s*/i, '')
    .replace(/[\s*_`]+$/, '')
    .trim();
  return stripped.length === 0 ? last : stripped;
}

export interface LoCoMoScore {
  readonly f1: number | null;
  readonly exact: boolean | null;
  readonly abstained: boolean;
  readonly correct: boolean;
}

/** Score one LoCoMo answer; category 5 uses the upstream abstention rule. */
export function scoreLoCoMoAnswer(
  category: number,
  prediction: string,
  gold: string | null,
): LoCoMoScore {
  if (category === 5) {
    const abstained = MEMORY_QA_ABSTENTION_PATTERN.test(prediction);
    return Object.freeze({ f1: null, exact: null, abstained, correct: abstained });
  }
  if (typeof gold !== 'string') {
    throw inputError(`LoCoMo category ${category} needs a gold answer string`);
  }
  const f1 = loCoMoTokenF1(prediction, gold);
  const exact = loCoMoExactMatch(prediction, gold);
  return Object.freeze({ f1, exact, abstained: false, correct: exact });
}

export function wilsonInterval(successes: number, n: number, z = 1.96): WilsonInterval {
  if (!Number.isInteger(n) || n < 0) throw inputError('wilson n must be a non-negative integer');
  if (!Number.isInteger(successes) || successes < 0 || successes > n) {
    throw inputError('wilson successes must be an integer in [0, n]');
  }
  if (n === 0) return Object.freeze({ low: 0, high: 1 });
  const p = successes / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denominator;
  return Object.freeze({
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  });
}

export function summarizeBinary(flags: readonly boolean[]): BinarySummary {
  let correct = 0;
  for (const flag of flags) if (flag) correct += 1;
  const n = flags.length;
  return Object.freeze({
    n,
    correct,
    rate: n === 0 ? 0 : correct / n,
    wilson95: wilsonInterval(correct, n),
  });
}

export interface PairedTest {
  readonly leftOnly: number;
  readonly rightOnly: number;
  readonly pValue: number;
}

/** Two-sided exact McNemar test over paired binary outcomes. */
export function pairedExactMcNemar(left: readonly boolean[], right: readonly boolean[]): PairedTest {
  if (left.length !== right.length) throw inputError('paired outcomes must have equal length');
  let leftOnly = 0;
  let rightOnly = 0;
  for (let index = 0; index < left.length; index += 1) {
    const leftValue = left[index] === true;
    const rightValue = right[index] === true;
    if (leftValue && !rightValue) leftOnly += 1;
    else if (!leftValue && rightValue) rightOnly += 1;
  }
  const discordant = leftOnly + rightOnly;
  if (discordant === 0) return Object.freeze({ leftOnly, rightOnly, pValue: 1 });
  const kMax = Math.min(leftOnly, rightOnly);
  let cumulative = 0;
  let coefficient = 1;
  for (let k = 0; k <= kMax; k += 1) {
    if (k > 0) coefficient = (coefficient * (discordant - k + 1)) / k;
    cumulative += coefficient;
  }
  return Object.freeze({
    leftOnly,
    rightOnly,
    pValue: Math.min(1, (2 * cumulative) / 2 ** discordant),
  });
}

export const MEMORY_QA_READER_SYSTEM = 'Answer the question using only the memory entries supplied. '
  + 'If the entries do not contain enough information to answer, reply exactly: No information available. '
  + 'For date and number questions give the shortest exact answer; otherwise keep the answer concise.';

// Evidence-discipline variant tested against the default prompt with paired
// McNemar tests. The output contract (including the exact abstention phrase)
// is identical; only the evidence sufficiency check before answering differs.
export const MEMORY_QA_READER_STRICT_SYSTEM = 'Answer the question using only the memory entries supplied. '
  + 'Before answering, find an entry or entries that directly state the fact the question asks for. '
  + 'If the entries only mention the topic, give related context, or lack the asked fact, reply exactly: '
  + 'No information available. Do not guess, estimate, or fill gaps from outside the entries. '
  + 'For date and number questions give the shortest exact answer; otherwise keep the answer concise.';

// Temporal-reasoning calibration variant. LoCoMo category 2 questions often
// hinge on relative time words ("yesterday", "last week") inside an entry
// whose bracketed date prefix is the anchor; the default prompt lets readers
// echo the relative phrase or abstain instead of converting it. The output
// contract (including the exact abstention phrase) is unchanged.
export const MEMORY_QA_READER_TEMPORAL_SYSTEM = 'Answer the question using only the memory entries supplied. '
  + 'Each entry begins with the date its message was sent, in square brackets. '
  + 'For questions about when something happened, resolve relative time words in an entry '
  + '(such as yesterday, today, tomorrow, last week, next month or two days ago) against the date '
  + 'in brackets at the start of that same entry, compare entry dates when the question asks for an '
  + 'order or a span, and give the resulting absolute date or time span as the answer. '
  + 'If the entries do not contain enough information to answer, reply exactly: No information available. '
  + 'For date and number questions give the shortest exact answer; otherwise keep the answer concise.';

// Official LongMemEval reading style (`--cot true` / chain-of-note): extract
// the relevant facts first, then reason over them. Relative dates resolve
// against the bracketed entry date and the supplied current date.
export const MEMORY_QA_READER_COT_SYSTEM = 'I will give you several memory entries from earlier chats between you and a user. '
  + 'Please answer the question based on the relevant entries. Answer step by step: first extract all the relevant '
  + 'information from the entries, and then reason over the information to get the answer. '
  + 'Each entry begins with the date its message was sent, in square brackets, and the current date is given after the entries. '
  + 'Resolve relative time words in an entry against the date in brackets at the start of that same entry, compare '
  + 'entry dates when the question asks for an order or a span, and give the calendar date of a named holiday an entry mentions. '
  + 'Combine facts spread across entries: an answer may need a detail from one entry together with a place, name or date from another. '
  + 'When a later entry explicitly updates or corrects one fact the user stated earlier (such as an amount, a date, an address or an appointment), use the later value for that fact; keep distinct items separate when counting. '
  + 'Count all matching items across entries before answering. Do not abstain only because a descriptive detail in the question '
  + 'is not repeated word for word in an entry; answer from the entry that states the asked fact. If the question names a person, '
  + 'organization or job title that the entries do not mention, or the entries otherwise do not contain enough information to answer, '
  + 'reply exactly: No information available. Give the shortest exact answer on the final line.';

export const MEMORY_QA_READER_PROMPTS = Object.freeze({
  default: MEMORY_QA_READER_SYSTEM,
  strict: MEMORY_QA_READER_STRICT_SYSTEM,
  temporal: MEMORY_QA_READER_TEMPORAL_SYSTEM,
  cot: MEMORY_QA_READER_COT_SYSTEM,
});

export const MEMORY_QA_READER_PROMPT_NAMES: readonly MemoryQaReaderPrompt[] = Object.freeze([
  'default', 'strict', 'temporal', 'cot',
]);

export function isMemoryQaReaderPrompt(value: unknown): value is MemoryQaReaderPrompt {
  return value === 'default' || value === 'strict' || value === 'temporal' || value === 'cot';
}

function readerSystemPrompt(variant: MemoryQaReaderPrompt): string {
  if (!isMemoryQaReaderPrompt(variant)) {
    throw inputError(`unknown reader prompt variant ${JSON.stringify(variant)}`);
  }
  return MEMORY_QA_READER_PROMPTS[variant];
}

export function buildReaderMessages(
  entries: readonly { readonly id: string; readonly text: string }[],
  question: string,
  variant: MemoryQaReaderPrompt = 'default',
  questionDate?: string | null,
): readonly MemoryQaMessage[] {
  const memoryText = entries.length === 0
    ? '(no memory entries)'
    : entries.map((entry) => `[${entry.id}] ${entry.text}`).join('\n');
  const dateLine = typeof questionDate === 'string' && questionDate.trim().length > 0
    ? `Current Date: ${questionDate.trim()}\n`
    : '';
  return Object.freeze([
    Object.freeze({ role: 'system', content: readerSystemPrompt(variant) }),
    Object.freeze({
      role: 'user',
      content: `Memory entries:\n${memoryText}\n\n${dateLine}Question: ${question}\nAnswer:`,
    }),
  ]);
}

// Official LongMemEval judge templates per question type, copied verbatim from
// `src/evaluation/evaluate_qa.py` (xiaowu0162/LongMemEval). Single-session and
// multi-session questions share the general template that also accepts all
// intermediate steps; temporal-reasoning adds the official off-by-one day
// tolerance.
const JUDGE_GENERAL_TEMPLATE = 'I will give you a question, a correct answer, and a response from a model. '
  + 'Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is '
  + 'equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you '
  + 'should also answer yes. If the response only contains a subset of the information required by the answer, '
  + 'answer no. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? '
  + 'Answer yes or no only.';

const JUDGE_TEMPORAL_TEMPLATE = 'I will give you a question, a correct answer, and a response from a model. '
  + 'Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is '
  + 'equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you '
  + 'should also answer yes. If the response only contains a subset of the information required by the answer, '
  + 'answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for '
  + 'the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when '
  + 'the answer is 18), the model\'s response is still correct. \n\nQuestion: {}\n\nCorrect Answer: {}\n\n'
  + 'Model Response: {}\n\nIs the model response correct? Answer yes or no only.';

const JUDGE_KNOWLEDGE_UPDATE_TEMPLATE = 'I will give you a question, a correct answer, and a response from'
  + ' a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the '
  + 'response contains some previous information along with an updated answer, the response should be '
  + 'considered as correct as long as the updated answer is the required answer.\n\nQuestion: {}\n\nCorrect '
  + 'Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.';

const JUDGE_ABSTENTION_TEMPLATE = 'I will give you an unanswerable question, an explanation, and a response '
  + 'from a model. Please answer yes if the model correctly identifies the question as unanswerable. The '
  + 'model could say that the information is incomplete, or some other information is given but the asked '
  + 'information is not.\n\nQuestion: {}\n\nExplanation: {}\n\nModel Response: {}\n\nDoes the model '
  + 'correctly identify the question as unanswerable? Answer yes or no only.';

export const MEMORY_QA_JUDGE_TEMPLATES = Object.freeze({
  general: JUDGE_GENERAL_TEMPLATE,
  temporal: JUDGE_TEMPORAL_TEMPLATE,
  knowledgeUpdate: JUDGE_KNOWLEDGE_UPDATE_TEMPLATE,
  abstention: JUDGE_ABSTENTION_TEMPLATE,
});

const LONGMEMEVAL_GENERAL_CATEGORIES = new Set<string>([
  'single-session-user', 'single-session-assistant', 'multi-session',
]);

function fillTemplate(template: string, values: readonly string[]): string {
  const parts = template.split('{}');
  let out = '';
  parts.forEach((part, index) => {
    out += part;
    if (index < values.length) out += values[index] as string;
  });
  return out;
}

export interface LongMemEvalJudgeInput {
  readonly questionType: string;
  readonly question: string;
  readonly answer: string;
  readonly response: string;
  readonly abstention: boolean;
}

/** Build the verbatim official LongMemEval judge prompt for the item kind. */
export function buildLongMemEvalJudgePrompt(input: LongMemEvalJudgeInput): string {
  if (input.abstention) {
    return fillTemplate(JUDGE_ABSTENTION_TEMPLATE, [input.question, input.answer, input.response]);
  }
  if (LONGMEMEVAL_GENERAL_CATEGORIES.has(input.questionType)) {
    return fillTemplate(JUDGE_GENERAL_TEMPLATE, [input.question, input.answer, input.response]);
  }
  if (input.questionType === 'temporal-reasoning') {
    return fillTemplate(JUDGE_TEMPORAL_TEMPLATE, [input.question, input.answer, input.response]);
  }
  if (input.questionType === 'knowledge-update') {
    return fillTemplate(JUDGE_KNOWLEDGE_UPDATE_TEMPLATE, [input.question, input.answer, input.response]);
  }
  throw inputError(`no pinned LongMemEval judge prompt for question type ${input.questionType}`);
}

/** Parse a judge reply; `null` means neither yes nor no was found. */
export function parseJudgeVerdict(content: unknown): boolean | null {
  if (typeof content !== 'string') return null;
  const lower = content.toLowerCase();
  if (lower.includes('yes')) return true;
  if (lower.includes('no')) return false;
  return null;
}

export function memoryQaPromptDigests(
  variant: MemoryQaReaderPrompt = 'default',
): Readonly<Record<string, string>> {
  return Object.freeze({
    readerSystem: sha256Hex(readerSystemPrompt(variant)),
    readerSystemDefault: sha256Hex(MEMORY_QA_READER_SYSTEM),
    readerSystemStrict: sha256Hex(MEMORY_QA_READER_STRICT_SYSTEM),
    readerSystemTemporal: sha256Hex(MEMORY_QA_READER_TEMPORAL_SYSTEM),
    readerSystemCot: sha256Hex(MEMORY_QA_READER_COT_SYSTEM),
    judgeGeneral: sha256Hex(JUDGE_GENERAL_TEMPLATE),
    judgeTemporal: sha256Hex(JUDGE_TEMPORAL_TEMPLATE),
    judgeKnowledgeUpdate: sha256Hex(JUDGE_KNOWLEDGE_UPDATE_TEMPLATE),
    judgeAbstention: sha256Hex(JUDGE_ABSTENTION_TEMPLATE),
  });
}
