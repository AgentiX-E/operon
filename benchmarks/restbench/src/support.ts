// Benchmark-side helpers for the RESTBench evaluation harnesses.
//
// The error vocabulary and error classes stay in the product package because
// they describe the API-skill input contract; these small pure helpers keep
// the harness independent of product internals.

import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, ApiSkillError } = __skills;
type ApiSkillError = __skills.ApiSkillError;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function inputError(message: string, details: Record<string, unknown> = {}): ApiSkillError {
  return new ApiSkillError(API_SKILL_ERRORS.INPUT, message, details);
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

export function positiveIntOption(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw inputError(`${label} must be a positive integer`);
  }
  return value;
}

export function mapTemplateParams(template: string, mapper: (name: string) => string): string {
  let out = '';
  let at = 0;
  while (at < template.length) {
    const open = template.indexOf('{', at);
    if (open === -1) {
      out += template.slice(at);
      break;
    }
    const close = template.indexOf('}', open + 1);
    if (close === -1) {
      out += template.slice(at);
      break;
    }
    if (close === open + 1) {
      out += template.slice(at, close + 1);
    } else {
      out += template.slice(at, open) + mapper(template.slice(open + 1, close));
    }
    at = close + 1;
  }
  return out;
}

export function buildEndpointUrl(baseUrl: string, path: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw inputError('baseUrl must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw inputError('baseUrl must use http or https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw inputError('baseUrl must not embed credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw inputError('baseUrl must not include a query or fragment');
  }
  let trimmed = baseUrl;
  while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  return `${trimmed}${path}`;
}

export function normalizeHttpHeaders(raw: unknown): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (raw === undefined) return normalized;
  if (!isObject(raw)) throw inputError('headers must be an object');
  for (const [name, value] of Object.entries(raw)) {
    if (name.trim() === '' || typeof value !== 'string' || value.trim() === ''
      || /[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      throw inputError('headers must map non-empty names to single-line non-empty strings');
    }
    Object.defineProperty(normalized, name.toLowerCase(), {
      value, enumerable: true, writable: true, configurable: true,
    });
  }
  return normalized;
}
