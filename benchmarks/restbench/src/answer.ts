// RESTBench final-answer episodes: one model turn proposes either a catalog
// API call or the final answer. Calls go through an injected executor, every
// observation is bounded before it re-enters the prompt, and the loop owns a
// hard step budget. Request and token budgets stay with the chat client, and
// credentials stay with the executor — never in model-visible arguments.

import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, ApiSkillError, extractJsonObject, plannerCatalogView } = __skills;
type ApiSkillError = __skills.ApiSkillError;
type ChatMessage = __skills.ChatMessage;

import type {
  CatalogObservation, CatalogHttpExecutor, AnswerEpisodeStep, AnswerEpisodeRecord,
} from './types.js';
import {
  inputError, isObject, deepFreeze, mapTemplateParams, buildEndpointUrl, normalizeHttpHeaders,
  positiveIntOption,
} from './support.js';

export const API_SKILL_ANSWER_SCHEMA = 'operon.apiskill.answer/v1';
export const ANSWER_DEFAULTS = Object.freeze({
  maxSteps: 8,
  maxObservationChars: 4000,
});
export const CATALOG_HTTP_EXECUTOR_DEFAULTS = Object.freeze({
  timeoutMs: 15000,
  maxResponseBytes: 65536,
});

export const RESTBENCH_ANSWER_PROMPT = 'You are an API-using agent answering a question about a web service. '
  + 'Reply with one JSON object only, either an API call '
  + '{"action":"call","operationId":"<catalog operationId>","arguments":{"path":{...},"query":{...},"body":...}} '
  + 'or the final answer {"action":"answer","answer":<any JSON value>}. '
  + 'Copy every operationId verbatim from catalog.operations[].operationId; send one action per reply; '
  + 'path arguments fill the {name} placeholders of pathTemplate; query arguments are flat scalars. '
  + 'After a call you receive an observation with the response status and body. '
  + 'Base the answer only on observed responses and the instruction: never invent ids, titles or counts. '
  + 'Use the fewest calls that answer the instruction and reply with the answer as soon as it is known.';

const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
const CALL_ARGUMENT_KEYS = new Set(['path', 'query', 'body']);
const INVALID_ACTION_MESSAGE = 'reply with one JSON object: either {"action":"call","operationId":"..."} '
  + 'or {"action":"answer","answer":...}';

function scalarText(value: unknown, label: string): string {
  if (typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) {
    return String(value);
  }
  throw inputError(`${label} must be a string, finite number or boolean`);
}

function normalizeQuery(raw: unknown, label: string): Record<string, string> {
  if (raw === undefined) return {};
  if (!isObject(raw)) throw inputError(`${label} must be an object`);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (name === '') throw inputError(`${label} names must be non-empty strings`);
    out[name] = scalarText(value, `${label} value ${name}`);
  }
  return out;
}

function buildPath(template: string, rawPath: unknown): string {
  let pathArgs: Record<string, unknown> = {};
  if (rawPath !== undefined) {
    if (!isObject(rawPath)) throw inputError('path arguments must be an object');
    pathArgs = rawPath;
  }
  const used = new Set<string>();
  const path = mapTemplateParams(template, (name) => {
    used.add(name);
    if (!hasOwn(pathArgs, name)) throw inputError(`missing path parameter ${name}`);
    return encodeURIComponent(scalarText(pathArgs[name], `path parameter ${name}`));
  });
  for (const name of Object.keys(pathArgs)) {
    if (!used.has(name)) throw inputError(`unknown path parameter ${name}`);
  }
  return path;
}

function buildQuery(defaultQuery: Record<string, string>, rawQuery: unknown): string {
  const callQuery = normalizeQuery(rawQuery, 'query arguments');
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries({ ...defaultQuery, ...callQuery })) {
    params.append(name, value);
  }
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

function transportFailure(aborted: boolean, timeoutMs: number): ApiSkillError {
  if (aborted) {
    return new ApiSkillError(API_SKILL_ERRORS.EGRESS_TIMEOUT, `API call timed out after ${timeoutMs}ms`);
  }
  return new ApiSkillError(API_SKILL_ERRORS.EGRESS_TRANSPORT, 'API call transport failed');
}

