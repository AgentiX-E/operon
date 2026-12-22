// MCP tool export for an API catalog: one hardened tool per operation with a
// merged input schema (path + required query + body properties), honest
// MCP annotations and secret references only (never literal credentials).

import { inputError, isObject } from './internal.js';
import { deriveSemantics } from './semantics.js';
import type { McpTool } from '../types.js';

export const API_SKILL_MCP_SCHEMA = 'operon.apiskill.mcp/v1';

interface McpToolExport {
  schema: string;
  environment: 'non-prod' | 'prod';
  baseUrl: string | null;
  tools: McpTool[];
}

const hasOwn = (object: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(object, key);

function toolName(operationId: unknown, position: number): string {
  const text = typeof operationId === 'string' ? operationId : '';
  let name = '';
  for (let at = 0; at < text.length; at += 1) {
    const ch = text.charAt(at);
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '-') {
      name += ch;
    } else {
      name += '_';
    }
  }
  return name === '' ? `tool_${position}` : name;
}

function descriptionOf(operation: Record<string, unknown>): string {
  const summary = typeof operation.summary === 'string' ? operation.summary : '';
  const description = typeof operation.description === 'string' ? operation.description : '';
  if (summary === '') return description;
  return description === '' ? summary : `${summary} — ${description}`;
}

function schemaOf(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : { type: 'string' };
}

function inputSchemaOf(operation: Record<string, unknown>): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const add = (name: string, schema: unknown, isRequired: boolean): void => {
    if (hasOwn(properties, name)) return;
    properties[name] = schemaOf(schema);
    if (isRequired && !required.includes(name)) required.push(name);
  };
  const parameters: unknown[] = Array.isArray(operation.parameters) ? operation.parameters : [];
  for (const parameter of parameters) {
    if (!isObject(parameter) || typeof parameter.name !== 'string') continue;
    if (parameter.in === 'path') add(parameter.name, parameter.schema, true);
    else if (parameter.in === 'query') add(parameter.name, parameter.schema, parameter.required === true);
  }
  const body = isObject(operation.requestBody) ? operation.requestBody : null;
  const schema = body !== null && isObject(body.schema) ? body.schema : null;
  if (schema !== null && isObject(schema.properties)) {
    const propertiesValue = schema.properties;
    const bodyRequired: unknown[] = Array.isArray(schema.required) ? schema.required : [];
    for (const field of Object.keys(propertiesValue)) {
      add(field, propertiesValue[field], bodyRequired.includes(field));
    }
  }
  return { type: 'object', properties, required };
}

function authRef(auth: unknown): Record<string, unknown> | null {
  if (!isObject(auth)) return null;
  const out: Record<string, unknown> = { type: auth.type, secretRef: auth.secretRef };
  if (typeof auth.headerName === 'string' && auth.headerName !== '') out.headerName = auth.headerName;
  if (typeof auth.prefix === 'string' && auth.prefix !== '') out.prefix = auth.prefix;
  return out;
}

function annotationsOf(method: unknown): {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
} {
  const readOnly = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  return {
    readOnlyHint: readOnly,
    destructiveHint: method === 'DELETE',
    idempotentHint: readOnly || method === 'PUT' || method === 'DELETE',
    openWorldHint: true,
  };
}

/**
 * Export catalog operations as MCP tool descriptors for one environment.
 * Options: `{ environment?: 'non-prod' | 'prod' }` (default `non-prod`).
 */
export function toMcpTools(catalog: unknown, options: unknown = {}): McpToolExport {
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('toMcpTools needs an API catalog');
  }
  if (!isObject(options)) throw inputError('toMcpTools options must be an object');
  const environment = options.environment === undefined ? 'non-prod' : options.environment;
  if (environment !== 'non-prod' && environment !== 'prod') {
    throw inputError(`unknown environment ${environment}`);
  }
  const environments = isObject(catalog.environments) ? catalog.environments : {};
  const rawEntry = environments[environment];
  const entry = isObject(rawEntry) ? rawEntry : {};
  const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl : null;
  const operations: unknown[] = catalog.operations;
  const tools: McpTool[] = operations.map((operation, index) => {
    const op = isObject(operation) ? operation : {};
    const semantics = isObject(op.semantics) ? op.semantics : deriveSemantics(op);
    const servers: Array<Record<string, unknown>> = Array.isArray(op.servers)
      ? (op.servers as Array<Record<string, unknown>>) : [];
    return {
      name: toolName(op.operationId, index + 1),
      description: descriptionOf(op),
      inputSchema: inputSchemaOf(op),
      annotations: annotationsOf(op.method),
      xOperon: {
        operationId: typeof op.operationId === 'string' ? op.operationId : '',
        method: op.method,
        pathTemplate: op.pathTemplate,
        safety: op.method === 'GET' || op.method === 'HEAD' ? 'read' : 'write',
        auth: authRef(op.auth),
        servers: servers.map((server) => server.url),
        semantics: { entity: semantics.entity, action: semantics.action, produces: semantics.produces, consumes: semantics.consumes },
      },
    };
  });
  return { schema: API_SKILL_MCP_SCHEMA, environment, baseUrl, tools };
}
