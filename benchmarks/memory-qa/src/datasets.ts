// Pinned public-dataset sources and parsers for the memory-qa benchmark.
//
// LoCoMo (`snap-research/locomo`, MIT) ships `data/locomo10.json` with ten
// long conversations and 1,986 QA items across five categories. LongMemEval
// (`xiaowu0162/LongMemEval`, MIT) ships `longmemeval_oracle.json` with 500
// questions; the calibration subset is the five question categories plus the
// `_abs` abstention questions (`single-session-preference` rows are accepted
// by the parser but stay out of the scored subsets). Both files are pinned by
// byte length and SHA-256 so a reported number can be traced to the exact
// bytes it was measured on.

import { createHash } from 'node:crypto';
import { MEMORY_QA_ERRORS, MemoryQaError } from './types.js';
import type {
  LoCoMoConversation, LoCoMoQa, LoCoMoTurn, LongMemEvalCase, LongMemEvalCategory,
  LongMemEvalSession, LongMemEvalTurn, MemoryEntryInput, MemoryQaCategory,
} from './types.js';

export const LONGMEMEVAL_CATEGORIES: readonly LongMemEvalCategory[] = Object.freeze([
  'single-session-user',
  'single-session-assistant',
  'multi-session',
  'knowledge-update',
  'temporal-reasoning',
]);

const LONGMEMEVAL_CATEGORY_SET = new Set<string>(LONGMEMEVAL_CATEGORIES);
// The public oracle also carries `single-session-preference` items. They are
// valid dataset rows but stay outside the five scored categories and outside
// the abstention subset, so parsing accepts them and selection skips them.
export const LONGMEMEVAL_PREFERENCE_CATEGORY = 'single-session-preference';
const LONGMEMEVAL_ACCEPTED_TYPES = new Set<string>([...LONGMEMEVAL_CATEGORIES, LONGMEMEVAL_PREFERENCE_CATEGORY]);

export interface MemoryQaSource {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
}

export const MEMORY_QA_SOURCES = Object.freeze({
  locomo: Object.freeze({
    url: 'https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json',
    sha256: '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4',
    bytes: 2805274,
  }),
  longmemevalOracle: Object.freeze({
    url: 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_oracle.json',
    sha256: '821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c',
    bytes: 15388478,
  }),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const datasetError = (message: string, details: Record<string, unknown> = {}): MemoryQaError =>
  new MemoryQaError(MEMORY_QA_ERRORS.DATASET, message, details);
export const inputError = (message: string, details: Record<string, unknown> = {}): MemoryQaError =>
  new MemoryQaError(MEMORY_QA_ERRORS.INPUT, message, details);

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Verify downloaded dataset bytes against a pinned source entry and return
 * the observed SHA-256. Unknown source names are rejected as input errors.
 */
export function verifySourceBytes(
  name: string,
  bytes: Uint8Array,
  sources: Readonly<Record<string, MemoryQaSource>> = MEMORY_QA_SOURCES,
): string {
  if (!Object.prototype.hasOwnProperty.call(sources, name)) {
    throw inputError(`unknown memory-qa source ${name}`);
  }
  const source = sources[name] as MemoryQaSource;
  if (bytes.byteLength !== source.bytes) {
    throw datasetError(`${name} byte length ${bytes.byteLength} does not match pinned ${source.bytes}`);
  }
  const digest = sha256Hex(bytes);
  if (digest !== source.sha256) {
    throw datasetError(`${name} sha256 ${digest} does not match pinned ${source.sha256}`);
  }
  return digest;
}

export function parseJsonText(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw datasetError(`${label} is not valid JSON: ${String(error)}`);
  }
}

const LOCOMO_CATEGORIES = new Set([1, 2, 3, 4, 5]);

export const LOCOMO_CATEGORY_LIST: readonly MemoryQaCategory[] = Object.freeze([1, 2, 3, 4, 5]);

/** Validate an explicit LoCoMo category selection (non-empty, unique, 1..5). */
export function normalizeLoCoMoCategories(value: unknown): readonly MemoryQaCategory[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw inputError('LoCoMo categories must be a non-empty array');
  }
  const seen = new Set<number>();
  const selected: MemoryQaCategory[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || !LOCOMO_CATEGORIES.has(item)) {
      throw inputError('LoCoMo categories must be integers in 1..5');
    }
    if (seen.has(item)) throw inputError('LoCoMo categories must not repeat');
    seen.add(item);
    selected.push(item as MemoryQaCategory);
  }
  return Object.freeze(selected);
}
const SESSION_KEY = /^session_(\d+)$/;

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw datasetError(`${label} must be a non-empty string`);
  }
  return value;
}

