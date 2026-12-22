// Semantic metadata for catalog operations: a deterministic entity/action
// label plus typed `consumes`/`produces` edges. Everything is derived from
// the catalog itself (path template, method, operationId, parameters and the
// request/response schemas or examples); explicit `x-semantic-type` and
// `x-taxi-type.name` annotations win over inferred names. No model call and
// no randomness: the same catalog always yields the same metadata.

import { isObject } from './internal.js';
import type { ApiOperationSemantics } from '../types.js';

export const API_SKILL_SEMANTICS_SCHEMA = 'operon.apiskill.semantics/v1';

const IRREGULAR_ENTITIES = new Map<string, string>([
  ['people', 'person'],
  ['children', 'child'],
  ['men', 'man'],
  ['women', 'woman'],
  ['indices', 'index'],
  ['statuses', 'status'],
  ['addresses', 'address'],
  ['series', 'series'],
]);

const ACTION_BY_VERB = new Map<string, ApiOperationSemantics['action']>([
  ['get', 'read'], ['read', 'read'], ['fetch', 'read'], ['retrieve', 'read'], ['view', 'read'],
  ['detail', 'read'], ['list', 'list'], ['browse', 'list'], ['index', 'list'],
  ['search', 'search'], ['find', 'search'], ['query', 'search'], ['lookup', 'search'],
  ['create', 'create'], ['add', 'create'], ['new', 'create'], ['post', 'create'], ['make', 'create'],
  ['place', 'create'], ['update', 'update'], ['edit', 'update'], ['modify', 'update'],
  ['patch', 'update'], ['change', 'update'], ['delete', 'delete'], ['remove', 'delete'],
  ['destroy', 'delete'], ['drop', 'delete'], ['pay', 'pay'], ['payment', 'pay'], ['charge', 'pay'],
  ['purchase', 'pay'], ['checkout', 'pay'],
]);

const ACTION_BY_METHOD = new Map<string, ApiOperationSemantics['action']>([
  ['GET', 'read'], ['HEAD', 'read'], ['OPTIONS', 'read'], ['TRACE', 'read'],
  ['POST', 'create'], ['PUT', 'update'], ['PATCH', 'update'], ['DELETE', 'delete'],
]);

const hasOwn = (object: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(object, key);

function isWordChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function wordOnly(value: unknown): string {
  const lower = String(value).toLowerCase();
  let out = '';
  for (let at = 0; at < lower.length; at += 1) {
    if (isWordChar(lower.charCodeAt(at))) out += lower.charAt(at);
  }
  return out;
}

/** Singular lower-case entity name for a path segment (`movies` -> `movie`). */
export function singularEntity(segment: unknown): string {
  const word = wordOnly(segment);
  if (word === '') return '';
  const irregular = IRREGULAR_ENTITIES.get(word);
  if (irregular !== undefined) return irregular;
  if (word.length > 3 && word.endsWith('ies') && !word.endsWith('vies')) return `${word.slice(0, word.length - 3)}y`;
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, word.length - 1);
  return word;
}

function pascalWords(text: unknown): string {
  const lower = String(text).toLowerCase();
  let out = '';
  let upperNext = true;
  for (let at = 0; at < lower.length; at += 1) {
    const code = lower.charCodeAt(at);
    if (isWordChar(code)) {
      const ch = lower.charAt(at);
      out += upperNext ? ch.toUpperCase() : ch;
      upperNext = false;
    } else {
      upperNext = true;
    }
  }
  return out;
}

/**
 * Semantic type of an identity-shaped field name: `orderId`, `order_id` and
 * `CUSTOMER_ID` map to `OrderId` / `CustomerId`; a bare `id` takes the entity
 * type when one is supplied; anything else (including `paid`) is not an id.
 */
export function semanticTypeOfField(fieldName: unknown, entity: string = ''): string | null {
  const name = String(fieldName);
  if (name === 'id' || name === 'ID') return entity === '' ? null : `${pascalWords(entity)}Id`;
  if (name.length > 3 && (name.endsWith('_id') || name.endsWith('_ID'))) {
    const resource = pascalWords(name.slice(0, -3));
    return resource === '' ? null : `${resource}Id`;
  }
  if (name.length > 2 && name.endsWith('Id')) {
    const before = name.charCodeAt(name.length - 3);
    if (before >= 97 && before <= 122) return `${pascalWords(name.slice(0, -2))}Id`;
  }
  return null;
}

function annotatedType(schema: unknown): string | null {
  if (!isObject(schema)) return null;
  const direct = schema['x-semantic-type'];
  if (typeof direct === 'string' && direct !== '') return direct;
  const taxi = schema['x-taxi-type'];
  if (isObject(taxi) && typeof taxi.name === 'string' && taxi.name !== '') return taxi.name;
  return null;
}

function successResponse(operation: unknown): unknown {
  if (!isObject(operation) || !isObject(operation.responses)) return null;
  const responses = operation.responses;
  const codes = Object.keys(responses).sort();
  for (const code of codes) {
    if (code.startsWith('2')) return responses[code];
  }
  if (codes.length === 0) return null;
  return responses[codes[0]!];
}

