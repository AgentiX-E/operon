// Arazzo 1.0.1 export for a validated API skill: catalog operationIds,
// runtime expressions (`$inputs.x`, `$steps.<step>.outputs.id`), status
// criteria, outputs as `$response.body#/...`, and goto/end/retry transitions.

import { isObject } from './internal.js';
import { validateSkill } from './validate.js';

export const ARAZZO_VERSION = '1.0.1';

interface ArazzoSkillStep {
  stepId: string;
  operationId: unknown;
  inputs: {
    path: Record<string, unknown>;
    query: Record<string, unknown>;
    body: Record<string, unknown>;
  };
  successCriteria: unknown;
  extract: {
    outputs: Record<string, unknown>;
  };
  onSuccess: unknown;
  onFailure: unknown;
}

interface ArazzoSkill {
  name: string;
  version: string;
  task: unknown;
  inputs: Record<string, unknown>;
  steps: ArazzoSkillStep[];
}

interface ArazzoCatalog {
  schema: unknown;
  operations: Array<Record<string, unknown>>;
}

interface ArazzoDocument {
  arazzo: string;
  info: { title: string; version: string };
  sourceDescriptions: Array<{ name: string; url: string; type: unknown }>;
  workflows: Array<{
    workflowId: string;
    summary: unknown;
    inputs: Record<string, unknown>;
    steps: Array<Record<string, unknown>>;
  }>;
}

function rewrite(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const first = value.indexOf('{{');
  if (first === -1) return value;
  if (first === 0 && value.endsWith('}}')) {
    const wholeClose = value.indexOf('}', 2);
    if (wholeClose === value.length - 2 && wholeClose > 2) return `$${value.slice(2, wholeClose).trim()}`;
  }
  let out = '';
  let at = 0;
  while (at < value.length) {
    const start = value.indexOf('{{', at);
    if (start === -1) {
      out += value.slice(at);
      break;
    }
    const close = value.indexOf('}', start + 2);
    if (close === -1 || value.charAt(close + 1) !== '}' || close === start + 2) {
      out += value.slice(at, start + 1);
      at = start + 1;
      continue;
    }
    out += value.slice(at, start);
    out += `{$${value.slice(start + 2, close).trim()}}`;
    at = close + 2;
  }
  return out;
}

function rewriteDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.map(rewriteDeep);
  }
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = rewriteDeep(value[key]);
    return out;
  }
  return rewrite(value);
}

function outputsToArazzo(outputs: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(outputs).sort()) {
    const target = String(outputs[name]);
    out[name] = `$response.body#/${target.replace(/^body\./, '').replace(/\./g, '/')}`;
  }
  return out;
}

const asRecord = (value: unknown): Record<string, unknown> => (isObject(value) ? value : {});

/** Export a validated skill as an Arazzo 1.0.1 description. */
export function toArazzo(skill: unknown, catalog: unknown): ArazzoDocument {
  validateSkill(skill, catalog);
  const skillDoc = skill as ArazzoSkill;
  const catalogDoc = catalog as ArazzoCatalog;
  const steps = skillDoc.steps.map((step) => {
    const inputs = asRecord(step.inputs);
    const pathInputs = asRecord(inputs.path);
    const queryInputs = asRecord(inputs.query);
    const body = asRecord(inputs.body);
    const parameters: Array<Record<string, unknown>> = [];
    for (const [name, value] of Object.entries(pathInputs)) {
      parameters.push({ name, in: 'path', value: rewrite(value) });
    }
    for (const [name, value] of Object.entries(queryInputs)) {
      parameters.push({ name, in: 'query', value: rewrite(value) });
    }
    const entry: Record<string, unknown> = { stepId: step.stepId, operationId: step.operationId };
    if (parameters.length > 0) entry.parameters = parameters;
    if (Object.keys(body).length > 0) {
      const operation = catalogDoc.operations.find((candidate) => isObject(candidate)
        && candidate.operationId === step.operationId)!;
      const requestBody = operation.requestBody;
      const contentType = isObject(requestBody) && typeof requestBody.contentType === 'string'
        ? requestBody.contentType : null;
      entry.requestBody = contentType === null
        ? { payload: rewriteDeep(body) }
        : { contentType, payload: rewriteDeep(body) };
    }
    entry.successCriteria = step.successCriteria;
    entry.outputs = outputsToArazzo(asRecord(asRecord(step.extract).outputs));
    entry.onSuccess = step.onSuccess;
    entry.onFailure = step.onFailure;
    return entry;
  });
  return {
    arazzo: ARAZZO_VERSION,
    info: { title: skillDoc.name, version: skillDoc.version },
    sourceDescriptions: [{ name: 'catalog', url: `${skillDoc.name}.catalog.json`, type: catalogDoc.schema }],
    workflows: [{ workflowId: skillDoc.name, summary: skillDoc.task, inputs: skillDoc.inputs, steps }],
  };
}