function parseLoCoMoQa(raw: unknown, conversationId: string, index: number): LoCoMoQa {
  const label = `${conversationId}.qa[${index}]`;
  if (!isRecord(raw)) throw datasetError(`${label} must be an object`);
  const question = nonEmptyString(raw.question, `${label}.question`);
  if (typeof raw.category !== 'number' || !Number.isInteger(raw.category)
    || !LOCOMO_CATEGORIES.has(raw.category)) {
    throw datasetError(`${label}.category must be an integer in 1..5`);
  }
  const category = raw.category as MemoryQaCategory;
  if (!Array.isArray(raw.evidence) || raw.evidence.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw datasetError(`${label}.evidence must be an array of non-empty strings`);
  }
  const evidence = Object.freeze([...(raw.evidence as string[])]);
  if (category === 5) {
    const adversarialAnswer = nonEmptyString(raw.adversarial_answer, `${label}.adversarial_answer`);
    return Object.freeze({
      id: `${conversationId}:${index}`,
      category,
      question,
      answer: null,
      adversarialAnswer,
      evidence,
    });
  }
  const rawAnswer = raw.answer;
  if (typeof rawAnswer !== 'string' && typeof rawAnswer !== 'number') {
    throw datasetError(`${label}.answer must be a string or number`);
  }
  const answer = String(rawAnswer);
  if (answer.trim().length === 0) throw datasetError(`${label}.answer must be non-empty`);
  return Object.freeze({
    id: `${conversationId}:${index}`,
    category,
    question,
    answer,
    adversarialAnswer: null,
    evidence,
  });
}

export function parseLocomo(raw: unknown): readonly LoCoMoConversation[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw datasetError('LoCoMo dataset must be a non-empty array');
  }
  const conversations: LoCoMoConversation[] = [];
  for (const [convIndex, entry] of raw.entries()) {
    if (!isRecord(entry)) throw datasetError(`LoCoMo conversation ${convIndex} must be an object`);
    const id = nonEmptyString(entry.sample_id, `LoCoMo conversation ${convIndex}.sample_id`);
    if (!isRecord(entry.conversation)) {
      throw datasetError(`LoCoMo conversation ${id}.conversation must be an object`);
    }
    if (!Array.isArray(entry.qa)) throw datasetError(`LoCoMo conversation ${id}.qa must be an array`);
    const conversation = entry.conversation;
    const sessionNumbers = Object.keys(conversation)
      .map((key) => SESSION_KEY.exec(key))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => Number(match[1]))
      .sort((left, right) => left - right);
    if (sessionNumbers.length === 0) throw datasetError(`LoCoMo conversation ${id} has no sessions`);
    const turns: LoCoMoTurn[] = [];
    const seen = new Set<string>();
    for (const sessionNumber of sessionNumbers) {
      const date = nonEmptyString(
        conversation[`session_${sessionNumber}_date_time`],
        `LoCoMo conversation ${id} session ${sessionNumber} date`,
      );
      const sessionTurns = conversation[`session_${sessionNumber}`];
      if (!Array.isArray(sessionTurns)) {
        throw datasetError(`LoCoMo conversation ${id} session ${sessionNumber} must be an array`);
      }
      for (const rawTurn of sessionTurns) {
        if (!isRecord(rawTurn)) throw datasetError(`LoCoMo conversation ${id} turn must be an object`);
        const turnId = nonEmptyString(rawTurn.dia_id, `LoCoMo conversation ${id} turn dia_id`);
        if (seen.has(turnId)) throw datasetError(`LoCoMo conversation ${id} has duplicate dia_id ${turnId}`);
        seen.add(turnId);
        turns.push(Object.freeze({
          id: turnId,
          speaker: nonEmptyString(rawTurn.speaker, `LoCoMo conversation ${id} turn speaker`),
          text: nonEmptyString(rawTurn.text, `LoCoMo conversation ${id} turn text`),
          date,
        }));
      }
    }
    const qa = (entry.qa as unknown[]).map((item, index) => parseLoCoMoQa(item, id, index));
    conversations.push(Object.freeze({
      id,
      turns: Object.freeze(turns),
      qa: Object.freeze(qa),
    }));
  }
  return Object.freeze(conversations);
}

function parseLongMemEvalTurn(raw: unknown, label: string): LongMemEvalTurn {
  if (!isRecord(raw)) throw datasetError(`${label} must be an object`);
  return Object.freeze({
    role: nonEmptyString(raw.role, `${label}.role`),
    content: nonEmptyString(raw.content, `${label}.content`),
  });
}

