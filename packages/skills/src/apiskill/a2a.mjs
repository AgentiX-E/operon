// A2A (Agent2Agent) export for an API catalog: one AgentCard skill per
// operation with unique ids, non-empty tags, JSON media modes and xOperon
// metadata (method, path template, auth reference, semantics). Pure and
// deterministic; no network, no scheduler.

import { inputError, isObject, deepFreeze } from './internal.mjs';
import { deriveSemantics } from './semantics.mjs';

export const API_SKILL_A2A_SCHEMA = 'operon.apiskill.a2a/v1';
export const A2A_PROTOCOL_VERSION = '1.0';

function optionText(value, name) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim() === '') {
    throw inputError(`toA2ASkills ${name} must be a non-empty string`);
  }
  return value;
}

function a2aSkillId(operationId, position, used) {
  let base = '';
  let pendingDash = false;
  for (let at = 0; at < operationId.length; at += 1) {
    const ch = operationId.charAt(at).toLowerCase();
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) {
      base += ch;
      pendingDash = false;
    } else if (base !== '' && !pendingDash) {
      base += '-';
      pendingDash = true;
    }
  }
  if (pendingDash) base = base.slice(0, -1);
  if (base === '') base = `skill-${position + 1}`;
  let id = base;
  let ordinal = 2;
  while (used.has(id)) {
    id = `${base}-${ordinal}`;
    ordinal += 1;
  }
  used.add(id);
  return id;
}

function tagsOf(op, method, semantics) {
  const tags = [];
  const add = (value) => {
    if (typeof value === 'string' && value !== '' && !tags.includes(value)) tags.push(value);
  };
  if (Array.isArray(op.tags)) for (const tag of op.tags) add(tag);
  if (method !== '') add(method.toLowerCase());
  add(semantics.entity);
  if (tags.length === 0) tags.push('api');
  return tags;
}

function examplesOf(op) {
  if (!isObject(op.requestBody) || !isObject(op.requestBody.example)) return null;
  return [JSON.stringify(op.requestBody.example)];
}

function skillOf(operation, index, used) {
  const op = isObject(operation) ? operation : {};
  const method = typeof op.method === 'string' ? op.method : '';
  const pathTemplate = typeof op.pathTemplate === 'string' ? op.pathTemplate : '';
  const summary = typeof op.summary === 'string' && op.summary.trim() !== '' ? op.summary : '';
  const operationId = typeof op.operationId === 'string' ? op.operationId : '';
  const semantics = isObject(op.semantics) ? op.semantics : deriveSemantics(op);
  let name = summary;
  if (name === '') name = operationId;
  if (name === '') name = `${method} ${pathTemplate}`.trim();
  if (name === '') name = `Skill ${index + 1}`;
  let description = typeof op.description === 'string' ? op.description : '';
  if (description === '') description = summary;
  if (description === '') description = name;
  const skill = {
    id: a2aSkillId(operationId, index, used),
    name,
    description,
    tags: tagsOf(op, method, semantics),
    inputModes: ['application/json'],
    outputModes: ['application/json'],
    xOperon: {
      operationId,
      method,
      pathTemplate,
      auth: isObject(op.auth) ? { type: op.auth.type, ref: op.auth.secretRef } : null,
      semantics: { entity: semantics.entity, action: semantics.action },
    },
  };
  const examples = examplesOf(op);
  if (examples !== null) skill.examples = examples;
  return skill;
}

/**
 * Export an API catalog as an A2A agent card. Options: `name`, `description`,
 * `version`, `endpoint` (all optional strings).
 */
export function toA2ASkills(catalog, options = {}) {
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('toA2ASkills needs an API catalog');
  }
  if (!isObject(options)) throw inputError('toA2ASkills options must be an object');
  const name = optionText(options.name, 'name') ?? 'operon-api-skills';
  const description = optionText(options.description, 'description')
    ?? `Operon API skills for ${catalog.operations.length} operations`;
  const version = optionText(options.version, 'version') ?? '0.1.0';
  const endpoint = optionText(options.endpoint, 'endpoint');
  const used = new Set();
  const skills = catalog.operations.map((operation, index) => skillOf(operation, index, used));
  const agentCard = {
    name,
    description,
    version,
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    capabilities: { streaming: false, pushNotifications: false },
    skills,
  };
  if (endpoint !== null) {
    agentCard.supportedInterfaces = [{
      url: endpoint, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION,
    }];
  }
  return deepFreeze({ schema: API_SKILL_A2A_SCHEMA, protocolVersion: A2A_PROTOCOL_VERSION, agentCard });
}
