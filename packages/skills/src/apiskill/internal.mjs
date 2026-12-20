// Shared helpers for the API-skill layer: stable schema identifiers, one typed
// error, and small value utilities. No network and no scheduler live here.

export const API_SKILL_CATALOG_SCHEMA = 'operon.apiskill.catalog/v1';
export const API_SKILL_SCHEMA = 'operon.apiskill.skill/v1';

export const API_SKILL_ERRORS = Object.freeze({
  INPUT: 'E_API_SKILL_INPUT',
  UNKNOWN_OPERATION: 'E_COMPOSE_UNKNOWN_OPERATION',
  UNRESOLVED_BINDING: 'E_COMPOSE_UNRESOLVED_BINDING',
  CYCLE: 'E_COMPOSE_CYCLE',
  INLINE_CODE: 'E_COMPOSE_INLINE_CODE',
  SECRET_LITERAL: 'E_COMPOSE_SECRET_LITERAL',
  NO_OPERATION: 'E_COMPOSE_NO_OPERATION',
});

export class ApiSkillError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ApiSkillError';
    this.code = code;
    this.details = details;
  }
}

export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function inputError(message, details = {}) {
  return new ApiSkillError(API_SKILL_ERRORS.INPUT, message, details);
}

/** Recursively freeze a catalog or skill so callers cannot mutate shared state. */
export function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

/** Upper snake case for a header or scheme name (`X-API-Key` -> `X_API_KEY`). */
export function upperSnake(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}
