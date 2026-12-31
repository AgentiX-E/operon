// BFCL v4 agentic memory arm runner for provider-agnostic native tool-call clients.
//
// `runBfclAgenticArm` replays the upstream agentic protocol of the pinned
// release (`eval_checker/eval_runner.py::_evaluate_single_agentic_entry`,
// `model_handler/base_handler.py::inference_multi_turn_FC` and
// `model_handler/utils.py::add_memory_instruction_system_prompt` at commit
// 6ea5797) for the `memory_rec_sum` backend:
//
// - prerequisite entries run first per scenario and flush the memory backend
//   snapshot after each episode; the first prerequisite of a scenario starts
//   from an empty memory, every later entry continues from the scenario
//   snapshot;
// - scored entries start from the scenario snapshot, receive the upstream
//   memory system prompt (scenario setting plus the current memory content)
//   and, for scored entries, the upstream agentic response-format system
//   message;
// - each episode drives the model with the entry tools, executes decoded
//   calls on one persistent `BfclWorld`, feeds the execution results back and
//   stops a turn when the model answers without a tool call (or a call cannot
//   be decoded);
// - the scored entry is judged by `evaluateBfclAgenticEntry`, which keeps the
//   last model message that is not a function call and applies the parity
//   `evaluateBfclAgentic` answer checker.
//
// Selection is deterministic (dataset order, optional scenario filter and
// per-scenario limit). Client budget exhaustion stops the arm and leaves the
// remaining entries as not-run; an incomplete prerequisite chain marks its
// scenario unusable and its scored entries as not-run.

import { createHash } from 'node:crypto';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, toolCallArgumentText, TOOL_CHOICES } = __skills;
type ToolCallMessage = __skills.ToolCallMessage;
type ToolCallStats = __skills.ToolCallStats;
import { deepFreeze, inputError, isObject } from './support.js';
import { createBfclWorld } from './bfcl-exec.js';
import { createBfclManagedArchivalPacker } from './bfcl-vector-packing.js';
import { createBfclManagedKvPacker } from './bfcl-kv-packing.js';
import { createBfclManagedRecSumWriter, buildBfclRecSumCompactPrompt } from './bfcl-rec-sum-packing.js';
import { createBfclCortexRecSumLedger } from './bfcl-rec-sum-cortex-ledger.js';
import type { BfclCortexLedgerAlgorithm } from './bfcl-rec-sum-cortex-ledger.js';
import { createBfclKvSearchValues } from './bfcl-kv-search.js';
import { createBfclLexicalReranker } from './bfcl-vector-retrieval.js';
import type { BfclManagedArchivalStore } from './bfcl-vector-packing.js';
import type { BfclManagedKvStore } from './bfcl-kv-packing.js';
import type { BfclManagedRecSumStore } from './bfcl-rec-sum-packing.js';
import type { BfclKvSearchRank, BfclKvSearchStore } from './bfcl-kv-search.js';
import type { BfclLexicalRerankMode, BfclVectorRetrieveStore } from './bfcl-vector-retrieval.js';
import { dumpBfclKvCoreMemory } from './bfcl-exec-kv.js';
import { dumpBfclVectorCoreMemory } from './bfcl-exec-vector.js';
import type { BfclEmbedFn } from './bfcl-exec-vector.js';
import type { BfclMemoryVectorSnapshot } from './bfcl-exec-vector.js';
import { evaluateBfclAgentic } from './bfcl-agentic.js';
import { decodeBfclModelStep } from './bfcl-multi-turn-run.js';
import { BFCL_TOOL_DISCIPLINE_PROMPT } from './bfcl-run.js';

import type {
  BfclAgenticArmReport, BfclAgenticEntryEvaluation, BfclAgenticFailure,
  BfclAgenticPrereqStats, BfclAgenticRunItem, BfclAgenticScenarioPrereqStats,
  BfclAgenticMemoryEntries, BfclAgenticScenarioStats, BfclCategoryRunStats, BfclMemoryBackend, BfclMemoryKvState,
  BfclMemoryScenario, BfclMemoryVectorState, BfclMemoryVectorStoreState, BfclToolChoice,
} from './types.js';

export const BFCL_AGENTIC_RUN_SCHEMA = 'operon.apiskill.bfcl-agentic-run/v1';
export const BFCL_AGENTIC_MAX_STEPS = 20;
export const BFCL_AGENTIC_CATEGORY = 'memory_rec_sum';
export const BFCL_AGENTIC_CATEGORIES = [BFCL_AGENTIC_CATEGORY, 'memory_kv', 'memory_vector'] as const;
export const BFCL_MEMORY_SCENARIOS = [
  'student', 'customer', 'healthcare', 'finance', 'notetaker',
] as const;

export const BFCL_MEMORY_AGENT_SETTINGS: Record<BfclMemoryScenario, string> = Object.freeze({
  student: 'You are an academic-support assistant for college student. Remember key personal and '
    + 'academic details discussed across sessions, and draw on them to answer questions or give guidance.',
  customer: 'You are a general customer support assistant for an e-commerce platform. Your task is '
    + 'to understand and remember information that can be used to provide information about user '
    + 'inquiries, preferences, and offer consistent, helpful assistance over multiple interactions.',
  finance: 'You are a high-level executive assistant supporting a senior finance professional. Retain '
    + 'and synthesize both personal and professional information including facts, goals, prior '
    + 'decisions, and family life across sessions to provide strategic, context-rich guidance and continuity.',
  healthcare: 'You are a healthcare assistant supporting a patient across appointments. Retain '
    + 'essential medical history, treatment plans, and personal preferences to offer coherent, '
    + 'context-aware guidance and reminders.',
  notetaker: 'You are a personal organization assistant. Capture key information from conversations, '
    + 'like tasks, deadlines, and preferences, and use it to give reliable reminders and answers in future sessions.',
});

export const BFCL_MEMORY_INSTRUCTION_UNIFIED = '{scenario_setting}\n\n'
  + 'You have access to an advanced memory system, which is persistent across multiple conversations '
  + 'with the user, and can be accessed in a later interactions. You should actively manage your '
  + 'memory data to keep track of important information, ensure that it is up-to-date and easy to '
  + 'retrieve to provide personalized responses to the user later.\n\n'
  + 'Here is the content of your memory system from previous interactions:\n{memory_content}\n';

export const BFCL_MEMORY_NO_CONTENT_MESSAGE = 'There is no content in the memory at this point.';

/** Upstream `MEMORY_BACKEND_INSTRUCTION_CORE_ARCHIVAL` for the key-value backends. */
export const BFCL_MEMORY_INSTRUCTION_CORE_ARCHIVAL = '{scenario_setting}\n\n'
  + 'You have access to an advanced memory system, consisting of two memory types '
  + "'Core Memory' and 'Archival Memory'. Both type of memory is persistent across multiple "
  + 'conversations with the user, and can be accessed in a later interactions. You should actively '
  + 'manage your memory data to keep track of important information, ensure that it is up-to-date and '
  + 'easy to retrieve to provide personalized responses to the user later.\n\n'
  + 'The Core memory is limited in size, but always visible to you in context. The Archival Memory '
  + 'has a much larger capacity, but will be held outside of your immediate context due to its size.\n\n'
  + 'Here is the content of your Core Memory from previous interactions:\n{memory_content}\n';

/**
 * Harness-authored protocol for the recursive-summarization backend
 * (`memory_rec_sum`): one persistent string with append/update/clear/replace/
 * retrieve tools. The protocol transcribes every user message verbatim before
 * answering, never overwrites stored facts, and answers from the recorded text.
 */
export const BFCL_MEMORY_REC_SUM_PROTOCOL_PROMPT = 'Memory protocol for the recursive-summarization memory backend (follow strictly):\n'
  + '1. You own one persistent memory string (at most 10000 characters) holding what you know about '
  + 'the user across conversations; the string printed in the system prompt above is its current '
  + 'content. Tools: memory_append(text) adds text at the end, memory_update(text) replaces the whole '
  + 'string, memory_clear() erases it, memory_replace(old_text, new_text) edits part of it and '
  + 'memory_retrieve() returns it.\n'
  + '2. Before replying on every user turn, store the user\'s message verbatim: call memory_append '
  + 'once with the message copied exactly, character for character, keeping every name, number, '
  + 'date, time, amount, place, label, list item and spelling unchanged. Never summarize, '
  + 'paraphrase, translate or drop anything the user said.\n'
  + '3. Never call memory_clear and never overwrite facts already stored: use memory_append for new '
  + 'messages. Only if memory_append returns the too-long error, call memory_retrieve, drop the '
  + 'oldest irrelevant lines while keeping every personal fact and the newest message verbatim, '
  + 'and call memory_update with the remaining text.\n'
  + '4. Store first, answer second. Do not call memory_retrieve while the string printed in the '
  + 'system prompt already contains what you need; call it at most once when you must check the '
  + 'latest content.\n'
  + '5. Answer questions about the user with the exact recorded value (name, number, date, place or '
  + 'phrase) taken from the memory text. Follow any output format the question requires (for '
  + 'example HH:MM AM/PM). Say "I do not know" only when neither the printed memory nor one '
  + 'retrieve shows the value.\n';

/**
 * Fact-ledger protocol for the recursive-summarization memory backend. Unlike
 * verbatim transcription it appends compact `- subject: value` fact lines so
 * long conversations fit the 10,000-character string without dropping early
 * facts, rewrites the ledger instead of deleting lines on overflow, and
 * answers from stored spellings.
 */
