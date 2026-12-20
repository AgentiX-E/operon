// RESTBench final-answer episodes: one model turn proposes either a catalog
// API call or the final answer. Calls go through an injected executor, every
// observation is bounded before it re-enters the prompt, and the loop owns a
// hard step budget. Request and token budgets stay with the chat client, and
// credentials stay with the executor — never in model-visible arguments.

import {
  API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze, mapTemplateParams,
} from './internal.mjs';
import {
  buildEndpointUrl, extractJsonObject, normalizeHttpHeaders, positiveIntOption,
} from './chat.mjs';
import { plannerCatalogView } from './planner.mjs';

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

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const CALL_ARGUMENT_KEYS = new Set(['path', 'query', 'body']);
const INVALID_ACTION_MESSAGE = 'reply with one JSON object: either {"action":"call","operationId":"..."} '
  + 'or {"action":"answer","answer":...}';

function scalarText(value, label) {
  if (typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) {
    return String(value);
  }
  throw inputError(`${label} must be a string, finite number or boolean`);
}

function normalizeQuery(raw, label) {
  if (raw === undefined) return {};
  if (!isObject(raw)) throw inputError(`${label} must be an object`);
  const out = {};
  for (const [name, value] of Object.entries(raw)) {
    if (name === '') throw inputError(`${label} names must be non-empty strings`);
    out[name] = scalarText(value, `${label} value ${name}`);
  }
  return out;
}