export function parseLongMemEval(raw: unknown): readonly LongMemEvalCase[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw datasetError('LongMemEval dataset must be a non-empty array');
  }
  const cases: LongMemEvalCase[] = [];
  for (const [index, entry] of raw.entries()) {
    const label = `LongMemEval[${index}]`;
    if (!isRecord(entry)) throw datasetError(`${label} must be an object`);
    const id = nonEmptyString(entry.question_id, `${label}.question_id`);
    const questionType = nonEmptyString(entry.question_type, `${label}.question_type`);
    if (!LONGMEMEVAL_ACCEPTED_TYPES.has(questionType)) {
      throw datasetError(
        `${label}.question_type must be one of ${[...LONGMEMEVAL_ACCEPTED_TYPES].join(', ')}`,
      );
    }
    const question = nonEmptyString(entry.question, `${label}.question`);
    const questionDate = nonEmptyString(entry.question_date, `${label}.question_date`);
    const rawAnswer = entry.answer;
    if (typeof rawAnswer !== 'string' && typeof rawAnswer !== 'number') {
      throw datasetError(`${label}.answer must be a string or number`);
    }
    const answer = String(rawAnswer);
    if (answer.trim().length === 0) throw datasetError(`${label}.answer must be non-empty`);
    const dates = entry.haystack_dates;
    const sessionIds = entry.haystack_session_ids;
    const sessions = entry.haystack_sessions;
    if (!Array.isArray(dates) || dates.some((date) => typeof date !== 'string' || date.length === 0)) {
      throw datasetError(`${label}.haystack_dates must be an array of non-empty strings`);
    }
    if (!Array.isArray(sessionIds)
      || sessionIds.some((sessionId) => typeof sessionId !== 'string' || sessionId.length === 0)) {
      throw datasetError(`${label}.haystack_session_ids must be an array of non-empty strings`);
    }
    if (!Array.isArray(sessions) || sessions.some((session) => !Array.isArray(session))) {
      throw datasetError(`${label}.haystack_sessions must be an array of arrays`);
    }
    if (dates.length !== sessions.length || sessionIds.length !== sessions.length) {
      throw datasetError(`${label} session metadata lengths do not match haystack_sessions`);
    }
    const answerSessionIds = entry.answer_session_ids;
    if (!Array.isArray(answerSessionIds)
      || answerSessionIds.some((sessionId) => typeof sessionId !== 'string' || sessionId.length === 0)) {
      throw datasetError(`${label}.answer_session_ids must be an array of non-empty strings`);
    }
    const parsedSessions: LongMemEvalSession[] = sessions.map((rawTurns, sessionIndex) => {
      const sessionLabel = `${label}.session[${sessionIndex}]`;
      return Object.freeze({
        id: sessionIds[sessionIndex] as string,
        date: dates[sessionIndex] as string,
        turns: Object.freeze((rawTurns as unknown[]).map((turn, turnIndex) =>
          parseLongMemEvalTurn(turn, `${sessionLabel}.turn[${turnIndex}]`))),
      });
    });
    cases.push(Object.freeze({
      id,
      questionType,
      abstention: id.endsWith('_abs'),
      question,
      answer,
      questionDate,
      answerSessionIds: Object.freeze([...(answerSessionIds as string[])]),
      sessions: Object.freeze(parsedSessions),
    }));
  }
  return Object.freeze(cases);
}

export interface LoCoMoSample {
  readonly conversation: LoCoMoConversation;
  readonly qa: LoCoMoQa;
}

/**
 * Deterministically choose `limit` QA items by round-robin across the five
 * categories and, within each category, round-robin across conversations, so
 * a small sample covers every category and spreads over conversations instead
 * of exhausting the first conversation that carries each category.
 */
