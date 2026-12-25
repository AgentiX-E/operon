// @agentix-e/operon-browser -- error vocabulary.

import { BROWSER_ERRORS } from '@agentix-e/operon-specs';

export class BrowserError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'BrowserError';
    this.code = code;
    this.details = details;
  }
}

/** Keep a typed browser refusal intact; wrap anything else under a fallback code. */
export function toBrowserError(error: unknown, fallbackCode: string, message: string): BrowserError {
  if (error instanceof BrowserError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new BrowserError(fallbackCode, `${message}: ${detail}`);
}

export { BROWSER_ERRORS };