function buildPath(template, rawPath) {
  if (rawPath !== undefined && !isObject(rawPath)) throw inputError('path arguments must be an object');
  const pathArgs = rawPath ?? {};
  const used = new Set();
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

function buildQuery(defaultQuery, rawQuery) {
  const callQuery = normalizeQuery(rawQuery, 'query arguments');
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries({ ...defaultQuery, ...callQuery })) {
    params.append(name, value);
  }
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

function transportFailure(aborted, timeoutMs) {
  if (aborted) {
    return new ApiSkillError(API_SKILL_ERRORS.EGRESS_TIMEOUT, `API call timed out after ${timeoutMs}ms`);
  }
  return new ApiSkillError(API_SKILL_ERRORS.EGRESS_TRANSPORT, 'API call transport failed');
}

async function readBoundedText(response, maxBytes) {
  if (response.body === null) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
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

function parseResponseBody(text) {
  if (text.trim() === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Build an executor that calls a catalog operation over HTTP. Required:
 * `catalog`, `baseUrl`. Optional: `headers` (static request headers),
 * `defaultQuery` (merged under per-call query arguments), `timeoutMs`,
 * `maxResponseBytes`, `fetchImpl`. Credentials belong in `headers` /
 * `defaultQuery`, never in model arguments; error messages never echo the URL.
 */
export function createCatalogHttpExecutor(options = {}) {
  if (!isObject(options)) throw inputError('createCatalogHttpExecutor needs an options object');
  const catalog = options.catalog;
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('createCatalogHttpExecutor needs an API catalog');
  }
  const rawBaseUrl = options.baseUrl;
  if (typeof rawBaseUrl !== 'string' || rawBaseUrl.trim() === '') {
    throw inputError('baseUrl must be a non-empty string');
  }
  const baseUrl = rawBaseUrl.trim();
  buildEndpointUrl(baseUrl, '/');
  const headers = normalizeHttpHeaders(options.headers);
  const timeoutMs = positiveIntOption(
    options.timeoutMs === undefined ? CATALOG_HTTP_EXECUTOR_DEFAULTS.timeoutMs : options.timeoutMs, 'timeoutMs',
  );
  const maxResponseBytes = positiveIntOption(
    options.maxResponseBytes === undefined
      ? CATALOG_HTTP_EXECUTOR_DEFAULTS.maxResponseBytes : options.maxResponseBytes,
    'maxResponseBytes',
  );
  const defaultQuery = normalizeQuery(options.defaultQuery, 'defaultQuery');
  const fetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (typeof fetchImpl !== 'function') throw inputError('fetchImpl must be a function');

  const operations = new Map();
  for (const operation of catalog.operations) {
    if (isObject(operation) && typeof operation.operationId === 'string' && operation.operationId !== '') {
      operations.set(operation.operationId, operation);
    }
  }

  async function execute(operationId, args) {
    if (typeof operationId !== 'string' || operationId === '') {
      throw inputError('execute needs an operationId');
    }
    const operation = operations.get(operationId);
    if (operation === undefined) throw inputError(`unknown operationId ${operationId}`);
    const callArgs = args === undefined ? {} : args;
    if (!isObject(callArgs)) throw inputError('call arguments must be an object');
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
    let payload;
    if (body !== undefined) {
      try {
        payload = JSON.stringify(body);
      } catch {
        throw inputError('call body must be JSON-serializable');
      }
      if (payload === undefined) throw inputError('call body must be JSON-serializable');
    }
    const requestHeaders = { ...headers };
    if (payload !== undefined && requestHeaders['content-type'] === undefined) {
      requestHeaders['content-type'] = 'application/json';
    }
    const url = `${buildEndpointUrl(baseUrl, path)}${query}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response;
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
      let read;
      try {
        read = await readBoundedText(response, maxResponseBytes);
      } catch {
        throw transportFailure(controller.signal.aborted, timeoutMs);
      }
      return Object.freeze({
        ok: Math.trunc(response.status / 100) === 2,
        status: response.status,
        body: parseResponseBody(read.text),
        ...(read.truncated ? { truncated: true } : {}),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({ execute });
}

function encodeObservation(observation, maxChars) {
  let text;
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

/**
 * Run one RESTBench-style answer episode: the model proposes catalog calls or
 * a final answer until it answers, the step budget ends, or the chat client
 * throws (for example on budget exhaustion). Required: `client` (chat client),
 * `catalog`, `task` (`{ id?, instruction }`), `execute(operationId, args)`.
 * Optional: `maxSteps`, `maxObservationChars`, `maxTokens`.
 */
export async function runRestBenchAnswerEpisode(options = {}) {
  if (!isObject(options)) throw inputError('runRestBenchAnswerEpisode needs an options object');
  const client = options.client;
  if (!isObject(client) || typeof client.chat !== 'function') {
    throw inputError('answer episode needs a chat client');
  }
  const catalog = options.catalog;
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('answer episode needs an API catalog');
  }
  const task = options.task;
  if (!isObject(task) || typeof task.instruction !== 'string' || task.instruction.trim() === '') {
    throw inputError('answer episode needs a task with a non-empty instruction');
  }
  const execute = options.execute;
  if (typeof execute !== 'function') throw inputError('answer episode needs an execute function');
  const maxSteps = positiveIntOption(
    options.maxSteps === undefined ? ANSWER_DEFAULTS.maxSteps : options.maxSteps, 'maxSteps',
  );
  const maxObservationChars = positiveIntOption(
    options.maxObservationChars === undefined
      ? ANSWER_DEFAULTS.maxObservationChars : options.maxObservationChars,
    'maxObservationChars',
  );
  const maxTokens = options.maxTokens === undefined ? undefined : positiveIntOption(options.maxTokens, 'maxTokens');
  const knownIds = new Set();
  for (const operation of catalog.operations) {
    if (isObject(operation) && typeof operation.operationId === 'string' && operation.operationId !== '') {
      knownIds.add(operation.operationId);
    }
  }
  const messages = [
    { role: 'system', content: RESTBENCH_ANSWER_PROMPT },
    {
      role: 'user',
      content: JSON.stringify({
        instruction: task.instruction, catalog: plannerCatalogView(catalog), maxSteps,
      }),
    },
  ];
  const history = [];
  let modelCalls = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let invalidActions = 0;
  let answer = null;
  let stopReason = 'max-steps';
  const chatOptions = maxTokens === undefined ? {} : { maxTokens };
  const rejectAction = (step, message) => {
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
    let action = null;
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
      let errorCode = null;
      let encoded;
      try {
        const raw = await execute(operationId, args);
        encoded = encodeObservation(raw === undefined ? null : raw, maxObservationChars);
      } catch (error) {
        toolErrors += 1;
        errorCode = typeof error?.code === 'string' ? error.code : API_SKILL_ERRORS.INPUT;
        encoded = { error: { code: errorCode, message: String(error?.message ?? error).slice(0, 300) } };
      }
      history.push({ step, action: 'call', operationId, errorCode });
      messages.push({ role: 'user', content: JSON.stringify({ step, ...encoded }) });
      continue;
    }
    rejectAction(step, INVALID_ACTION_MESSAGE);
  }

  return deepFreeze({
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