function idHolder(holder: Record<string, unknown>): { wrapper: string; node: unknown } | null {
  // Locate an `id` field in a response example or schema, either at the root
  // or under a single wrapper object property. Returns `{ wrapper, node }`.
  const example = isObject(holder.example) ? holder.example : null;
  if (example !== null) {
    if (hasOwn(example, 'id')) return { wrapper: '', node: example.id };
    const keys = Object.keys(example);
    const key = keys[0];
    if (keys.length === 1 && key !== undefined) {
      const inner = example[key];
      if (isObject(inner) && hasOwn(inner, 'id')) {
        return { wrapper: key, node: inner.id };
      }
    }
  }
  const schema = isObject(holder.schema) ? holder.schema : null;
  if (schema !== null) {
    if (isObject(schema.properties)) {
      const properties = schema.properties;
      if (hasOwn(properties, 'id')) return { wrapper: '', node: properties.id };
      const keys = Object.keys(properties);
      if (keys.length === 1) {
        const key = keys[0];
        if (key !== undefined) {
          const inner = properties[key];
          const innerProperties = isObject(inner) && isObject(inner.properties) ? inner.properties : null;
          if (innerProperties !== null && hasOwn(innerProperties, 'id')) {
            return { wrapper: key, node: innerProperties.id };
          }
        }
      }
    }
    const items = isObject(schema.items) ? schema.items : null;
    if (items !== null && isObject(items.properties) && hasOwn(items.properties, 'id')) {
      return { wrapper: '', node: items.properties.id };
    }
  }
  return null;
}

/** Projection path of the response id field (`body.id` or `body.<w>.id`). */
export function responseIdPath(operation: unknown): string {
  const response = successResponse(operation);
  const holder = idHolder(isObject(response) ? response : {});
  return holder === null || holder.wrapper === '' ? 'body.id' : `body.${holder.wrapper}.id`;
}

function idTypeOf(operation: unknown, entity: string): string | null {
  const response = successResponse(operation);
  const holder = idHolder(isObject(response) ? response : {});
  if (holder === null) return null;
  if (isObject(holder.node)) {
    const annotation = annotatedType(holder.node);
    if (annotation !== null) return annotation;
  }
  return entity === '' ? null : `${pascalWords(entity)}Id`;
}

function entityOfPath(pathTemplate: unknown): string {
  for (const segment of String(pathTemplate).split('/')) {
    if (segment === '') continue;
    if (segment.startsWith('{') && segment.endsWith('}') && segment.length > 2) continue;
    return singularEntity(segment);
  }
  return '';
}

function actionOf(operation: Record<string, unknown>, method: string): ApiOperationSemantics['action'] {
  const operationId = typeof operation.operationId === 'string' ? operation.operationId : '';
  let end = 0;
  while (end < operationId.length) {
    const code = operationId.charCodeAt(end);
    if (!isWordChar(code)) break;
    if (end > 0 && code >= 65 && code <= 90) break;
    end += 1;
  }
  const fromVerb = ACTION_BY_VERB.get(operationId.slice(0, end).toLowerCase());
  if (fromVerb !== undefined) return fromVerb;
  const fromMethod = ACTION_BY_METHOD.get(method);
  return fromMethod === undefined ? 'read' : fromMethod;
}

function consumesOf(operation: Record<string, unknown>, entity: string): string[] {
  const consumed: string[] = [];
  const add = (type: string | null): void => {
    if (type !== null && !consumed.includes(type)) consumed.push(type);
  };
  const parameters: unknown[] = Array.isArray(operation.parameters) ? operation.parameters : [];
  for (const parameter of parameters) {
    if (!isObject(parameter) || parameter.in !== 'path') continue;
    add(annotatedType(parameter.schema) ?? semanticTypeOfField(parameter.name, entity));
  }
  const requestBody = isObject(operation.requestBody) ? operation.requestBody : null;
  const schema = requestBody !== null && isObject(requestBody.schema) ? requestBody.schema : null;
  const properties = schema !== null && isObject(schema.properties) ? schema.properties : null;
  if (properties !== null) {
    const required: unknown[] = schema !== null && Array.isArray(schema.required) ? schema.required : [];
    for (const field of required) {
      if (typeof field === 'string' && hasOwn(properties, field)) {
        add(annotatedType(properties[field]) ?? semanticTypeOfField(field, ''));
      }
    }
  }
  return consumed.sort();
}

function producesOf(operation: Record<string, unknown>, entity: string): string[] {
  const produced: string[] = [];
  const explicit = idTypeOf(operation, entity);
  if (explicit !== null) produced.push(explicit);
  const pathTemplate = typeof operation.pathTemplate === 'string' ? operation.pathTemplate : '';
  const segments = pathTemplate.split('/').filter((segment) => segment !== '');
  if (explicit === null && operation.method === 'POST' && entity !== '' && segments.length === 1) {
    produced.push(`${pascalWords(entity)}Id`);
  }
  return produced;
}

/**
 * Derive the deterministic semantic metadata block for one catalog operation.
 * Degenerate inputs yield a total, stable default (`action: 'read'`).
 */
export function deriveSemantics(operation: unknown): ApiOperationSemantics {
  const op = isObject(operation) ? operation : {};
  const method = typeof op.method === 'string' ? op.method.toUpperCase() : '';
  const pathTemplate = typeof op.pathTemplate === 'string' ? op.pathTemplate : '';
  const entity = entityOfPath(pathTemplate);
  return {
    schema: API_SKILL_SEMANTICS_SCHEMA,
    entity,
    action: actionOf(op, method),
    consumes: consumesOf(op, entity),
    produces: producesOf(op, entity),
  };
}