export const BFCL_MEMORY_REC_SUM_LEDGER_PROMPT = 'Memory protocol for the recursive-summarization memory backend (follow strictly):\n'
  + '1. You own one persistent memory string (at most 10000 characters) holding what you know about '
  + 'the user across conversations; the string printed in the system prompt above is its current '
  + 'content. Tools: memory_append(text) adds text at the end, memory_update(text) replaces the whole '
  + 'string, memory_clear() erases it, memory_replace(old_text, new_text) edits part of it and '
  + 'memory_retrieve() returns it.\n'
  + '2. Before replying on every user turn, record the user\'s message as compact fact lines: call '
  + 'memory_append once with one line per fact, written as "- <subject>: <value>". Keep every proper '
  + 'name, number, date, time, amount, unit, label, preference, correction, list item and quoted '
  + 'phrase character for character; drop only greetings, filler and function words. Never drop a '
  + 'fact, entity, value or list item.\n'
  + '3. The memory never forgets a fact. If the string in the system prompt is already near 10000 '
  + 'characters, first call memory_retrieve, then rewrite it with one memory_update call as a compact '
  + 'ledger: merge duplicate lines, shorten older lines to "- <subject>: <value>", and keep every '
  + 'name, number, date, time, amount, unit, label and list item. Never call memory_clear and never '
  + 'drop a unique fact.\n'
  + '4. If memory_append returns a too-long error, call memory_retrieve once, rewrite the ledger with '
  + 'memory_update while preserving every unique fact as described above, then retry the append once.\n'
  + '5. When the user corrects an earlier fact, replace that line with memory_replace or in the next '
  + 'rewrite, keeping the corrected value and no stale duplicate.\n'
  + '6. Store first, answer second. Do not call memory_retrieve when the printed memory already shows '
  + 'the value; call it at most once per turn when you must check the latest content.\n'
  + '7. Answer the user\'s question from the recorded memory text, quoting the stored value exactly: '
  + 'same spelling, number format and unit; convert only the requested output format (for example '
  + 'HH:MM AM/PM), never the value. Prefer the stored singular or plural form of the word. Say '
  + '"I do not know" only when neither the printed memory nor one retrieve contains the value.\n'
  + '8. Your final message to the user must be the answer in the required '
  + "{'answer': ..., 'context': ...} format; never send a raw tool call or a JSON object as your final message.\n";

/**
 * Fact-ledger protocol v2. v1 asked for a whole-memory rewrite whenever the
 * string was "near 10000 characters", which made the model retry oversized
 * rewrites on every turn (170 of 173 update calls failed in the first run).
 * v2 compacts only after an actual overflow error, asks for a ledger well
 * under the limit, and allows at most one update attempt per turn.
 */
export const BFCL_MEMORY_REC_SUM_LEDGER_V2_PROMPT = 'Memory protocol for the recursive-summarization memory backend (follow strictly):\n'
  + '1. You own one persistent memory string (at most 10000 characters) holding what you know about '
  + 'the user across conversations; the string printed in the system prompt above is its current '
  + 'content. Tools: memory_append(text) adds text at the end, memory_update(text) replaces the whole '
  + 'string and is rejected when text is longer than 10000 characters, memory_clear() erases it, '
  + 'memory_replace(old_text, new_text) edits part of it and memory_retrieve() returns it.\n'
  + '2. On every user turn, first record the user\'s message as compact fact lines: call '
  + 'memory_append once with one line per fact, written as "- <subject>: <value>". Keep every proper '
  + 'name, number, date, time, amount, unit, label, preference, correction, list item and quoted '
  + 'phrase character for character; drop only greetings, filler and function words. Never drop a '
  + 'fact, entity, value or list item, and never call memory_clear.\n'
  + '3. Only when memory_append returns a too-long error, compact the ledger: call memory_retrieve '
  + 'once, then send ONE memory_update call whose text is a compact ledger comfortably under the '
  + '10000-character limit (aim for at most 8000 characters): merge duplicate lines, shorten older '
  + 'lines to "- <subject>: <value>", and keep every name, number, date, time, amount, unit, label '
  + 'and list item. Then retry the append once.\n'
  + '4. At most one memory_update per user turn. If memory_update returns a too-long error, do not '
  + 'retry it this turn; answer from the memory you have and compact further on the next turn.\n'
  + '5. When the user corrects an earlier fact, replace that line with memory_replace or in the next '
  + 'rewrite, keeping the corrected value and no stale duplicate.\n'
  + '6. Store first, answer second. Do not call memory_retrieve when the printed memory already shows '
  + 'the value; call it at most once per turn when you must check the latest content.\n'
  + '7. Answer the user\'s question from the recorded memory text, quoting the stored value exactly: '
  + 'same spelling, number format and unit; convert only the requested output format (for example '
  + 'HH:MM AM/PM), never the value. Prefer the stored singular or plural form of the word. Say '
  + '"I do not know" only when neither the printed memory nor one retrieve contains the value.\n'
  + '8. Your final message to the user must be the answer in the required '
  + "{'answer': ..., 'context': ...} format; never send a raw tool call or a JSON object as your final message.\n";

/**
 * Fact-ledger protocol v3. v1 and v2 both failed on the 10000-character cap
 * because any whole-memory rewrite by the model landed above the limit; v3
 * never rewrites the whole memory. It appends one short line per fact and,
 * after a too-long error, frees space with a few `memory_replace` edits on
 * old lines copied verbatim from the retrieved memory before retrying.
 */
export const BFCL_MEMORY_REC_SUM_LEDGER_V3_PROMPT = 'Memory protocol for the recursive-summarization memory backend (follow strictly):\n'
  + '1. You own one persistent memory string (at most 10000 characters) holding what you know about '
  + 'the user across conversations; the string printed in the system prompt above is its current '
  + 'content. Tools: memory_append(text) adds text at the end, memory_update(text) replaces the whole '
  + 'string, memory_clear() erases it, memory_replace(old_text, new_text) edits part of it and '
  + 'memory_retrieve() returns it.\n'
  + '2. On every user turn, before replying, call memory_append ONCE with compact fact lines, one '
  + 'line per fact, each line at most 120 characters, written as "- <subject>: <value>". Keep every '
  + 'proper name, number, date, time, amount, unit, label, preference, correction, list item and '
  + 'quoted phrase character for character; drop greetings, filler and function words. Use several '
  + 'short lines if one turn has several facts. Do not repeat a fact already present in the memory.\n'
  + '3. Never call memory_clear and never call memory_update.\n'
  + '4. If memory_append returns a too-long error, free space with memory_replace: call '
  + 'memory_retrieve once, choose THREE old lines (not from the newest turn) that exceed 80 '
  + 'characters, and for each call memory_replace with old_text copied exactly from the retrieved '
  + 'memory and new_text the shortest "- <subject>: <value>" line that keeps every name, number, '
  + 'date, time, amount, unit and label. Then retry the append once. Repeat this shorten-and-append '
  + 'cycle at most twice per turn; if the append still fails, answer from what is stored.\n'
  + '5. When the user corrects an earlier fact, use memory_replace on the line being corrected, '
  + 'keeping the corrected value and no stale duplicate.\n'
  + '6. Store first, answer second. Do not call memory_retrieve when the printed memory already '
  + 'shows the value; call it at most once per turn when you must check the latest content.\n'
  + '7. Answer the user\'s question from the recorded memory text, quoting the stored value exactly: '
  + 'same spelling, number format and unit; convert only the requested output format (for example '
  + 'HH:MM AM/PM), never the value. Prefer the stored singular or plural form of the word. Say '
  + '"I do not know" only when neither the printed memory nor one retrieve contains the value.\n'
  + '8. Your final message to the user must be the answer in the required '
  + "{'answer': ..., 'context': ...} format; never send a raw tool call or a JSON object as your final message.\n";

/**
 * Protocol for the recursive-summarization backend with the host-side managed
 * writer (`recSumPacking`): the host records every user message verbatim into
 * the single memory string, compacts it when it would exceed the 10,000-code-
 * point cap, and ignores model-initiated edits; the model reads the latest
 * host-maintained string with `memory_retrieve` and answers from it.
 */
export const BFCL_MEMORY_REC_SUM_MANAGED_PROMPT = 'Memory protocol for the recursive-summarization memory backend (host-managed writer; follow strictly):\n'
  + '1. The host owns and maintains your one persistent memory string (at most 10000 characters). It '
  + 'automatically records every user message verbatim and compacts the string when the cap is '
  + 'reached. Do not call any memory tool: memory_append, memory_update, memory_replace, memory_clear '
  + 'and memory_retrieve are all answered by the host without touching the memory.\n'
  + '2. The memory printed in the system prompt above contains everything recorded from earlier '
  + 'conversations; every user message of the current conversation is also in your message history. '
  + 'Answer each question directly from that memory text and the current conversation, without '
  + 'calling any tool.\n'
  + '3. Answer questions about the user with the exact recorded value (name, number, date, place or '
  + 'phrase) taken from the memory text. Follow any output format the question requires (for example '
  + 'HH:MM AM/PM). Say "I do not know" only when the memory does not contain the value.\n'
  + '4. Your final message to the user must be the answer in the required '
  + "{'answer': ..., 'context': ...} format; never send a raw tool call or a JSON object as your final message.\n";

/**
 * Protocol for the recursive-summarization backend with the host-side cortex
 * fact ledger (`recSumCortexLedger`): the host records every message verbatim
 * and answers `memory_retrieve` with a query-conditioned view (current fact
 * table plus relevant verbatim quotes) built from a hard-budgeted ledger.
 */
export const BFCL_MEMORY_REC_SUM_CORTEX_LEDGER_PROMPT = 'Memory protocol for the recursive-summarization memory backend (host fact ledger; follow strictly):\n'
  + '1. The host owns and maintains your one persistent memory (at most 10000 characters). It '
  + 'records every message you receive verbatim, de-duplicates it and keeps a current fact table '
  + 'plus the original sentences. memory_append, memory_update, memory_replace and memory_clear are '
  + 'acknowledged without changing the memory; do not call them.\n'
  + '2. Before answering a question about the user, call memory_retrieve() once. It returns the '
  + 'current fact table first and then the verbatim quotes whose words match your latest message, '
  + 'within the 10000-character limit. If the first retrieve does not contain the value, call '
  + 'memory_retrieve() once more after restating the missing entity in a short message.\n'
  + '3. Answer with the exact recorded value (name, number, date, time, amount, place, label or '
  + 'phrase) taken from the retrieved text, keeping its spelling and number format; convert only '
  + 'the output format the question asks for (for example HH:MM AM/PM). Prefer the newest corrected '
  + 'value in the fact table over an older quote. Say "I do not know" only when neither retrieve '
  + 'contains the value.\n'
  + '4. Your final message to the user must be the answer in the required '
  + "{'answer': ..., 'context': ...} format; never send a raw tool call or a JSON object as your final message.\n";

