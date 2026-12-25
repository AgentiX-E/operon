// Benchmark-side value helpers for the BFCL fixtures.
//
// These are the tiny pure helpers the evaluator code needs. The error
// vocabulary and the error class stay in the product package because they
// describe the API-skill input contract shared by every apiskill client.

import { API_SKILL_ERRORS, ApiSkillError } from '@agentix-e/operon-skills';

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
