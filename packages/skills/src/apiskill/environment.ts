// Environment model for API-skill evaluation and release.
//
// A catalog carries a `non-prod` and a `prod` base URL (ingestion classifies
// servers, overrides pin exact URLs). Evaluation resolves targets against
// `non-prod` only; release resolution resolves the same operations against
// `prod` to build the pending permanent whitelist. Resolution never falls back
// from one environment to another: a missing base URL is a typed error.

import {
  API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze, mapTemplateParams,
} from './internal.js';
import type { ApiSkillTarget } from '../types.js';

export const API_SKILL_ENVIRONMENTS = Object.freeze(['non-prod', 'prod']);

type EnvironmentOperation = Record<string, unknown> & {
  operationId: string;
  method: string;
  pathTemplate: string;
};

function fail(code: string, message: string, details: Record<string, unknown> = {}): ApiSkillError {
  return new ApiSkillError(code, message, details);
}

function findOperation(catalog: unknown, operationOrId: unknown): EnvironmentOperation {
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('resolveTarget needs an API catalog');
  }
  const operations: unknown[] = catalog.operations;
  const operationId = typeof operationOrId === 'string'
    ? operationOrId : (isObject(operationOrId) ? operationOrId.operationId : undefined);
  if (typeof operationId !== 'string' || operationId === '') {
    throw inputError('resolveTarget needs an operation or operationId');
  }
  const operation = operations.find((candidate): candidate is Record<string, unknown> => isObject(candidate)
    && candidate.operationId === operationId);
  if (operation === undefined) throw inputError(`unknown operation ${operationId}`);
  return operation as EnvironmentOperation;
}

function pathWithValues(template: string, values: Record<string, unknown>): string {
  return mapTemplateParams(template, (name) => {
    const value = values[name];
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw fail(API_SKILL_ERRORS.PATH_PARAM, `path parameter ${name} is not bound`, { parameter: name });
    }
    const text = String(value);
    if (text === '') {
      throw fail(API_SKILL_ERRORS.PATH_PARAM, `path parameter ${name} is empty`, { parameter: name });
    }
    return encodeURIComponent(text);
  });
}

function queryString(query: unknown): string {
  if (!isObject(query)) throw inputError('resolveTarget query must be an object');
  const pairs: string[] = [];
  for (const key of Object.keys(query).sort()) {
    const value = query[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw inputError(`query parameter ${key} must be a scalar`);
    }
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return pairs.length === 0 ? '' : `?${pairs.join('&')}`;
}

/**
 * Resolve one operation against a named environment. Returns a frozen target
 * `{ operationId, method, environment, baseUrl, path, pathTemplate, url, host,
 * port, hostKey }`; throws `E_APISKILL_ENV_UNAVAILABLE` when the environment
 * has no usable base URL and `E_APISKILL_PATH_PARAM` for an unbound or empty
 * path parameter.
 */
export function resolveTarget(
  catalog: unknown,
  operationOrId: unknown,
  environment: string = 'non-prod',
  options: unknown = {},
): ApiSkillTarget {
  if (!API_SKILL_ENVIRONMENTS.includes(environment)) {
    throw inputError('environment must be non-prod or prod');
  }
  if (!isObject(options)) throw inputError('resolveTarget options must be an object');
  const operation = findOperation(catalog, operationOrId);
  const catalogRecord = catalog as Record<string, unknown>;
  const environments = isObject(catalogRecord.environments) ? catalogRecord.environments : {};
  const rawEntry = environments[environment];
  const entry = isObject(rawEntry) ? rawEntry : {};
  const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl : '';
  if (baseUrl === '') {
    throw fail(API_SKILL_ERRORS.ENV_UNAVAILABLE, `environment ${environment} has no base URL`, { environment });
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw fail(API_SKILL_ERRORS.ENV_UNAVAILABLE, `environment ${environment} base URL is not absolute`, { environment });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw fail(API_SKILL_ERRORS.ENV_UNAVAILABLE, `environment ${environment} base URL must be http or https`, { environment });
  }
  const pathValues = options.path === undefined ? {} : options.path;
  if (!isObject(pathValues)) throw inputError('resolveTarget path parameters must be an object');
  const query = options.query === undefined ? {} : options.query;
  let base = baseUrl;
  while (base.endsWith('/')) base = base.slice(0, -1);
  const path = pathWithValues(operation.pathTemplate, pathValues);
  const url = `${base}${path}${queryString(query)}`;
  const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
  const resolvedEnvironment: 'non-prod' | 'prod' = environment === 'prod' ? 'prod' : 'non-prod';
  return deepFreeze({
    operationId: operation.operationId,
    method: operation.method,
    environment: resolvedEnvironment,
    baseUrl,
    path,
    pathTemplate: operation.pathTemplate,
    url,
    host: parsed.hostname,
    port,
    hostKey: `${parsed.hostname}:${port}`,
  });
}