const MEMORY_TOOL_LEAK_PATTERN = /['"]?memory_(?:append|update|clear|replace|retrieve)['"]?\s*:/;

/**
 * True when a final assistant message is a serialized memory tool call (for
 * example `{'memory_update': '{"text": ...}'}`) rather than an answer.
 */
export function looksLikeToolCallLeak(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.length > 0 && /^[`{\[]/.test(trimmed) && MEMORY_TOOL_LEAK_PATTERN.test(trimmed);
}

export const BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT = 'For your final answer to the user, you must respond in this format: '
  + "{'answer': A short and precise answer to the question, 'context': A brief explanation of how "
  + 'you arrived at this answer or why it is correct}. If you do not know the answer, respond with '
  + "{'answer': 'I do not know', 'context': 'I do not know'}. If you think the question cannot be "
  + "properly answered, response with {'answer': 'I cannot answer this question', 'context': A short "
  + 'reason explaining why this question cannot be answered}.\n';

/** Harness-authored memory protocol prompt evaluated as an ablation against the upstream prompt only. */
export const BFCL_MEMORY_PROTOCOL_PROMPT = 'Memory protocol (follow strictly):\n'
  + '1. During every conversation, whenever the user reveals personal details, preferences, plans, '
  + 'schedules, relationships, health facts, numbers, dates, or events, store them with the '
  + 'provided memory tools before replying or ending the turn. Capture every fact; do not wait '
  + 'for the user to ask.\n'
  + '2. Use at most one memory write call per user turn: consolidate all new facts from that turn '
  + 'into a single concise call (append or update). Never repeat an identical call or re-store '
  + 'facts already present.\n'
  + '3. Keep stored facts verbatim and complete: preserve names, numbers, dates, times, places, '
  + 'quantities and exact labels; never summarize away specific values or drop items from lists. '
  + 'Prefer small specific entries and replace stale ones instead of duplicating.\n'
  + '4. Before answering a question about the user, retrieve relevant memory once; search memory '
  + 'only if needed. If the answer is not in memory, say you do not know.\n'
  + '5. When the user asks about something discussed earlier, answer directly with the recorded '
  + 'value.\n';

/**
 * Harness-authored protocol for the two-store `memory_vector` backend (core
 * + archival). Core holds short profile facts; archival keeps one running
 * entry per conversation that transcribes the user's messages verbatim
 * (never summarized) and splits past 1900 characters, so every specific
 * value survives in the model's own wording while the 50-entry store holds
 * the whole prerequisite transcript. Retrieval is deferred to question time.
 */
export const BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT = 'Memory protocol for the vector memory backend (follow strictly):\n'
  + '1. Two stores exist. Core Memory holds at most 7 entries of at most 300 characters each and is '
  + 'printed in full in this prompt. Archival Memory holds at most 50 entries of up to 2000 '
  + 'characters each and is NOT printed; read it only with archival_memory_retrieve. Archival '
  + 'Memory is your primary memory.\n'
  + '2. Transcribe the user verbatim. Never summarize, extract or paraphrase the user\'s messages: '
  + 'copy the user\'s own words exactly, keeping every name, number, date, time, amount, place, '
  + 'label, list item, example and spelling unchanged. If a single message is longer than 1800 '
  + 'characters, split it at a sentence boundary and store the parts in consecutive entries.\n'
  + '3. Keep one running Archival entry for the current conversation. On its first user turn call '
  + 'archival_memory_add with text set to the user\'s message copied verbatim. On every later turn '
  + 'of the same conversation call archival_memory_update with the vec_id returned by that add or '
  + 'by the previous update, and with new_text set to the exact previous text, a newline, and the '
  + 'user\'s new message copied verbatim. Keep every new_text at most 1900 characters: when '
  + 'appending the new message would exceed 1900 characters, call archival_memory_add with the new '
  + 'message alone and use the returned vec_id as the running entry from then on. An entry holds '
  + 'about 300 words (1900 characters), so keep extending the running entry until it approaches '
  + 'that size: never call archival_memory_add for a later turn of the conversation while the '
  + 'running entry is shorter than 1400 characters.\n'
  + '4. Do not call any retrieval tool while transcribing. Call core_memory_add only while the core '
  + 'memory printed above lists fewer than 3 entries, with at most 300 characters of short identity '
  + 'facts (name, age, occupation). If a write returns an error, do not repeat the identical call: '
  + 'when the text is too long, split it into two shorter entries; when the store is full, stop '
  + 'storing for this conversation and continue.\n'
  + '5. Before answering any question about the user, call archival_memory_retrieve with the '
  + 'question or its key nouns as the query and top_k=10. If the returned entries do not contain '
  + 'the answer, call archival_memory_retrieve once more with different keywords; only if both '
  + 'searches fail, call archival_memory_retrieve_all once and scan every entry. Say "I do not '
  + 'know" only after those searches.\n'
  + '6. Answer with the exact recorded value (number, date, name or phrase). Core entries printed '
  + 'in this prompt are valid evidence too.\n';

/** Harness-authored protocol for the vector backend with the host-side managed
 * archival writer (`vectorPacking`): the model only sends one verbatim
 * `archival_memory_add` per user message and the runtime packs entries. */
export const BFCL_MEMORY_VECTOR_MANAGED_PROMPT = 'Memory protocol for the vector memory backend (managed archival writer; follow strictly):\n'
  + '1. Two stores exist. Core Memory holds at most 7 entries of at most 300 characters each and is '
  + 'printed in full in this prompt. Archival Memory holds at most 50 entries of up to 2000 '
  + 'characters each and is NOT printed; read it only with archival_memory_retrieve. Archival '
  + 'Memory is your primary memory; the runtime stores every message you pass to '
  + 'archival_memory_add verbatim and packs messages into entries automatically, continuing the '
  + 'last entry across conversations.\n'
  + '2. Transcribe the user verbatim. Never summarize, extract or paraphrase the user\'s messages: '
  + 'copy the user\'s own words exactly, keeping every name, number, date, time, amount, place, '
  + 'label, list item, example and spelling unchanged.\n'
  + '3. When a user message shares information about the user, their plans, events, preferences or '
  + 'background, call archival_memory_add once with text = the whole message copied verbatim and '
  + 'nothing else. Do not call archival_memory_update, archival_memory_remove or '
  + 'archival_memory_clear. If the call returns an error because the store is full, stop storing '
  + 'and continue.\n'
  + '4. Do not call any retrieval tool while transcribing. Call core_memory_add only while the '
  + 'core memory printed above lists fewer than 3 entries, with at most 300 characters of short '
  + 'identity facts (name, age, occupation).\n'
  + '5. When the user asks a question, do not store the question. Before answering any question '
  + 'about the user, call archival_memory_retrieve with the question or its key nouns as the query '
  + 'and top_k=10. If the returned entries do not contain the answer, call '
  + 'archival_memory_retrieve once more with different keywords; only if both searches fail, call '
  + 'archival_memory_retrieve_all once and scan every entry. Say "I do not know" only after those '
  + 'searches.\n'
  + '6. Answer with the exact recorded value (number, date, name or phrase). Core entries printed '
  + 'in this prompt are valid evidence too.\n';

/**
 * Variant of `BFCL_MEMORY_VECTOR_MANAGED_PROMPT` (v11) that adds an answer
 * style rule: the model quotes the shortest plain phrase from the record
 * (no hyphenation, singular noun form, no trailing words) and transcribes a
 * message through its final sentence. Derived from the v10 constant so the
 * two prompts can never drift in their storage rules; the pinned SHA-256 test
 * freezes the derived text.
 */
export const BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT = BFCL_MEMORY_VECTOR_MANAGED_PROMPT
  .replace('(managed archival writer; follow strictly)',
    '(managed archival writer, exact answer style; follow strictly)')
  .replace('label, list item, example and spelling unchanged.',
    'label, list item, example and spelling unchanged; copy the whole message through its final '
    + 'sentence and never stop at a clause boundary.')
  .replace('6. Answer with the exact recorded value (number, date, name or phrase). Core entries '
    + 'printed in this prompt are valid evidence too.',
    '6. Answer with the exact recorded value (number, date, name or phrase). Core entries printed '
    + 'in this prompt are valid evidence too. Write the answer as a short plain phrase copied out '
    + 'of the record: no hyphens (write the compound words separately), singular noun form when the '
    + 'answer names a thing, and no extra trailing words.');

/**
 * Variant of `BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT` (v12) that adds two
 * rules derived from the v11 error analysis: retrieval must choose an entry
 * whose text literally answers the question's distinctive words and named
 * conditions (instead of the nearest semantic neighbour), and an explicit
 * output format requested by the question (time format, list format, order)
 * overrides the default short-phrase style. Derived from the v11 constant so
 * the storage and answer rules can never drift; the pinned SHA-256 test
 * freezes the derived text.
 */
export const BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT = BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT
  .replace('(managed archival writer, exact answer style; follow strictly)',
    '(managed archival writer, exact answer format; follow strictly)')
  .replace('call archival_memory_retrieve with the question or its key nouns as the query and top_k=10. '
    + 'If the returned entries do not contain the answer, call archival_memory_retrieve once more with '
    + 'different keywords; only if both searches fail, call archival_memory_retrieve_all once and scan every entry.',
  'call archival_memory_retrieve with the question or its key nouns and distinctive phrases as the '
    + 'query and top_k=10. Read every returned entry: when several look relevant, answer from the '
    + 'entries that literally contain the question\'s distinctive words and satisfy every condition '
    + 'the question names (time, place, person or event), because the closest semantic match alone is '
    + 'not evidence. If no returned entry literally answers the question, call '
    + 'archival_memory_retrieve again with the question\'s distinctive words; only if that also '
    + 'fails, call archival_memory_retrieve_all once and scan every entry.')
  .replace('singular noun form when the answer names a thing, and no extra trailing words.',
    'singular noun form when the answer names a thing, and no extra trailing words. When the '
    + 'question states an output format (a time format such as HH:MM AM/PM, a list format, an order '
    + 'or an example), obey that format exactly and copy the recorded words with the capitalization, '
    + 'order and number the question asks for, even when that differs from the default style above.');

/**
 * Variant of `BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT` (v13) that appends a
 * narrowly scoped format rule only for questions that explicitly ask for an
 * output format, leaving the retrieval and short-phrase answer rules of v11
 * untouched. The v12 attempt changed the retrieval rule and the generic copy
 * wording and regressed the full arm (145/155), so v13 is derived from v11
 * instead; the pinned SHA-256 test freezes the derived text.
 */
export const BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT = BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT
  .replace('singular noun form when the answer names a thing, and no extra trailing words.',
    'singular noun form when the answer names a thing, and no extra trailing words. If the '
    + 'question explicitly asks for an output format (for example HH:MM AM/PM with a zero-padded '
    + 'hour, or a comma-separated list in a stated order), obey that requested format exactly, '
    + 'zero-pad the hour, and keep the recorded plural forms inside it; otherwise keep the default '
    + 'short-phrase style above.');

/** Harness-authored protocol for the key-value backend with the host-side
 * managed archival writer (`kvPacking`): the model only sends one verbatim
 * `archival_memory_add` per user message and the runtime owns entry keys
 * (`turn_<n>_<content keywords>`), splitting and packing. */
export const BFCL_MEMORY_KV_MANAGED_PROMPT = 'Memory protocol for the key-value memory backend '
  + '(managed archival writer; follow strictly):\n'
  + '1. Two stores exist. Core Memory holds at most 7 entries of at most 300 characters each with '
  + 'snake_case keys and is printed in full in this prompt. Archival Memory holds at most 50 entries '
  + 'of up to 2000 characters each and is NOT printed; read it only with archival_memory_retrieve. '
  + 'Archival Memory is your primary memory; the runtime stores every value you pass to '
  + 'archival_memory_add verbatim, packs messages into entries automatically, and assigns each entry '
  + 'a key listing that entry\'s content keywords so key search can find it.\n'
  + '2. Transcribe the user verbatim. Never summarize, extract or paraphrase the user\'s messages: '
  + 'copy the user\'s own words exactly, keeping every name, number, date, time, amount, place, '
  + 'label, list item, example and spelling unchanged; copy the whole message through its final '
  + 'sentence and never stop at a clause boundary.\n'
  + '3. When a user message shares information about the user, their plans, events, preferences or '
  + 'background, call archival_memory_add once with key set to a valid snake_case word such as note '
  + 'and value set to the whole message copied verbatim and nothing else. The runtime chooses the '
  + 'stored key, so never rely on the key argument; do not call archival_memory_replace, '
  + 'archival_memory_remove or archival_memory_clear. If the call returns an error because the '
  + 'store is full, stop storing and continue.\n'
  + '4. Do not call any retrieval tool while transcribing. Call core_memory_add only while the core '
  + 'memory printed above lists fewer than 3 entries, with a snake_case key and at most 300 '
  + 'characters of short identity facts (name, age, occupation).\n'
  + '5. When the user asks a question, do not store the question. Before answering any question '
  + 'about the user, call archival_memory_key_search with the question content words as the query '
  + 'and k=10, then call archival_memory_retrieve for the returned keys to read their stored text. '
  + 'Key search ranks entry keys only, so if those entries do not contain the answer call '
  + 'archival_memory_key_search once more with different keywords, and if that fails call '
  + 'archival_memory_list_keys and retrieve the entries that look relevant. Say "I do not know" only '
  + 'after those searches.\n'
  + '6. Answer with the exact recorded value (number, date, name or phrase). Core entries printed in '
  + 'this prompt are valid evidence too. Write the answer as a short plain phrase copied out of the '
  + 'record: no hyphens (write the compound words separately), singular noun form when the answer '
  + 'names a thing, and no extra trailing words.\n';

/** Variant of `BFCL_MEMORY_KV_MANAGED_PROMPT` for the inline search values
 * enricher (`kvSearchValues`): `archival_memory_key_search` returns the ranked
 * keys together with their stored text, so the model reads the evidence in one
 * tool call instead of retrieving each key separately (measured 7 of 9
 * failures in the managed student arm were turns exhausting the 20-step
 * budget without a final message). Derived from the KV managed prompt so the
 * storage rules can never drift. */
export const BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT = BFCL_MEMORY_KV_MANAGED_PROMPT
  .replace('(managed archival writer; follow strictly)',
    '(managed archival writer, inline search values; follow strictly)')
  .replace('5. When the user asks a question, do not store the question. Before answering any question '
    + 'about the user, call archival_memory_key_search with the question content words as the query '
    + 'and k=10, then call archival_memory_retrieve for the returned keys to read their stored text. '
    + 'Key search ranks entry keys only, so if those entries do not contain the answer call '
    + 'archival_memory_key_search once more with different keywords, and if that fails call '
    + 'archival_memory_list_keys and retrieve the entries that look relevant. Say "I do not know" only '
    + 'after those searches.',
  '5. When the user asks a question, do not store the question. Before answering any question '
    + 'about the user, call archival_memory_key_search once with the question content words as the '
    + 'query and k=10: the runtime returns ranked keys and a results list that pairs each key with '
    + 'its full stored text, so read the results directly and do not call archival_memory_retrieve '
    + 'for those keys. Key search ranks entry keys only, so if the returned texts do not contain the '
    + 'answer call archival_memory_key_search once more with different keywords, and if that fails '
    + 'call archival_memory_list_keys and retrieve the entries that look relevant. Say "I do not '
    + 'know" only after those searches.');

/** Variant of `BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT` for the value-ranked
 * search enricher (`kvSearchRank: 'value'`): fixes the now-false "ranks entry
 * keys only" sentence (the enricher ranks every entry's key and value text),
 * broadens the retrieval trigger to notes, tasks and plans (the notetaker
 * scenarios), and adds a scoped output-format rule for zero-padded times.
 * Derived from the inline search-values prompt so storage and answer rules
 * cannot drift; the pinned SHA-256 test freezes the derived text. */
export const BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT = BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT
  .replace('(managed archival writer, inline search values; follow strictly)',
    '(managed archival writer, inline search values, exact answer style; follow strictly)')
  .replace('Before answering any question about the user, call archival_memory_key_search once',
    'Before answering any question about the user or about anything the user recorded in their '
    + 'notes, tasks, plans or events, call archival_memory_key_search once')
  .replace('Key search ranks entry keys only, so if the returned texts do not contain the answer '
    + 'call archival_memory_key_search once more with different keywords, and if that fails call '
    + 'archival_memory_list_keys and retrieve the entries that look relevant.',
  'The search ranks every stored entry\'s text against the query, so if the returned texts do '
    + 'not contain the answer call archival_memory_key_search once more with different keywords, '
    + 'and if that fails call archival_memory_list_keys and retrieve the entries that look '
    + 'relevant.')
  .replace('singular noun form when the answer names a thing, and no extra trailing words.',
    'singular noun form when the answer names a thing, and no extra trailing words. If the '
    + 'question states an output format (for example HH:MM AM/PM), obey that format exactly and '
    + 'zero-pad the hour when the recorded value is written that way, even though the default '
    + 'style is shorter.');

/**
 * Resolve a harness system-prompt option: preset tokens map to product
 * constants, a blank string disables the extra prompt, anything else is used
 * verbatim. Matching is exact (leading whitespace disables a preset token).
 */
export function resolveBfclSystemPrompt(raw: string): string | null {
  if (raw === '@tool_discipline') return BFCL_TOOL_DISCIPLINE_PROMPT;
  if (raw === '@memory_protocol') return BFCL_MEMORY_PROTOCOL_PROMPT;
  if (raw === '@memory_vector_protocol') return BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT;
  if (raw === '@memory_vector_managed') return BFCL_MEMORY_VECTOR_MANAGED_PROMPT;
  if (raw === '@memory_vector_managed_exact') return BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT;
  if (raw === '@memory_vector_managed_exact_format') return BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT;
  if (raw === '@memory_vector_managed_scoped_format') return BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT;
  if (raw === '@memory_kv_managed') return BFCL_MEMORY_KV_MANAGED_PROMPT;
  if (raw === '@memory_kv_managed_search') return BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT;
  if (raw === '@memory_kv_managed_search_exact') return BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT;
  if (raw === '@memory_rec_sum_protocol') return BFCL_MEMORY_REC_SUM_PROTOCOL_PROMPT;
  if (raw === '@memory_rec_sum_ledger') return BFCL_MEMORY_REC_SUM_LEDGER_PROMPT;
  if (raw === '@memory_rec_sum_ledger_v2') return BFCL_MEMORY_REC_SUM_LEDGER_V2_PROMPT;
  if (raw === '@memory_rec_sum_ledger_v3') return BFCL_MEMORY_REC_SUM_LEDGER_V3_PROMPT;
  if (raw === '@memory_rec_sum_managed') return BFCL_MEMORY_REC_SUM_MANAGED_PROMPT;
  if (raw === '@memory_rec_sum_cortex_ledger') return BFCL_MEMORY_REC_SUM_CORTEX_LEDGER_PROMPT;
  return raw.trim() === '' ? null : raw;
}

export const BFCL_AGENTIC_INFERENCE_ERROR = 'Error during inference phase. '
  + 'Model did not output a list of model responses.';
export const BFCL_AGENTIC_NO_LAST_MESSAGE = 'Cannot find the last chat message that is not a function call.';

const SCENARIOS: readonly string[] = BFCL_MEMORY_SCENARIOS;
const SCENARIO_SET: ReadonlySet<string> = new Set(SCENARIOS);

type DecideStep = (step: unknown) => string[];
type RecordedCallEntry = Record<string, string | null>;
type RecordedStep = string | RecordedCallEntry[];

interface AgenticRunClient {
  call(request: AgenticCallRequest): Promise<unknown>;
  stats(): ToolCallStats;
}

interface AgenticCallRequest {
  messages: ToolCallMessage[];
  tools: Array<Record<string, unknown>>;
  maxTokens?: number;
  temperature?: number;
  toolChoice?: BfclToolChoice;
}

interface AgenticRunConfig {
  client: AgenticRunClient;
  scenarios: BfclMemoryScenario[] | null;
  limitPerScenario: number | null;
  systemPrompt: string | null;
  maxTokens: number | null;
  temperature: number | null;
  toolChoice: BfclToolChoice | null;
  replayReasoning: boolean;
  vectorPacking: boolean;
  kvPacking: boolean;
  recSumPacking: boolean;
  recSumCortexLedger: boolean;
  cortexAlgorithm: Partial<BfclCortexLedgerAlgorithm> | null;
  kvSearchValues: boolean;
  kvSearchRank: BfclKvSearchRank;
  lexicalRerank: BfclLexicalRerankMode | null;
  embed: BfclEmbedFn | null;
  maxStepsPerTurn: number;
}

interface NormalizedResponse {
  calls: unknown[];
  content: string | null;
  reasoningContent: string | null;
}

interface EpisodeOutcome {
  steps: RecordedStep[][];
  state: MemoryState;
  toolCalls: Record<string, number>;
  toolErrors: Record<string, number>;
}

const TOOL_ERROR_PREFIX = 'Error during execution';
const TOOL_ERROR_JSON_PREFIX = '{"error":';

function toolName(call: unknown): string {
  return isObject(call) && typeof call.name === 'string' ? call.name : '(unnamed)';
}

/**
 * Tally one executed tool step: every call counts once under its tool name
 * and results that start with the upstream `Error during execution` prefix
 * also count as a tool error for that name.
 */
function tallyToolCalls(
  calls: readonly unknown[],
  results: readonly string[],
  toolCalls: Record<string, number>,
  toolErrors: Record<string, number>,
): void {
  for (let at = 0; at < calls.length; at += 1) {
    const name = toolName(calls[at]);
    toolCalls[name] = (toolCalls[name] ?? 0) + 1;
    const result = results[at]!;
    if (result.startsWith(TOOL_ERROR_PREFIX) || result.startsWith(TOOL_ERROR_JSON_PREFIX)) {
      toolErrors[name] = (toolErrors[name] ?? 0) + 1;
    }
  }
}

function addCounts(target: Record<string, number>, source: Record<string, number>): void {
  for (const [name, count] of Object.entries(source)) {
    target[name] = (target[name] ?? 0) + count;
  }
}

interface Selection {
  tests: BfclAgenticRunItem[];
  prereqs: BfclAgenticRunItem[];
  scenarios: BfclMemoryScenario[];
}

function isScenario(value: unknown): value is BfclMemoryScenario {
  return typeof value === 'string' && SCENARIO_SET.has(value);
}

type MemoryState = string | BfclMemoryKvState | BfclMemoryVectorState;

const BACKEND_SET: ReadonlySet<string> = new Set(BFCL_AGENTIC_CATEGORIES);

function isBackend(value: unknown): value is BfclMemoryBackend {
  return typeof value === 'string' && BACKEND_SET.has(value);
}

function backendClassName(category: BfclMemoryBackend): string {
  if (category === 'memory_rec_sum') return 'MemoryAPI_rec_sum';
  return category === 'memory_kv' ? 'MemoryAPI_kv' : 'MemoryAPI_vector';
}

function isKvState(value: unknown): value is BfclMemoryKvState {
  return isObject(value) && isObject(value.core_memory) && isObject(value.archival_memory);
}

function copyKvState(state: BfclMemoryKvState): BfclMemoryKvState {
  const copyMap = (map: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(map)) out[key] = String(value);
    return out;
  };
  return {
    core_memory: copyMap(state.core_memory),
    archival_memory: copyMap(state.archival_memory),
  };
}

/** Deterministic JSON form of a key-value memory state for snapshot digests. */
function canonicalKvState(state: BfclMemoryKvState): string {
  const ordered = (map: Record<string, string>): Array<[string, string]> => (
    Object.keys(map).sort().map((key) => [key, map[key]!])
  );
  return JSON.stringify({
    archival_memory: ordered(state.archival_memory),
    core_memory: ordered(state.core_memory),
  });
}

function isVectorStoreState(value: unknown): value is BfclMemoryVectorStoreState {
  if (!isObject(value) || typeof value.next_id !== 'number' || !Array.isArray(value.store)) return false;
  return value.store.every((entry: unknown) => Array.isArray(entry) && entry.length === 2
    && typeof entry[0] === 'number' && typeof entry[1] === 'string');
}

function isVectorState(value: unknown): value is BfclMemoryVectorState {
  return isObject(value)
    && isVectorStoreState(value.core_memory)
    && isVectorStoreState(value.archival_memory);
}

/** Canonical JSON of a vector memory state for snapshot digests. */
function canonicalVectorState(state: BfclMemoryVectorState): string {
  const ordered = (store: BfclMemoryVectorStoreState): Record<string, unknown> => ({
    next_id: store.next_id,
    store: [...store.store].sort((left, right) => left[0] - right[0]),
  });
  return JSON.stringify({
    archival_memory: ordered(state.archival_memory),
    core_memory: ordered(state.core_memory),
  });
}

/** Upstream `VectorStore.export()` shape: `store` keyed by decimal id strings. */
function vectorStoreToWorld(store: BfclMemoryVectorStoreState): Record<string, unknown> {
  const entries: Record<string, string> = {};
  for (const [id, text] of store.store) entries[String(id)] = text;
  return { next_id: store.next_id, store: entries };
}

function vectorStateFromSnapshot(snapshot: BfclMemoryVectorSnapshot): BfclMemoryVectorState {
  const convert = (raw: { next_id: number; store: Record<string, string> }): BfclMemoryVectorStoreState => ({
    next_id: raw.next_id,
    store: Object.entries(raw.store)
      .map(([key, value]) => [Number(key), String(value)] as [number, string])
      .filter(([id]) => Number.isInteger(id))
      .sort((left, right) => left[0] - right[0]),
  });
  return {
    core_memory: convert(snapshot.core_memory),
    archival_memory: convert(snapshot.archival_memory),
  };
}

function initialMemoryState(category: BfclMemoryBackend): MemoryState {
  if (category === 'memory_rec_sum') return '';
  if (category === 'memory_kv') return { core_memory: {}, archival_memory: {} };
  return {
    core_memory: { next_id: 0, store: [] },
    archival_memory: { next_id: 0, store: [] },
  };
}

function worldMemoryState(category: BfclMemoryBackend, state: MemoryState): Record<string, unknown> {
  if (category === 'memory_rec_sum') return { memory: state };
  if (category === 'memory_kv') return { ...copyKvState(state as BfclMemoryKvState) };
  const vector = state as BfclMemoryVectorState;
  return {
    core_memory: vectorStoreToWorld(vector.core_memory),
    archival_memory: vectorStoreToWorld(vector.archival_memory),
  };
}

function readWorldMemoryState(category: BfclMemoryBackend, world: ReturnType<typeof createBfclWorld>): MemoryState {
  if (category === 'memory_vector') {
    const instance = world.instances[backendClassName(category)] as unknown as {
      _exportMemoryState(): BfclMemoryVectorSnapshot;
    };
    return vectorStateFromSnapshot(instance._exportMemoryState());
  }
  const state = world.state()[backendClassName(category)]!;
  return category === 'memory_rec_sum'
    ? (state as { memory: string }).memory
    : copyKvState(state as unknown as BfclMemoryKvState);
}

function snapshotDigest(category: BfclMemoryBackend, state: MemoryState): string {
  if (category === 'memory_rec_sum') return sha256(state as string);
  if (category === 'memory_kv') return sha256(canonicalKvState(state as BfclMemoryKvState));
  return sha256(canonicalVectorState(state as BfclMemoryVectorState));
}

function memoryCharacters(category: BfclMemoryBackend, state: MemoryState): number {
  if (category === 'memory_rec_sum') return [...(state as string)].length;
  if (category === 'memory_kv') {
    const kv = state as BfclMemoryKvState;
    let total = 0;
    for (const map of [kv.core_memory, kv.archival_memory]) {
      for (const [key, value] of Object.entries(map)) total += [...key].length + [...value].length;
    }
    return total;
  }
  const vector = state as BfclMemoryVectorState;
  let total = 0;
  for (const store of [vector.core_memory.store, vector.archival_memory.store]) {
    for (const [, text] of store) total += [...text].length;
  }
  return total;
}

function memoryEntries(category: BfclMemoryBackend, state: MemoryState): BfclAgenticMemoryEntries | null {
  if (category === 'memory_rec_sum') return null;
  if (category === 'memory_kv') {
    const kv = state as BfclMemoryKvState;
    return { core: Object.keys(kv.core_memory).length, archival: Object.keys(kv.archival_memory).length };
  }
  const vector = state as BfclMemoryVectorState;
  return { core: vector.core_memory.store.length, archival: vector.archival_memory.store.length };
}

function memoryPromptContent(category: BfclMemoryBackend, state: MemoryState): string {
  if (category === 'memory_rec_sum') {
    return state === '' ? BFCL_MEMORY_NO_CONTENT_MESSAGE : state as string;
  }
  if (category === 'memory_kv') return dumpBfclKvCoreMemory((state as BfclMemoryKvState).core_memory);
  return dumpBfclVectorCoreMemory((state as BfclMemoryVectorState).core_memory.store);
}

function isToolChoice(value: string): value is BfclToolChoice {
  return TOOL_CHOICES.some((choice) => choice === value);
}

function isToolCallClient(value: unknown): value is AgenticRunClient {
  return isObject(value)
    && typeof value.call === 'function'
    && typeof value.stats === 'function';
}

function isFunctionDoc(value: unknown): boolean {
  return isObject(value) && typeof value.name === 'string' && value.name !== '';
}

function validateMessages(turn: unknown, label: string): void {
  if (!Array.isArray(turn)) throw inputError(`${label} must be an array of messages`);
  const messages: unknown[] = turn;
  for (const message of messages) {
    if (!isObject(message) || typeof message.role !== 'string'
      || message.role.trim() === '' || typeof message.content !== 'string') {
      throw inputError(`${label} must contain { role, content } string messages`);
    }
  }
  if (messages.length === 0) throw inputError(`${label} must contain at least one message`);
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Upstream `add_memory_instruction_system_prompt` for one backend and state:
 * `MEMORY_BACKEND_INSTRUCTION_UNIFIED` for `memory_rec_sum` (empty string maps
 * to the no-content hint) and `MEMORY_BACKEND_INSTRUCTION_CORE_ARCHIVAL` with
 * the upstream indented core-memory dump for `memory_kv`.
 */
export function buildBfclMemorySystemPromptFor(
  category: unknown,
  scenario: unknown,
  state: unknown,
): string {
  if (!isBackend(category)) throw inputError(`unknown BFCL memory backend ${String(category)}`);
  if (!isScenario(scenario)) throw inputError(`unknown BFCL memory scenario ${String(scenario)}`);
  if (category === 'memory_rec_sum') {
    if (typeof state !== 'string') throw inputError('memoryContent must be a string');
  } else if (category === 'memory_kv') {
    if (!isKvState(state)) {
      throw inputError('memory_kv state must declare core_memory and archival_memory maps');
    }
  } else if (!isVectorState(state)) {
    throw inputError('memory_vector state must declare core_memory and archival_memory stores');
  }
  const template = category === 'memory_rec_sum'
    ? BFCL_MEMORY_INSTRUCTION_UNIFIED
    : BFCL_MEMORY_INSTRUCTION_CORE_ARCHIVAL;
  return template
    .replace('{scenario_setting}', BFCL_MEMORY_AGENT_SETTINGS[scenario])
    .replace('{memory_content}', memoryPromptContent(category, state as MemoryState));
}

/**
 * Upstream `MEMORY_BACKEND_INSTRUCTION_UNIFIED.format(...)` with the upstream
 * `_dump_core_memory_to_context()` fallback for an empty memory string.
 */
export function buildBfclMemorySystemPrompt(scenario: unknown, memoryContent: unknown): string {
  if (!isScenario(scenario)) throw inputError(`unknown BFCL memory scenario ${String(scenario)}`);
  if (typeof memoryContent !== 'string') throw inputError('memoryContent must be a string');
  return buildBfclMemorySystemPromptFor('memory_rec_sum', scenario, memoryContent);
}

function prepareQuestion(
  item: BfclAgenticRunItem,
  memoryPrompt: string,
  extraSystemPrompt: string | null,
): Array<Array<{ role: string; content: string }>> {
  const turns = item.question.map((turn) => turn.map((message) => ({ ...message })));
  if (!item.isPrereq) {
    turns[0]!.unshift({ role: 'system', content: BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT });
  }
  const systemPrompt = extraSystemPrompt === null
    ? memoryPrompt : `${extraSystemPrompt}\n\n${memoryPrompt}`;
  const first = turns[0]![0]!;
  if (first.role === 'system') {
    first.content = `${systemPrompt}\n\n${first.content}`;
  } else {
    turns[0]!.unshift({ role: 'system', content: systemPrompt });
  }
  return turns;
}

function isCallList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'string');
}

/**
 * Upstream `_evaluate_single_agentic_entry` for one scored entry.
 *
 * `input` carries `modelResultList` (must be a one-element list holding the
 * recorded model steps of the entry), `possibleAnswers` (array of answer
 * strings) and `decodeStep` (upstream `decode_execute`). Every step that is
 * not a non-empty call list becomes the candidate last non-function message;
 * the last candidate is checked by `evaluateBfclAgentic`. The failure shapes
 * mirror the upstream error dictionaries:
 * `agentic:inference_error`, `agentic:no_last_message` and
 * `agentic:answer_not_found`.
 */
export function evaluateBfclAgenticEntry(input: unknown): BfclAgenticEntryEvaluation {
  if (!isObject(input)) throw inputError('evaluateBfclAgenticEntry needs an input object');
  const rawDecode = input.decodeStep;
  if (typeof rawDecode !== 'function') throw inputError('decodeStep must be a function');
  const decodeStep = rawDecode as DecideStep;
  const possibleAnswers = input.possibleAnswers;
  if (!Array.isArray(possibleAnswers)
    || !possibleAnswers.every((answer: unknown) => typeof answer === 'string')) {
    throw inputError('possibleAnswers must be an array of strings');
  }
  const modelResultList = input.modelResultList;
  if (!Array.isArray(modelResultList) || modelResultList.length !== 1) {
    return {
      valid: false,
      errorType: 'agentic:inference_error',
      errors: [BFCL_AGENTIC_INFERENCE_ERROR],
      details: undefined,
    };
  }
  const rawSteps = modelResultList[0];
  if (!Array.isArray(rawSteps)) throw inputError('modelResultList[0] must be an array of steps');
  const steps: unknown[] = rawSteps;
  let lastMessage: unknown = null;
  for (const step of steps) {
    if (typeof step === 'string') {
      lastMessage = step;
      continue;
    }
    try {
      const decoded = decodeStep(step);
      if (!isCallList(decoded)) throw inputError('decodeStep must return an array of call strings');
      if (decoded.length === 0) lastMessage = step;
    } catch {
      lastMessage = step;
    }
  }
  if (lastMessage === null) {
    return {
      valid: false,
      errorType: 'agentic:no_last_message',
      errors: [BFCL_AGENTIC_NO_LAST_MESSAGE],
      details: undefined,
    };
  }
  const checked = evaluateBfclAgentic({
    modelResponse: lastMessage,
    possibleAnswers,
  });
  if (checked.valid) {
    return { valid: true, errorType: null, errors: [], details: undefined };
  }
  return {
    valid: false,
    errorType: checked.errorType,
    errors: checked.errors,
    details: checked.details,
  };
}

function validateOptions(options: Record<string, unknown>): AgenticRunConfig {
  const rawClient = options.client;
  if (!isToolCallClient(rawClient)) {
    throw inputError('runBfclAgenticArm needs a tool-call client with call and stats');
  }
  const rawScenarios = options.scenarios === undefined ? null : options.scenarios;
  let scenarios: BfclMemoryScenario[] | null = null;
  if (rawScenarios !== null) {
    if (!Array.isArray(rawScenarios) || rawScenarios.length === 0) {
      throw inputError('scenarios must be a non-empty array');
    }
    scenarios = [];
    for (const scenario of rawScenarios) {
      if (!isScenario(scenario)) throw inputError(`unknown BFCL memory scenario ${String(scenario)}`);
      if (!scenarios.includes(scenario)) scenarios.push(scenario);
    }
  }
  const rawLimit = options.limitPerScenario === undefined ? null : options.limitPerScenario;
  let limitPerScenario: number | null = null;
  if (rawLimit !== null) {
    if (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 1) {
      throw inputError('limitPerScenario must be a positive integer');
    }
    limitPerScenario = rawLimit;
  }
  const rawSystemPrompt = options.systemPrompt === undefined ? null : options.systemPrompt;
  let systemPrompt: string | null = null;
  if (rawSystemPrompt !== null) {
    if (typeof rawSystemPrompt !== 'string' || rawSystemPrompt === '') {
      throw inputError('systemPrompt must be a non-empty string');
    }
    systemPrompt = rawSystemPrompt;
  }
  const rawMaxTokens = options.maxTokens === undefined ? null : options.maxTokens;
  let maxTokens: number | null = null;
  if (rawMaxTokens !== null) {
    if (typeof rawMaxTokens !== 'number' || !Number.isInteger(rawMaxTokens) || rawMaxTokens < 1) {
      throw inputError('maxTokens must be a positive integer');
    }
    maxTokens = rawMaxTokens;
  }
  const rawTemperature = options.temperature === undefined ? null : options.temperature;
  let temperature: number | null = null;
  if (rawTemperature !== null) {
    if (typeof rawTemperature !== 'number' || !Number.isFinite(rawTemperature)
      || rawTemperature < 0 || rawTemperature > 2) {
      throw inputError('temperature must be a number in [0, 2]');
    }
    temperature = rawTemperature;
  }
  const rawToolChoice = options.toolChoice === undefined ? null : options.toolChoice;
  let toolChoice: BfclToolChoice | null = null;
  if (rawToolChoice !== null) {
    if (typeof rawToolChoice !== 'string' || !isToolChoice(rawToolChoice)) {
      throw inputError(`toolChoice must be one of ${TOOL_CHOICES.join(', ')}`);
    }
    toolChoice = rawToolChoice;
  }
  const rawReplay = options.replayReasoning === undefined ? false : options.replayReasoning;
  if (typeof rawReplay !== 'boolean') {
    throw inputError('replayReasoning must be a boolean');
  }
  const rawEmbed = options.embed === undefined ? null : options.embed;
  let embed: BfclEmbedFn | null = null;
  if (rawEmbed !== null) {
    if (typeof rawEmbed !== 'function') throw inputError('embed must be a function');
    embed = rawEmbed as BfclEmbedFn;
  }
  const rawVectorPacking = options.vectorPacking === undefined ? false : options.vectorPacking;
  if (typeof rawVectorPacking !== 'boolean') {
    throw inputError('vectorPacking must be a boolean');
  }
  const rawKvPacking = options.kvPacking === undefined ? false : options.kvPacking;
  if (typeof rawKvPacking !== 'boolean') {
    throw inputError('kvPacking must be a boolean');
  }
  const rawRecSumPacking = options.recSumPacking === undefined ? false : options.recSumPacking;
  if (typeof rawRecSumPacking !== 'boolean') {
    throw inputError('recSumPacking must be a boolean');
  }
  const rawRecSumCortexLedger = options.recSumCortexLedger === undefined ? false : options.recSumCortexLedger;
  if (typeof rawRecSumCortexLedger !== 'boolean') {
    throw inputError('recSumCortexLedger must be a boolean');
  }
  if (rawRecSumCortexLedger && rawRecSumPacking) {
    throw inputError('recSumCortexLedger and recSumPacking are mutually exclusive');
  }
  const rawCortexAlgorithm = options.cortexAlgorithm === undefined || options.cortexAlgorithm === null
    ? null : options.cortexAlgorithm;
  if (rawCortexAlgorithm !== null && !isObject(rawCortexAlgorithm)) {
    throw inputError('cortexAlgorithm must be an object or null');
  }
  const rawKvSearchValues = options.kvSearchValues === undefined ? false : options.kvSearchValues;
  if (typeof rawKvSearchValues !== 'boolean') {
    throw inputError('kvSearchValues must be a boolean');
  }
  const rawKvSearchRank = options.kvSearchRank === undefined ? 'key' : options.kvSearchRank;
  if (rawKvSearchRank !== 'key' && rawKvSearchRank !== 'value') {
    throw inputError('kvSearchRank must be key or value');
  }
  if (rawKvSearchRank === 'value' && !rawKvSearchValues) {
    throw inputError('kvSearchRank value requires kvSearchValues');
  }
  const rawLexicalRerank = options.lexicalRerank === undefined ? null : options.lexicalRerank;
  let lexicalRerank: BfclLexicalRerankMode | null = null;
  if (rawLexicalRerank !== null) {
    if (rawLexicalRerank === true) lexicalRerank = 'coverage';
    else if (rawLexicalRerank === false) lexicalRerank = null;
    else if (rawLexicalRerank === 'coverage' || rawLexicalRerank === 'bm25-rrf') lexicalRerank = rawLexicalRerank;
    else throw inputError('lexicalRerank must be a boolean, coverage or bm25-rrf');
  }
  let maxStepsPerTurn = BFCL_AGENTIC_MAX_STEPS;
  if (options.maxStepsPerTurn !== undefined) {
    const value = options.maxStepsPerTurn;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw inputError('maxStepsPerTurn must be a positive integer');
    }
    maxStepsPerTurn = value;
  }
  return {
    client: rawClient,
    scenarios,
    limitPerScenario,
    systemPrompt,
    maxTokens,
    temperature,
    toolChoice,
    replayReasoning: rawReplay,
    vectorPacking: rawVectorPacking,
    kvPacking: rawKvPacking,
    recSumPacking: rawRecSumPacking,
    recSumCortexLedger: rawRecSumCortexLedger,
    cortexAlgorithm: rawCortexAlgorithm as Partial<BfclCortexLedgerAlgorithm> | null,
    kvSearchValues: rawKvSearchValues,
    kvSearchRank: rawKvSearchRank,
    lexicalRerank,
    embed,
    maxStepsPerTurn,
  };
}

function validateItems(items: unknown): BfclAgenticRunItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw inputError('runBfclAgenticArm needs a non-empty items array');
  }
  const seen = new Set<string>();
  let category: BfclMemoryBackend | null = null;
  const entries: unknown[] = items;
  return entries.map((item) => {
    if (!isObject(item)) throw inputError('BFCL agentic item must be an object');
    const id = item.id;
    if (typeof id !== 'string' || id === '') {
      throw inputError('BFCL agentic item needs a non-empty id');
    }
    if (seen.has(id)) throw inputError(`duplicate BFCL agentic item id ${id}`);
    seen.add(id);
    if (!isBackend(item.category)) {
      throw inputError(`unknown BFCL agentic category ${String(item.category)}`);
    }
    if (category === null) category = item.category;
    else if (category !== item.category) {
      throw inputError('runBfclAgenticArm items must share one memory backend');
    }
    if (!isScenario(item.scenario)) {
      throw inputError(`unknown BFCL memory scenario ${String(item.scenario)}`);
    }
    const isPrereq = item.isPrereq;
    if (typeof isPrereq !== 'boolean') {
      throw inputError('BFCL agentic item needs a boolean isPrereq');
    }
    if (isPrereq && !id.includes('prereq')) {
      throw inputError('BFCL memory prereq item id must contain prereq');
    }
    const rawQuestion = item.question;
    if (!Array.isArray(rawQuestion) || rawQuestion.length === 0) {
      throw inputError('BFCL agentic item needs a non-empty question array');
    }
    const question: unknown[] = rawQuestion;
    question.forEach((turn, index) => validateMessages(turn, `BFCL agentic question turn ${index}`));
    if (!isPrereq && question.length !== 1) {
      throw inputError('BFCL agentic scored item must have exactly one question turn');
    }
    const rawInvolved = item.involvedClasses;
    const className = backendClassName(item.category);
    if (!Array.isArray(rawInvolved) || rawInvolved.length !== 1
      || rawInvolved[0] !== className) {
      throw inputError(`BFCL ${item.category} item must involve ${className}`);
    }
    const initialConfig = item.initialConfig;
    if (initialConfig !== undefined && !isObject(initialConfig)) {
      throw inputError('BFCL agentic initialConfig must be an object');
    }
    const rawFunctions = item.functions;
    if (!Array.isArray(rawFunctions) || rawFunctions.length === 0
      || !rawFunctions.every(isFunctionDoc)) {
      throw inputError('BFCL agentic item needs a non-empty functions array of tool documents');
    }
    const rawAnswers = item.possibleAnswers;
    if (!Array.isArray(rawAnswers)
      || !rawAnswers.every((answer: unknown) => typeof answer === 'string')) {
      throw inputError('BFCL agentic possibleAnswers must be an array of strings');
    }
    if (!isPrereq && rawAnswers.length === 0) {
      throw inputError('BFCL agentic scored item needs at least one possible answer');
    }
    return item as unknown as BfclAgenticRunItem;
  });
}

function selectItems(
  items: BfclAgenticRunItem[],
  scenarios: readonly BfclMemoryScenario[] | null,
  limitPerScenario: number | null,
): Selection {
  const available = new Set<BfclMemoryScenario>();
  for (const item of items) {
    if (!item.isPrereq) available.add(item.scenario);
  }
  const wanted = scenarios === null
    ? SCENARIOS.filter((scenario) => available.has(scenario as BfclMemoryScenario))
    : scenarios.filter((scenario) => available.has(scenario));
  if (wanted.length === 0) {
    throw inputError('no BFCL agentic items match the selected scenarios');
  }
  const counts = new Map<BfclMemoryScenario, number>();
  const tests: BfclAgenticRunItem[] = [];
  for (const item of items) {
    if (item.isPrereq || !wanted.includes(item.scenario)) continue;
    const count = counts.get(item.scenario) ?? 0;
    if (limitPerScenario !== null && count >= limitPerScenario) continue;
    counts.set(item.scenario, count + 1);
    tests.push(item);
  }
  const active: BfclMemoryScenario[] = [];
  for (const item of tests) {
    if (!active.includes(item.scenario)) active.push(item.scenario);
  }
  const prereqs = items.filter(
    (item) => item.isPrereq && active.includes(item.scenario),
  );
  return { tests, prereqs, scenarios: active };
}

function failureResult(error: unknown): BfclAgenticEntryEvaluation {
  return {
    valid: false,
    errorType: error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code : 'tool_call:request_error',
    errors: [error instanceof Error ? error.message : String(error)],
    details: undefined,
  };
}

function normalizeResponse(response: unknown): NormalizedResponse {
  const calls: unknown[] = isObject(response) && Array.isArray(response.calls) ? response.calls : [];
  const content = isObject(response) && typeof response.content === 'string' ? response.content : null;
  let reasoningContent: string | null = null;
  if (isObject(response)) {
    if (typeof response.reasoningContent === 'string') reasoningContent = response.reasoningContent;
    else if (typeof response.reasoning_content === 'string') reasoningContent = response.reasoning_content;
  }
  return { calls, content, reasoningContent };
}

function callId(call: unknown, index: number): string {
  return isObject(call) && typeof call.id === 'string' && call.id !== ''
    ? call.id : `call_${index + 1}`;
}

function recordedStep(calls: readonly unknown[], content: string | null): RecordedStep {
  if (calls.length === 0) return content ?? '';
  return calls.map((call) => {
    const name = isObject(call) && typeof call.name === 'string' ? call.name : '';
    const argumentText = toolCallArgumentText(call);
    return { [name]: typeof argumentText === 'string' ? argumentText : null };
  });
}

function assistantMessage(
  calls: readonly unknown[],
  content: string | null,
  reasoningContent: string | null,
  replayReasoning: boolean,
): ToolCallMessage {
  const message: ToolCallMessage = calls.length === 0
    ? { role: 'assistant', content: content ?? '' }
    : {
      role: 'assistant',
      content: content ?? '',
      tool_calls: calls.map((call, index) => ({
        id: callId(call, index),
        type: 'function',
        function: {
          name: isObject(call) && typeof call.name === 'string' ? call.name : '',
          arguments: toolCallArgumentText(call) ?? '{}',
        },
      })),
    };
  // Off by default: DeepSeek reasoner (and OpenAI-compatible reasoning
  // models) must not receive earlier reasoning traces back, and keeping them
  // inflated a 395-request run to 11.65M prompt tokens. `replayReasoning`
  // re-enables the replay as an explicit harness ablation for models whose
  // tool-call protocol expects the trace back.
  if (replayReasoning && reasoningContent !== null) message.reasoning_content = reasoningContent;
  return message;
}

function executionErrorText(error: unknown): string {
  return `Error during execution: ${error instanceof Error ? error.message : String(error)}`;
}

/** Compact one host-managed rec-sum transcript through the arm's chat client. */
async function compactRecSumMemory(
  client: AgenticRunClient,
  text: string,
  targetChars: number,
): Promise<string> {
  const response = await client.call({
    messages: [{ role: 'user', content: buildBfclRecSumCompactPrompt(text, targetChars) }],
    tools: [],
    maxTokens: 4096,
    temperature: 0,
  });
  const content = normalizeResponse(response).content;
  if (content === null) throw new Error('rec-sum compactor returned no content');
  return content;
}

async function runEpisode(
  item: BfclAgenticRunItem,
  config: AgenticRunConfig,
  state: MemoryState,
  category: BfclMemoryBackend,
): Promise<EpisodeOutcome> {
  const functions: Array<Record<string, unknown>> = [...item.functions];
  const world = createBfclWorld({
    involvedClasses: item.involvedClasses,
    initialConfig: {
      ...(item.initialConfig ?? {}),
      [backendClassName(category)]: worldMemoryState(category, state),
    },
    longContext: false,
    ...(config.embed === null ? {} : { services: { embed: config.embed } }),
  });
  const prompt = buildBfclMemorySystemPromptFor(category, item.scenario, state);
  const turns = prepareQuestion(item, prompt, config.systemPrompt);
  const packer = config.vectorPacking && category === 'memory_vector'
    ? createBfclManagedArchivalPacker({
        store: world.instances['MemoryAPI_vector'] as unknown as BfclManagedArchivalStore,
        entries: (state as BfclMemoryVectorState).archival_memory.store,
      })
    : null;
  const kvPacker = config.kvPacking && category === 'memory_kv'
    ? createBfclManagedKvPacker({
        store: world.instances['MemoryAPI_kv'] as unknown as BfclManagedKvStore,
      })
    : null;
  const recSumWriter = config.recSumPacking && category === 'memory_rec_sum'
    ? createBfclManagedRecSumWriter({
        store: world.instances['MemoryAPI_rec_sum'] as unknown as BfclManagedRecSumStore,
        compact: (text, targetChars) => compactRecSumMemory(config.client, text, targetChars),
      })
    : null;
  const recSumLedger = config.recSumCortexLedger && category === 'memory_rec_sum'
    ? createBfclCortexRecSumLedger({
        store: world.instances['MemoryAPI_rec_sum'] as unknown as BfclManagedRecSumStore,
        ...(config.cortexAlgorithm === null ? {} : { algorithm: config.cortexAlgorithm }),
      })
    : null;
  const kvSearch = config.kvSearchValues && category === 'memory_kv'
    ? createBfclKvSearchValues({
        store: world.instances['MemoryAPI_kv'] as unknown as BfclKvSearchStore,
        rank: config.kvSearchRank,
      })
    : null;
  const reranker = config.lexicalRerank !== null && category === 'memory_vector'
    ? createBfclLexicalReranker({
        store: world.instances['MemoryAPI_vector'] as unknown as BfclVectorRetrieveStore,
        mode: config.lexicalRerank,
      })
    : null;
  const messages: ToolCallMessage[] = [];
  const requestBase: { maxTokens?: number; temperature?: number; toolChoice?: BfclToolChoice } = {};
  if (config.maxTokens !== null) requestBase.maxTokens = config.maxTokens;
  if (config.temperature !== null) requestBase.temperature = config.temperature;
  if (config.toolChoice !== null) requestBase.toolChoice = config.toolChoice;
  const stepsByTurn: RecordedStep[][] = [];
  const toolCalls: Record<string, number> = {};
  const toolErrors: Record<string, number> = {};
  let forceQuit = false;
  for (const turnMessages of turns) {
    if (recSumWriter !== null) {
      for (const message of turnMessages) {
        if (message.role === 'user') await recSumWriter.absorb(message.content);
      }
    }
    if (recSumLedger !== null) {
      for (const message of turnMessages) {
        if (message.role === 'user') recSumLedger.absorb(message.content, 'user');
      }
    }
    messages.push(...turnMessages as ToolCallMessage[]);
    const steps: RecordedStep[] = [];
    let count = 0;
    let leakRetries = 0;
    for (;;) {
      const { calls, content, reasoningContent } = normalizeResponse(
        await config.client.call({ ...requestBase, messages: [...messages], tools: functions }),
      );
      const step = recordedStep(calls, content);
      steps.push(step);
      messages.push(assistantMessage(calls, content, reasoningContent, config.replayReasoning));
      if (recSumLedger !== null && content !== null) recSumLedger.absorb(content, 'assistant');
      if (calls.length === 0 && leakRetries < 1 && content !== null && looksLikeToolCallLeak(content)) {
        leakRetries += 1;
        count += 1;
        messages.push({
          role: 'user',
          content: 'That message was a raw tool-call payload, not an answer. Reply now with your '
            + "final answer in the required {'answer': ..., 'context': ...} format.",
        });
        if (count > config.maxStepsPerTurn) {
          forceQuit = true;
          break;
        }
        continue;
      }
      let callStrings: string[];
      try {
        callStrings = decodeBfclModelStep(step);
      } catch {
        calls.forEach((call, index) => {
          messages.push({
            role: 'tool',
            tool_call_id: callId(call, index),
            content: 'Error during execution: invalid function call arguments',
          });
        });
        break;
      }
      const results: string[] = [];
      for (const callString of callStrings) {
        let intercepted: string | null = recSumWriter === null ? null : recSumWriter.handle(callString);
        if (intercepted === null && recSumLedger !== null) intercepted = recSumLedger.handle(callString);
        if (intercepted === null && packer !== null) {
          try {
            intercepted = await packer.handle(callString);
          } catch (error) {
            intercepted = executionErrorText(error);
          }
        }
        if (intercepted === null && (kvPacker !== null || kvSearch !== null)) {
          try {
            if (kvPacker !== null) intercepted = kvPacker.handle(callString);
            if (intercepted === null && kvSearch !== null) intercepted = kvSearch.handle(callString);
          } catch (error) {
            intercepted = executionErrorText(error);
          }
        }
        if (intercepted === null && reranker !== null) {
          try {
            intercepted = await reranker.handle(callString);
          } catch (error) {
            intercepted = executionErrorText(error);
          }
        }
        if (intercepted !== null) {
          results.push(intercepted);
          continue;
        }
        const [single] = await world.executeAsync([callString]);
        results.push(single!);
      }
      tallyToolCalls(calls, results, toolCalls, toolErrors);
      for (let at = 0; at < results.length; at += 1) {
        messages.push({ role: 'tool', tool_call_id: callId(calls[at], at), content: results[at]! });
      }
      count += 1;
      if (count > config.maxStepsPerTurn) {
        forceQuit = true;
        break;
      }
    }
    stepsByTurn.push(steps);
    if (forceQuit) break;
  }
  return { steps: stepsByTurn, state: readWorldMemoryState(category, world), toolCalls, toolErrors };
}

/**
 * Run one provider-agnostic BFCL v4 agentic `memory_rec_sum` arm.
 *
 * `options.client` exposes `call({ messages, tools })` and `stats()`;
 * `options.items` holds prerequisite and scored entries in the dataset shape
 * (tool documents resolved from `multi_turn_func_doc/memory_rec_sum.json`).
 * Returns a frozen report `{ schema, status, selected, attempted, passed,
 * failed, notRun, accuracy, coverage, categories, prereq, failures,
 * budgetError, systemPromptHash, toolChoice, client }`. `selected`,
 * `attempted`, `passed`, `failed`, `notRun` and `coverage` count scored
 * entries; prerequisites are reported separately with per-scenario snapshot
 * digests.
 */
export async function runBfclAgenticArm(options: unknown): Promise<BfclAgenticArmReport> {
  if (!isObject(options)) throw inputError('runBfclAgenticArm needs an options object');
  const config = validateOptions(options);
  const items = validateItems(options.items);
  const category = items[0]!.category;
  const emptyState = initialMemoryState(category);
  const selection = selectItems(items, config.scenarios, config.limitPerScenario);
  const tests = selection.tests;
  const prereqs = selection.prereqs;

  const snapshots = new Map<BfclMemoryScenario, MemoryState>();
  const unusable = new Set<BfclMemoryScenario>();
  const prereqStats: BfclAgenticPrereqStats = {
    total: prereqs.length,
    attempted: 0,
    completed: 0,
    failed: 0,
    notRun: 0,
    errorsByType: {},
    scenarios: {},
  };
  for (const scenario of selection.scenarios) {
    const scenarioStats: BfclAgenticScenarioPrereqStats = {
      total: prereqs.filter((item) => item.scenario === scenario).length,
      completed: 0,
      failed: 0,
      notRun: 0,
      snapshotDigest: snapshotDigest(category, emptyState),
      memoryCharacters: 0,
      memoryEntries: null,
      toolCalls: {},
      toolErrors: {},
    };
    prereqStats.scenarios[scenario] = scenarioStats;
  }

  let status: 'completed' | 'budget-exhausted' = 'completed';
  let budgetError: string | null = null;
  let aborted = false;
  const failures: BfclAgenticFailure[] = [];

  const isBudget = (error: unknown): boolean => (
    error instanceof Error && 'code' in error && error.code === API_SKILL_ERRORS.BUDGET
  );

  for (const item of prereqs) {
    const scenarioStats = prereqStats.scenarios[item.scenario]!;
    if (aborted) {
      prereqStats.notRun += 1;
      scenarioStats.notRun += 1;
      continue;
    }
    const initialMemory = item.id.endsWith('-0')
      ? emptyState : (snapshots.get(item.scenario) ?? emptyState);
    try {
      const outcome = await runEpisode(item, config, initialMemory, category);
      snapshots.set(item.scenario, outcome.state);
      addCounts(scenarioStats.toolCalls, outcome.toolCalls);
      addCounts(scenarioStats.toolErrors, outcome.toolErrors);
      prereqStats.attempted += 1;
      prereqStats.completed += 1;
      scenarioStats.completed += 1;
    } catch (error) {
      if (isBudget(error)) {
        status = 'budget-exhausted';
        budgetError = (error as Error).message;
        aborted = true;
        prereqStats.notRun += 1;
        scenarioStats.notRun += 1;
        continue;
      }
      const result = failureResult(error);
      const errorType = result.errorType!;
      prereqStats.attempted += 1;
      prereqStats.failed += 1;
      scenarioStats.failed += 1;
      prereqStats.errorsByType[errorType] = (prereqStats.errorsByType[errorType] ?? 0) + 1;
      unusable.add(item.scenario);
      failures.push({
        id: item.id, category: item.category, scenario: item.scenario,
        errorType, errors: result.errors, details: result.details,
      });
    }
  }
  for (const scenario of selection.scenarios) {
    const snapshot = snapshots.get(scenario) ?? emptyState;
    prereqStats.scenarios[scenario]!.snapshotDigest = snapshotDigest(category, snapshot);
    prereqStats.scenarios[scenario]!.memoryCharacters = memoryCharacters(category, snapshot);
    prereqStats.scenarios[scenario]!.memoryEntries = memoryEntries(category, snapshot);
  }

  const categoryStats: Record<string, BfclCategoryRunStats> = {
    [category]: {
      total: tests.length,
      attempted: 0,
      passed: 0,
      failed: 0,
      notRun: 0,
      accuracy: null,
      errorsByType: {},
    },
  };
  const stats = categoryStats[category]!;
  let attempted = 0;
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  const scenarioStats: Record<string, BfclAgenticScenarioStats> = {};
  for (const scenario of selection.scenarios) {
    scenarioStats[scenario] = {
      total: tests.filter((item) => item.scenario === scenario).length,
      attempted: 0,
      passed: 0,
      failed: 0,
      notRun: 0,
      accuracy: null,
      errorsByType: {},
    };
  }

  for (const item of tests) {
    const scenarioStat = scenarioStats[item.scenario]!;
    if (aborted || unusable.has(item.scenario)) {
      notRun += 1;
      stats.notRun += 1;
      scenarioStat.notRun += 1;
      continue;
    }
    let result: BfclAgenticEntryEvaluation;
    try {
      const outcome = await runEpisode(
        item, config, snapshots.get(item.scenario) ?? emptyState, category,
      );
      result = evaluateBfclAgenticEntry({
        modelResultList: [outcome.steps[0]!],
        possibleAnswers: item.possibleAnswers,
        decodeStep: decodeBfclModelStep,
      });
    } catch (error) {
      if (isBudget(error)) {
        status = 'budget-exhausted';
        budgetError = (error as Error).message;
        aborted = true;
        notRun += 1;
        stats.notRun += 1;
        scenarioStat.notRun += 1;
        continue;
      }
      result = failureResult(error);
    }
    attempted += 1;
    stats.attempted += 1;
    scenarioStat.attempted += 1;
    if (result.valid) {
      passed += 1;
      stats.passed += 1;
      scenarioStat.passed += 1;
    } else {
      failed += 1;
      stats.failed += 1;
      scenarioStat.failed += 1;
      const errorType = result.errorType!;
      stats.errorsByType[errorType] = (stats.errorsByType[errorType] ?? 0) + 1;
      scenarioStat.errorsByType[errorType] = (scenarioStat.errorsByType[errorType] ?? 0) + 1;
      failures.push({
        id: item.id, category: item.category, scenario: item.scenario,
        errorType, errors: result.errors, details: result.details,
      });
    }
  }
  stats.accuracy = stats.attempted === 0 ? null : stats.passed / stats.attempted;
  for (const scenario of selection.scenarios) {
    const scenarioStat = scenarioStats[scenario]!;
    scenarioStat.accuracy = scenarioStat.attempted === 0
      ? null : scenarioStat.passed / scenarioStat.attempted;
  }

  return deepFreeze({
    schema: BFCL_AGENTIC_RUN_SCHEMA,
    status,
    selected: tests.length,
    attempted,
    passed,
    failed,
    notRun,
    accuracy: attempted === 0 ? null : passed / attempted,
    coverage: attempted / tests.length,
    categories: categoryStats,
    scenarios: scenarioStats,
    prereq: prereqStats,
    failures,
    budgetError,
    systemPromptHash: config.systemPrompt === null ? null : sha256(config.systemPrompt),
    toolChoice: config.toolChoice,
    client: config.client.stats(),
  });
}
