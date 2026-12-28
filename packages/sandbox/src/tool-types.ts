// Shared vocabulary for sandbox-hosted tools.
//
// A sandbox tool is a closed, host-registered capability: descriptor, bounded
// input schema and one async execute function. Hosts decide which built-in
// tools to register and may configure providers, credentials and anti-bot
// policy; the tool itself never reads process state or embeds evaluation logic.

import { SandboxError } from './errors.js';
import type { EgressFetcher } from './egress-fetch.js';

export const SANDBOX_TOOL_NAMES = Object.freeze(['web_search', 'api_call'] as const);
export type SandboxToolName = (typeof SANDBOX_TOOL_NAMES)[number];

export const SANDBOX_TOOL_ERRORS = Object.freeze({
  UNKNOWN: 'E_SANDBOX_TOOL_UNKNOWN',
  CONFIG: 'E_SANDBOX_TOOL_CONFIG',
  INPUT: 'E_SANDBOX_TOOL_INPUT',
  EXECUTION: 'E_SANDBOX_TOOL_EXECUTION',
} as const);

export const TOOL_SERVICES_DEFAULTS = Object.freeze({
  sleep: (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); }),
  now: (): number => Date.now(),
  random: (): number => Math.random(),
});

export interface SandboxToolContext {
  readonly runId?: string;
  readonly tenant?: string;
}

export interface SandboxTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  execute(input: unknown, context: SandboxToolContext): Promise<Readonly<Record<string, unknown>>>;
}

export interface SandboxToolDescriptor {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Readonly<Record<string, unknown>>;
  };
}

export interface SandboxToolResultError {
  readonly code: string;
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface SandboxToolResult {
  readonly ok: boolean;
  readonly name: string;
  readonly output: Readonly<Record<string, unknown>> | null;
  readonly error: SandboxToolResultError | null;
  readonly durationMs: number;
}

export interface ToolServices {
  readonly fetch?: EgressFetcher;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void> | void;
  readonly random: () => number;
}

export const toolConfigError = (message: string, details: Record<string, unknown> = {}): SandboxError =>
  new SandboxError(SANDBOX_TOOL_ERRORS.CONFIG, message, details);

export const toolInputError = (message: string, details: Record<string, unknown> = {}): SandboxError =>
  new SandboxError(SANDBOX_TOOL_ERRORS.INPUT, message, details);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Reject unknown option keys so a typo or a removed control fails closed. */
export function assertOptionsObject(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) throw toolConfigError(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw toolConfigError(`${label} has unknown option ${key}`, { option: key });
  }
  return value;
}

/** Reject unknown tool-argument keys before any provider is touched. */
export function assertInputObject(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) throw toolInputError(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw toolInputError(`${label} has unknown field ${key}`, { field: key });
  }
  return value;
}

export function positiveIntegerOption(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw toolConfigError(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function boundedStringOption(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw toolConfigError(`${label} must be a printable string between ${min} and ${max} characters`);
  }
  return value;
}

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

/**
 * RFC 9110 Retry-After parsing: delta seconds or an HTTP date, clamped to the
 * configured ceiling. Falls back to exponential backoff when the header is
 * absent or malformed.
 */
export function retryDelayMs(
  retryAfter: unknown,
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  nowMs: number,
): number {
  if (typeof retryAfter === 'string' && retryAfter.trim() !== '') {
    const trimmed = retryAfter.trim();
    if (/^\d+$/.test(trimmed)) {
      const seconds = Number(trimmed);
      return Math.min(maxDelayMs, seconds * 1000);
    }
    const at = Date.parse(trimmed);
    if (Number.isFinite(at)) return Math.min(maxDelayMs, Math.max(0, at - nowMs));
  }
  const exponential = baseDelayMs * 2 ** (attempt - 1);
  return Math.min(maxDelayMs, Math.max(0, exponential));
}