export function selectLoCoMoQa(
  conversations: readonly LoCoMoConversation[],
  limit: number,
  categories: unknown = LOCOMO_CATEGORY_LIST,
): readonly LoCoMoSample[] {
  if (!Number.isInteger(limit) || limit < 1) throw inputError('LoCoMo limit must be a positive integer');
  const selectedCategories = normalizeLoCoMoCategories(categories);
  const included = new Set<number>(selectedCategories);
  const byCategory = new Map<number, Map<number, LoCoMoSample[]>>();
  for (let conversationIndex = 0; conversationIndex < conversations.length; conversationIndex += 1) {
    const conversation = conversations[conversationIndex] as LoCoMoConversation;
    for (const qa of conversation.qa) {
      if (!included.has(qa.category)) continue;
      let byConversation = byCategory.get(qa.category);
      if (byConversation === undefined) {
        byConversation = new Map();
        byCategory.set(qa.category, byConversation);
      }
      let list = byConversation.get(conversationIndex);
      if (list === undefined) {
        list = [];
        byConversation.set(conversationIndex, list);
      }
      list.push({ conversation, qa });
    }
  }
  const queues = new Map<number, LoCoMoSample[]>();
  for (const [category, byConversation] of byCategory) {
    const lists = [...byConversation.values()];
    const ordered: LoCoMoSample[] = [];
    let depth = 0;
    let added = true;
    while (added) {
      added = false;
      for (const list of lists) {
        if (depth < list.length) {
          ordered.push(list[depth] as LoCoMoSample);
          added = true;
        }
      }
      depth += 1;
    }
    queues.set(category, ordered);
  }
  const cursors = new Map<number, number>();
  const selected: LoCoMoSample[] = [];
  let progressed = true;
  while (selected.length < limit && progressed) {
    progressed = false;
    for (const category of selectedCategories) {
      if (selected.length >= limit) break;
      const bucket = queues.get(category);
      const cursor = cursors.get(category) ?? 0;
      if (bucket === undefined || cursor >= bucket.length) continue;
      selected.push(bucket[cursor] as LoCoMoSample);
      cursors.set(category, cursor + 1);
      progressed = true;
    }
  }
  return Object.freeze(selected);
}

export interface LongMemEvalCategoryLimits {
  readonly singleSessionUser?: number;
  readonly singleSessionAssistant?: number;
  readonly multiSession?: number;
  readonly temporalReasoning?: number;
}

type LongMemEvalCategoryKey =
  | 'singleSessionUser'
  | 'singleSessionAssistant'
  | 'multiSession'
  | 'knowledgeUpdate'
  | 'temporalReasoning';

const LONGMEMEVAL_CATEGORY_KEY_BY_TYPE: Readonly<Record<LongMemEvalCategory, LongMemEvalCategoryKey>> =
  Object.freeze({
    'single-session-user': 'singleSessionUser',
    'single-session-assistant': 'singleSessionAssistant',
    'multi-session': 'multiSession',
    'knowledge-update': 'knowledgeUpdate',
    'temporal-reasoning': 'temporalReasoning',
  });

const LONGMEMEVAL_ADDITIONAL_LIMIT_KEYS = new Set([
  'singleSessionUser', 'singleSessionAssistant', 'multiSession', 'temporalReasoning',
]);

export interface LongMemEvalSelection {
  readonly singleSessionUser: readonly LongMemEvalCase[];
  readonly singleSessionAssistant: readonly LongMemEvalCase[];
  readonly multiSession: readonly LongMemEvalCase[];
  readonly knowledgeUpdate: readonly LongMemEvalCase[];
  readonly temporalReasoning: readonly LongMemEvalCase[];
  readonly abstention: readonly LongMemEvalCase[];
  readonly available: Readonly<{
    singleSessionUser: number;
    singleSessionAssistant: number;
    multiSession: number;
    knowledgeUpdate: number;
    temporalReasoning: number;
    abstention: number;
  }>;
}

/**
 * Classify a non-abstention case into one of the five LongMemEval categories.
 * `single-session-preference` rows parse but belong to no scored category and
 * return null; any other unknown type is refused.
 */
export function longMemEvalCategoryOf(item: LongMemEvalCase): LongMemEvalCategory | null {
  if (item.abstention) return null;
  if (item.questionType === LONGMEMEVAL_PREFERENCE_CATEGORY) return null;
  if (!LONGMEMEVAL_CATEGORY_SET.has(item.questionType)) {
    throw inputError(`LongMemEval question_type ${item.questionType} is not one of the five categories`);
  }
  return item.questionType as LongMemEvalCategory;
}

function normalizeCategoryLimits(raw: unknown): Readonly<Record<keyof LongMemEvalCategoryLimits, number>> {
  const limits = {
    singleSessionUser: 0,
    singleSessionAssistant: 0,
    multiSession: 0,
    temporalReasoning: 0,
  };
  if (raw === undefined) return limits;
  if (!isRecord(raw)) throw inputError('LongMemEval category limits must be an object');
  const unknown = Object.keys(raw).filter((key) => !LONGMEMEVAL_ADDITIONAL_LIMIT_KEYS.has(key));
  if (unknown.length > 0) {
    throw inputError('LongMemEval category limits have unknown fields', { unknown });
  }
  for (const key of LONGMEMEVAL_ADDITIONAL_LIMIT_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || (value as number) < 0) {
      throw inputError(`LongMemEval ${key} limit must be a non-negative integer`);
    }
    limits[key as keyof LongMemEvalCategoryLimits] = value as number;
  }
  return limits;
}