async function readBoundedText(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (response.body === null) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value!.buffer, value!.byteOffset, value!.byteLength);
    if (size + chunk.length > maxBytes) {
      chunks.push(chunk.subarray(0, maxBytes - size));
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(chunk);
    size += chunk.length;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

function parseResponseBody(text: string): unknown {
  if (text.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return text;
  }
}

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

function isFetchImpl(value: unknown): value is FetchImpl {
  return typeof value === 'function';
}

/**
 * Build an executor that calls a catalog operation over HTTP. Required:
 * `catalog`, `baseUrl`. Optional: `headers` (static request headers),
 * `defaultQuery` (merged under per-call query arguments), `timeoutMs`,
 * `maxResponseBytes`, `fetchImpl`. Credentials belong in `headers` /
 * `defaultQuery`, never in model arguments; error messages never echo the URL.
 */
export function createCatalogHttpExecutor(options: unknown = {}): CatalogHttpExecutor {
  if (!isObject(options)) throw inputError('createCatalogHttpExecutor needs an options object');
  const catalog = options.catalog;
  if (!isObject(catalog)) throw inputError('createCatalogHttpExecutor needs an API catalog');
  const operationsValue = catalog.operations;
  if (!Array.isArray(operationsValue)) {
    throw inputError('createCatalogHttpExecutor needs an API catalog');
  }
  const rawBaseUrl = options.baseUrl;
  if (typeof rawBaseUrl !== 'string' || rawBaseUrl.trim() === '') {
    throw inputError('baseUrl must be a non-empty string');
  }
  const baseUrl = rawBaseUrl.trim();
  buildEndpointUrl(baseUrl, '/');
  const headers = normalizeHttpHeaders(options.headers);
  const timeoutValue = options.timeoutMs === undefined
    ? CATALOG_HTTP_EXECUTOR_DEFAULTS.timeoutMs : options.timeoutMs;
  if (typeof timeoutValue !== 'number') throw inputError('timeoutMs must be a positive integer');
  const timeoutMs = positiveIntOption(timeoutValue, 'timeoutMs');
  const maxResponseBytesValue = options.maxResponseBytes === undefined
    ? CATALOG_HTTP_EXECUTOR_DEFAULTS.maxResponseBytes : options.maxResponseBytes;
  const maxResponseBytes = positiveIntOption(maxResponseBytesValue, 'maxResponseBytes');
  const defaultQuery = normalizeQuery(options.defaultQuery, 'defaultQuery');
  const fetchValue = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (!isFetchImpl(fetchValue)) throw inputError('fetchImpl must be a function');
  const fetchImpl = fetchValue;
  const catalogOperations: unknown[] = operationsValue;

  const operations = new Map<string, Record<string, unknown>>();
  for (const operation of catalogOperations) {
    if (isObject(operation) && typeof operation.operationId === 'string' && operation.operationId !== '') {
      operations.set(operation.operationId, operation);
    }
  }

  async function execute(operationId: unknown, args?: unknown): Promise<CatalogObservation> {
    if (typeof operationId !== 'string' || operationId === '') {
      throw inputError('execute needs an operationId');
    }
    const operation = operations.get(operationId);
    if (operation === undefined) throw inputError(`unknown operationId ${operationId}`);
    let callArgs: Record<string, unknown> = {};
    if (args !== undefined) {
      if (!isObject(args)) throw inputError('call arguments must be an object');
      callArgs = args;
    }
    for (const key of Object.keys(callArgs)) {
      if (!CALL_ARGUMENT_KEYS.has(key)) throw inputError(`unsupported argument section ${key}`);
    }
    const method = typeof operation.method === 'string' ? operation.method.toUpperCase() : '';
    const template = typeof operation.pathTemplate === 'string' ? operation.pathTemplate : '';
    if (method === '' || !template.startsWith('/')) {
      throw inputError(`operation ${operationId} needs a method and a path template`);
    }
    const path = buildPath(template, callArgs.path);
    const query = buildQuery(defaultQuery, callArgs.query);
    const body = callArgs.body;
    if (body !== undefined && (method === 'GET' || method === 'HEAD')) {
      throw inputError(`${method} call cannot carry a body`);
    }
    let payload: string | undefined;
    if (body !== undefined) {
      try {
        payload = JSON.stringify(body);
      } catch {
        throw inputError('call body must be JSON-serializable');
      }
      if (payload === undefined) throw inputError('call body must be JSON-serializable');
    }
    const requestHeaders: Record<string, string> = { ...headers };
    if (payload !== undefined && requestHeaders['content-type'] === undefined) {
      requestHeaders['content-type'] = 'application/json';
    }
    const url = `${buildEndpointUrl(baseUrl, path)}${query}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method,
          headers: requestHeaders,
          ...(payload === undefined ? {} : { body: payload }),
          signal: controller.signal,
        });
      } catch {
        throw transportFailure(controller.signal.aborted, timeoutMs);
      }
      let read: { text: string; truncated: boolean };
      try {
        read = await readBoundedText(response, maxResponseBytes);
      } catch {
        throw transportFailure(controller.signal.aborted, timeoutMs);
      }
      const observation: CatalogObservation = {
        ok: Math.trunc(response.status / 100) === 2,
        status: response.status,
        body: parseResponseBody(read.text),
        ...(read.truncated ? { truncated: true } : {}),
      };
      return Object.freeze(observation);
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({ execute });
}

type EncodedObservation =
  | { error: { code: string; message: string } }
  | { observation: unknown; truncated: true }
  | { observation: unknown };

function encodeObservation(observation: unknown, maxChars: number): EncodedObservation {
  let text: string | undefined;
  try {
    text = JSON.stringify(observation);
  } catch {
    text = undefined;
  }
  if (text === undefined) {
    return { error: { code: API_SKILL_ERRORS.INPUT, message: 'observation is not JSON-serializable' } };
  }
  if (text.length > maxChars) return { observation: text.slice(0, maxChars), truncated: true };
  return { observation };
}

interface AnswerChatResult {
  content: string | Record<string, unknown>;
}

interface AnswerChatClient {
  chat(messages: ChatMessage[], options: { maxTokens?: number }): Promise<AnswerChatResult>;
}

function isAnswerChatClient(value: unknown): value is AnswerChatClient {
  return isObject(value) && typeof value.chat === 'function';
}

type AnswerExecute = (operationId: string, args: Record<string, unknown>) => unknown;

function isAnswerExecute(value: unknown): value is AnswerExecute {
  return typeof value === 'function';
}

function caughtCode(error: unknown): unknown {
  if (error !== null && (typeof error === 'object' || typeof error === 'function') && 'code' in error) {
    return error.code;
  }
  return undefined;
}

function caughtMessage(error: unknown): unknown {
  if (error !== null && (typeof error === 'object' || typeof error === 'function') && 'message' in error) {
    return error.message;
  }
  return undefined;
}

/**
 * Run one RESTBench-style answer episode: the model proposes catalog calls or
 * a final answer until it answers, the step budget ends, or the chat client
 * throws (for example on budget exhaustion). Required: `client` (chat client),
 * `catalog`, `task` (`{ id?, instruction }`), `execute(operationId, args)`.
 * Optional: `maxSteps`, `maxObservationChars`, `maxTokens`.
 */
export async function runRestBenchAnswerEpisode(options: unknown = {}): Promise<AnswerEpisodeRecord> {
  if (!isObject(options)) throw inputError('runRestBenchAnswerEpisode needs an options object');
  const client = options.client;
  if (!isAnswerChatClient(client)) {
    throw inputError('answer episode needs a chat client');
  }
  const catalog = options.catalog;
  if (!isObject(catalog)) throw inputError('answer episode needs an API catalog');
  const operationsValue = catalog.operations;
  if (!Array.isArray(operationsValue)) {
    throw inputError('answer episode needs an API catalog');
  }
  const task = options.task;
  if (!isObject(task) || typeof task.instruction !== 'string' || task.instruction.trim() === '') {
    throw inputError('answer episode needs a task with a non-empty instruction');
  }
  const execute = options.execute;
  if (!isAnswerExecute(execute)) throw inputError('answer episode needs an execute function');
  const maxSteps = positiveIntOption(
    options.maxSteps === undefined ? ANSWER_DEFAULTS.maxSteps : options.maxSteps, 'maxSteps',
  );
  const maxObservationChars = positiveIntOption(
    options.maxObservationChars === undefined
      ? ANSWER_DEFAULTS.maxObservationChars : options.maxObservationChars,
    'maxObservationChars',
  );
  const maxTokens = options.maxTokens === undefined
    ? undefined : positiveIntOption(options.maxTokens, 'maxTokens');
  const catalogOperations: unknown[] = operationsValue;
  const knownIds = new Set<string>();
  for (const operation of catalogOperations) {
    if (isObject(operation) && typeof operation.operationId === 'string' && operation.operationId !== '') {
      knownIds.add(operation.operationId);
    }
  }
  const messages: ChatMessage[] = [
    { role: 'system', content: RESTBENCH_ANSWER_PROMPT },
    {
      role: 'user',
      content: JSON.stringify({
        instruction: task.instruction, catalog: plannerCatalogView(catalog), maxSteps,
      }),
    },
  ];
  const history: AnswerEpisodeStep[] = [];
  let modelCalls = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let invalidActions = 0;
  let answer: unknown = null;
  let stopReason: 'answer' | 'max-steps' = 'max-steps';
  const chatOptions: { maxTokens?: number } = maxTokens === undefined ? {} : { maxTokens };
  const rejectAction = (step: number, message: string): void => {
    invalidActions += 1;
    history.push({ step, action: 'invalid' });
    messages.push({ role: 'user', content: JSON.stringify({ step, error: message }) });
  };

  for (let step = 1; step <= maxSteps; step += 1) {
    const response = await client.chat(messages, chatOptions);
    modelCalls += 1;
    const rawContent = response.content;
    const assistantText = typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent);
    messages.push({ role: 'assistant', content: assistantText });
    let action: unknown = null;
    try {
      action = extractJsonObject(rawContent);
    } catch {
      action = null;
    }
    if (!isObject(action)) {
      rejectAction(step, INVALID_ACTION_MESSAGE);
      continue;
    }
    if (action.action === 'answer' && hasOwn(action, 'answer')) {
      answer = action.answer;
      stopReason = 'answer';
      history.push({ step, action: 'answer' });
      break;
    }
    if (action.action === 'call') {
      const operationId = action.operationId;
      const args = action.arguments === undefined ? {} : action.arguments;
      if (typeof operationId !== 'string' || !knownIds.has(operationId)) {
        rejectAction(step, 'unknown operationId: copy catalog.operations[].operationId verbatim');
        continue;
      }
      if (!isObject(args)) {
        rejectAction(step, 'arguments must be an object');
        continue;
      }
      toolCalls += 1;
      let errorCode: string | null = null;
      let encoded: EncodedObservation;
      try {
        const raw: unknown = await execute(operationId, args);
        encoded = encodeObservation(raw === undefined ? null : raw, maxObservationChars);
      } catch (error) {
        toolErrors += 1;
        const rawCode = caughtCode(error);
        errorCode = typeof rawCode === 'string' ? rawCode : API_SKILL_ERRORS.INPUT;
        const messageValue = caughtMessage(error) ?? error;
        encoded = { error: { code: errorCode, message: String(messageValue).slice(0, 300) } };
      }
      history.push({ step, action: 'call', operationId, errorCode });
      messages.push({ role: 'user', content: JSON.stringify({ step, ...encoded }) });
      continue;
    }
    rejectAction(step, INVALID_ACTION_MESSAGE);
  }

  return deepFreeze<AnswerEpisodeRecord>({
    schema: API_SKILL_ANSWER_SCHEMA,
    taskId: task.id === undefined || task.id === null ? null : String(task.id),
    answered: stopReason === 'answer',
    answer,
    stopReason,
    steps: history,
    modelCalls,
    toolCalls,
    toolErrors,
    invalidActions,
  });
}
