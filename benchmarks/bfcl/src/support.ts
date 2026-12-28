// Benchmark-side value helpers for the BFCL fixtures.
//
// These are the tiny pure helpers the evaluator code needs. The error
// vocabulary and the error class stay in the product package because they
// describe the API-skill input contract shared by every apiskill client.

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
