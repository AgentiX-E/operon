// Arazzo 1.0.1 export for a validated API skill: catalog operationIds,
// runtime expressions (`$inputs.x`, `$steps.<step>.outputs.id`), status
// criteria, outputs as `$response.body#/...`, and goto/end/retry transitions.

import { isObject } from './internal.mjs';
import { validateSkill } from './validate.mjs';

export const ARAZZO_VERSION = '1.0.1';

function rewrite(value) {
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

function rewriteDeep(value) {
  if (Array.isArray(value)) return value.map(rewriteDeep);
  if (isObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = rewriteDeep(value[key]);
    return out;
  }
  return rewrite(value);
}

function outputsToArazzo(outputs) {
  const out = {};
  for (const name of Object.keys(outputs).sort()) {
    const target = String(outputs[name]);
    out[name] = `$response.body#/${target.replace(/^body\./, '').replace(/\./g, '/')}`;
  }
  return out;
}

/** Export a validated skill as an Arazzo 1.0.1 description. */
export function toArazzo(skill, catalog) {
  validateSkill(skill, catalog);
  const steps = skill.steps.map((step) => {
    const parameters = [];
    for (const [name, value] of Object.entries(step.inputs.path)) {
      parameters.push({ name, in: 'path', value: rewrite(value) });
    }
    for (const [name, value] of Object.entries(step.inputs.query)) {
      parameters.push({ name, in: 'query', value: rewrite(value) });
    }
    const body = step.inputs.body;
    const entry = { stepId: step.stepId, operationId: step.operationId };
    if (parameters.length > 0) entry.parameters = parameters;
    if (Object.keys(body).length > 0) {
      const operation = catalog.operations.find((candidate) => candidate.operationId === step.operationId);
      const contentType = isObject(operation.requestBody) && typeof operation.requestBody.contentType === 'string'
        ? operation.requestBody.contentType : null;
      entry.requestBody = contentType === null
        ? { payload: rewriteDeep(body) }
        : { contentType, payload: rewriteDeep(body) };
    }
    entry.successCriteria = step.successCriteria;
    entry.outputs = outputsToArazzo(step.extract.outputs);
    entry.onSuccess = step.onSuccess;
    entry.onFailure = step.onFailure;
    return entry;
  });
  return {
    arazzo: ARAZZO_VERSION,
    info: { title: skill.name, version: skill.version },
    sourceDescriptions: [{ name: 'catalog', url: `${skill.name}.catalog.json`, type: catalog.schema }],
    workflows: [{ workflowId: skill.name, summary: skill.task, inputs: skill.inputs, steps }],
  };
}