/**
 * Select the five LongMemEval categories plus the `_abs` abstention subset in
 * order. Each category has its own limit; the four category limits beyond
 * knowledge-update default to 0 so older callers keep their exact sample.
 */
export function selectLongMemEvalSubset(
  cases: readonly LongMemEvalCase[],
  knowledgeUpdateLimit: number,
  abstentionLimit: number,
  categoryLimits?: LongMemEvalCategoryLimits,
): LongMemEvalSelection {
  for (const [label, value] of [
    ['knowledge-update limit', knowledgeUpdateLimit],
    ['abstention limit', abstentionLimit],
  ] as const) {
    if (!Number.isInteger(value) || value < 0) throw inputError(`${label} must be a non-negative integer`);
  }
  const extra = normalizeCategoryLimits(categoryLimits);
  const limits: Readonly<Record<LongMemEvalCategoryKey, number>> = {
    ...extra,
    knowledgeUpdate: knowledgeUpdateLimit,
  };
  const buckets: Record<LongMemEvalCategoryKey, LongMemEvalCase[]> = {
    singleSessionUser: [],
    singleSessionAssistant: [],
    multiSession: [],
    knowledgeUpdate: [],
    temporalReasoning: [],
  };
  const absAll: LongMemEvalCase[] = [];
  for (const item of cases) {
    if (item.abstention) {
      absAll.push(item);
      continue;
    }
    const category = longMemEvalCategoryOf(item);
    if (category === null) continue;
    buckets[LONGMEMEVAL_CATEGORY_KEY_BY_TYPE[category]].push(item);
  }
  const sliced = (key: LongMemEvalCategoryKey): readonly LongMemEvalCase[] =>
    Object.freeze(buckets[key].slice(0, limits[key]));
  const count = (key: LongMemEvalCategoryKey): number => buckets[key].length;
  return Object.freeze({
    singleSessionUser: sliced('singleSessionUser'),
    singleSessionAssistant: sliced('singleSessionAssistant'),
    multiSession: sliced('multiSession'),
    knowledgeUpdate: sliced('knowledgeUpdate'),
    temporalReasoning: sliced('temporalReasoning'),
    abstention: Object.freeze(absAll.slice(0, abstentionLimit)),
    available: Object.freeze({
      singleSessionUser: count('singleSessionUser'),
      singleSessionAssistant: count('singleSessionAssistant'),
      multiSession: count('multiSession'),
      knowledgeUpdate: count('knowledgeUpdate'),
      temporalReasoning: count('temporalReasoning'),
      abstention: absAll.length,
    }),
  });
}

function pushChunks(
  output: MemoryEntryInput[],
  idBase: string,
  prefix: string,
  content: string,
  maxChars: number,
): void {
  const available = maxChars - prefix.length;
  if (available < 16) throw inputError('maxTextChars leaves fewer than 16 characters for turn content');
  let chunkIndex = 0;
  for (let start = 0; start < content.length; start += available) {
    const chunk = content.slice(start, start + available);
    if (chunk.trim().length === 0) continue;
    const id = chunkIndex === 0 ? idBase : `${idBase}#${chunkIndex}`;
    output.push(Object.freeze({ id, text: `${prefix}${chunk}` }));
    chunkIndex += 1;
  }
}

export function conversationEntries(
  conversation: LoCoMoConversation,
  maxTextChars = 2000,
): readonly MemoryEntryInput[] {
  if (!Number.isInteger(maxTextChars) || maxTextChars < 1) {
    throw inputError('maxTextChars must be a positive integer');
  }
  const entries: MemoryEntryInput[] = [];
  for (const turn of conversation.turns) {
    pushChunks(entries, turn.id, `[${turn.date}] ${turn.speaker}: `, turn.text, maxTextChars);
  }
  return Object.freeze(entries);
}

export function longMemEvalEntries(
  item: LongMemEvalCase,
  maxTextChars = 2000,
): readonly MemoryEntryInput[] {
  if (!Number.isInteger(maxTextChars) || maxTextChars < 1) {
    throw inputError('maxTextChars must be a positive integer');
  }
  const entries: MemoryEntryInput[] = [];
  for (const session of item.sessions) {
    session.turns.forEach((turn, turnIndex) => {
      pushChunks(
        entries,
        `${session.id}:${turnIndex}`,
        `[${session.date}] ${turn.role}: `,
        turn.content,
        maxTextChars,
      );
    });
  }
  return Object.freeze(entries);
}
