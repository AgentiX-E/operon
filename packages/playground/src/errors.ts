// Named refusals for the Playground client.
//
// Every refusal a browser can provoke has one stable code here. A branch that
// could only fail by accident (an unexpected exception, a malformed response)
// is wrapped into one of these rather than escaping as a bare TypeError,
// because the UI renders the code and the documents point at it.

export const PLAYGROUND_ERRORS = Object.freeze({
  CONFIG: 'E_PLAYGROUND_CONFIG',
  TOKEN: 'E_PLAYGROUND_TOKEN',
  NOT_AUTHORITY: 'E_PLAYGROUND_NOT_AUTHORITY',
  SESSION: 'E_PLAYGROUND_SESSION',
  NETWORK: 'E_PLAYGROUND_NETWORK',
  PROBLEM: 'E_PLAYGROUND_PROBLEM',
  ENVELOPE: 'E_PLAYGROUND_ENVELOPE',
  RESPONSE: 'E_PLAYGROUND_RESPONSE',
  SSE: 'E_PLAYGROUND_SSE',
  EVENT: 'E_PLAYGROUND_EVENT',
  NO_SNAPSHOT: 'E_PLAYGROUND_NO_SNAPSHOT',
  PATCH: 'E_PLAYGROUND_PATCH',
  RESYNC: 'E_PLAYGROUND_RESYNC',
  CURSOR: 'E_PLAYGROUND_CURSOR',
  VIEW: 'E_PLAYGROUND_VIEW',
  BUS: 'E_PLAYGROUND_BUS',
  ANSWER: 'E_PLAYGROUND_ANSWER',
  ENTRY: 'E_PLAYGROUND_ENTRY',
  REVIEW_TOKEN: 'E_PLAYGROUND_REVIEW_TOKEN',
  OBSERVABILITY: 'E_PLAYGROUND_OBSERVABILITY',
} as const);

export type PlaygroundErrorCode = (typeof PLAYGROUND_ERRORS)[keyof typeof PLAYGROUND_ERRORS];

export class PlaygroundError extends Error {
  readonly code: PlaygroundErrorCode | string;

  readonly details: Record<string, unknown>;

  constructor(code: PlaygroundErrorCode | string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PlaygroundError';
    this.code = code;
    this.details = details;
  }
}

export function fail(code: PlaygroundErrorCode | string, message: string, details: Record<string, unknown> = {}): never {
  throw new PlaygroundError(code, message, details);
}
