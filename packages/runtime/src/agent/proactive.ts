// Proactive consultation controller.
//
// A deterministic gate in front of any proactive utterance: the switch is
// checked first (disabled means zero memory recall and zero gate calls), the
// spoken ledger suppresses repeats, an envelope is only allowed to speak when
// it is fully visible and confident enough, a cheap lexical prefilter requires
// an explicit `open loop:` marker whose target terms are grounded in the
// observation, and an optional injected gate makes the final decision.
//
// Local memory recall is the only side effect before a decision; when memory
// is absent or fails, counts stay zero. The returned decision is normalized
// with the closed `operon.proactive.decision/1` contract.

import {
  PROACTIVE_DECISION_SCHEMA,
  PROACTIVE_STATUSES,
  normalizeProactiveDecision,
  normalizeProactiveRequest,
  normalizeSessionContext,
  sessionIdProblem,
} from '@agentix-e/operon-specs';
import type { ProactiveDecision, ProactiveStatus } from '@agentix-e/operon-specs';
import { hash as runtimeHash } from './hash.js';
import type { MemoryRuntime } from './memory.js';

export const PROACTIVE_ENV_NAME = 'OPERON_PROACTIVE';

export const PROACTIVE_DEFAULTS = Object.freeze({
  minConfidence: 0.8,
  minTermCoverage: 0.4,
  requireOpenLoop: true,
  openLoopMarker: 'open loop:',
} as const);

export const PROACTIVE_ERRORS = Object.freeze({
  CONFIG: 'E_PROACTIVE_CONFIG',
  REQUEST: 'E_PROACTIVE_REQUEST',
  GATE: 'E_PROACTIVE_GATE',
} as const);

export class ProactiveError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ProactiveError';
    this.code = code;
    this.details = details;
  }
}

export type ProactiveSwitch = boolean | string | number | undefined | null;

export function resolveProactiveSwitch(value: ProactiveSwitch): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 0) return false;
    if (value === 1) return true;
    throw new ProactiveError(PROACTIVE_ERRORS.CONFIG, 'proactive switch number must be 0 or 1');
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  throw new ProactiveError(PROACTIVE_ERRORS.CONFIG, 'proactive switch must be a boolean or a recognized token');
}

export type ProactiveGate = (context: Readonly<{
  envelope: ReturnType<typeof normalizeProactiveRequest>['envelope'];
  message: string;
  sessionId: string;
  recalled: Readonly<{ local: number; remote: number; total: number }>;
}>) => unknown;

export interface ProactiveControllerOptions {
  readonly enabled?: boolean | string | number;
  readonly memory?: MemoryRuntime | null;
  readonly gate?: ProactiveGate | null;
  readonly sessionId?: string;
  readonly minConfidence?: number;
  readonly minTermCoverage?: number;
  readonly requireOpenLoop?: boolean;
  readonly ticket?: Readonly<{ schema: 'operon.memory.ticket/1'; token: string }> | null;
}

export interface ProactiveCensus {
  readonly disabled: number;
  readonly 'already-spoken': number;
  readonly 'low-confidence': number;
  readonly 'gate-declined': number;
  readonly speak: number;
  readonly total: number;
}

export interface ProactiveController {
  status(): Readonly<{ enabled: boolean; spoken: number; minConfidence: number }>;
  setEnabled(enabled: boolean): Readonly<{ enabled: boolean; spoken: number; minConfidence: number }>;
  consult(input: unknown): Promise<ProactiveDecision>;
  markSpoken(input: unknown): boolean;
  census(): ProactiveCensus;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'are', 'was',
  'will', 'would', 'should', 'could', 'into', 'about', 'your', 'you', 'our', 'their',
  'open', 'loop',
]);

function configError(message: string): never {
  throw new ProactiveError(PROACTIVE_ERRORS.CONFIG, message);
}

function wordCoverage(message: string, haystack: string, requireMarker: boolean): number {
  const marker = PROACTIVE_DEFAULTS.openLoopMarker;
  const lower = message.toLowerCase();
  const at = lower.indexOf(marker);
  if (requireMarker && at < 0) return -1;
  const target = at >= 0 ? lower.slice(at + marker.length) : lower;
  const terms = new Set(
    target.split(/[^a-z0-9]+/).filter((term) => term.length >= 3 && !STOP_WORDS.has(term)),
  );
  if (terms.size === 0) return 0;
  let hits = 0;
  for (const term of terms) if (haystack.includes(term)) hits += 1;
  return hits / terms.size;
}

function observationTerms(envelope: { text: string; changes: { controls: readonly { name: string; value?: string }[] } }): string {
  const controls = envelope.changes.controls
    .map((control) => `${control.name} ${control.value ?? ''}`)
    .join(' ');
  return `${envelope.text} ${controls}`.toLowerCase();
}

function validateKeyPart(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) configError(`${what} must be a non-empty string`);
  return value;
}

function validateDigest(value: unknown, what: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new ProactiveError(PROACTIVE_ERRORS.REQUEST, `${what} must be 64 lowercase hex characters`);
  }
  return value;
}

/**
 * Create a proactive controller. Disabled by default; options are closed and
 * validated eagerly so a malformed host configuration fails at construction.
 */
export function createProactiveController(options: unknown): ProactiveController {
  if (!isPlainObject(options)) configError('proactive controller needs an options object');
  const allowed = ['enabled', 'memory', 'gate', 'sessionId', 'minConfidence', 'minTermCoverage', 'requireOpenLoop', 'ticket'];
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) configError(`proactive controller options have unknown fields: ${unknown.join(', ')}`);
  let enabled = options.enabled === undefined ? false : resolveProactiveSwitch(options.enabled as ProactiveSwitch);
  const memory = options.memory === undefined || options.memory === null ? null : options.memory;
  if (memory !== null) {
    if (!isPlainObject(memory) || typeof memory.recall !== 'function' || typeof memory.propose !== 'function') {
      configError('proactive memory must implement recall and propose');
    }
  }
  const gate = options.gate === undefined || options.gate === null ? null : options.gate;
  if (gate !== null && typeof gate !== 'function') configError('proactive gate must be a function');
  const sessionId = options.sessionId === undefined ? 'default' : validateKeyPart(options.sessionId, 'proactive sessionId');
  if (sessionIdProblem(sessionId) !== null) configError('proactive sessionId is invalid');
  const minConfidence = options.minConfidence === undefined ? PROACTIVE_DEFAULTS.minConfidence : options.minConfidence;
  if (typeof minConfidence !== 'number' || !Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) {
    configError('proactive minConfidence must be in [0, 1]');
  }
  const minTermCoverage = options.minTermCoverage === undefined ? PROACTIVE_DEFAULTS.minTermCoverage : options.minTermCoverage;
  if (typeof minTermCoverage !== 'number' || !Number.isFinite(minTermCoverage) || minTermCoverage < 0 || minTermCoverage > 1) {
    configError('proactive minTermCoverage must be in [0, 1]');
  }
  const requireOpenLoop = options.requireOpenLoop === undefined ? PROACTIVE_DEFAULTS.requireOpenLoop : options.requireOpenLoop;
  if (typeof requireOpenLoop !== 'boolean') configError('proactive requireOpenLoop must be a boolean');

  const spoken = new Set<string>();
  const counts: Record<ProactiveStatus, number> = {
    disabled: 0, 'already-spoken': 0, 'low-confidence': 0, 'gate-declined': 0, speak: 0,
  };
  let ticket: Readonly<{ schema: 'operon.memory.ticket/1'; token: string }> | null = null;
  if (options.ticket !== undefined && options.ticket !== null) {
    if (!isPlainObject(options.ticket)) configError('proactive ticket must be an object');
    const ticketKeys = Object.keys(options.ticket);
    if (ticketKeys.some((key) => key !== 'schema' && key !== 'token')) configError('proactive ticket has unknown fields');
    if (options.ticket.schema !== 'operon.memory.ticket/1') configError('proactive ticket schema is invalid');
    if (typeof options.ticket.token !== 'string' || options.ticket.token.trim().length === 0
      || options.ticket.token.length > 512) configError('proactive ticket token is invalid');
    ticket = Object.freeze({ schema: 'operon.memory.ticket/1' as const, token: options.ticket.token });
  }
  const memoryRuntime = memory as MemoryRuntime | null;

  const status = (): Readonly<{ enabled: boolean; spoken: number; minConfidence: number }> => Object.freeze({
    enabled, spoken: spoken.size, minConfidence: minConfidence as number,
  });

  const ledgerKey = (sid: string, envelopeDigest: string, loopDigest: string): string =>
    `${sid}\u0000${envelopeDigest}\u0000${loopDigest}`;

  const decide = (base: {
    status: ProactiveStatus;
    envelopeDigest: string;
    recalled: { local: number; remote: number; total: number };
    loopDigest: string;
    message?: string;
  }): ProactiveDecision => {
    counts[base.status] += 1;
    const payload = {
      schema: PROACTIVE_DECISION_SCHEMA,
      status: base.status,
      envelopeDigest: base.envelopeDigest,
      recalled: base.recalled,
      loopDigest: base.loopDigest,
      ...(base.message === undefined ? {} : { message: base.message }),
    };
    return normalizeProactiveDecision(payload);
  };

  const recall = async (
    query: string,
    sid: string,
  ): Promise<{ local: number; remote: number; total: number }> => {
    if (memoryRuntime === null) return Object.freeze({ local: 0, remote: 0, total: 0 });
    try {
      const outcome = await memoryRuntime.recall({
        query,
        ticket,
        context: normalizeSessionContext({ sessionId: sid, scope: 'session' }),
      });
      if (!outcome.ok) return Object.freeze({ local: 0, remote: 0, total: 0 });
      let local = 0;
      let remote = 0;
      for (const item of outcome.items) {
        if (item.origin === 'local') local += 1;
        else remote += 1;
      }
      return Object.freeze({ local, remote, total: local + remote });
    } catch {
      return Object.freeze({ local: 0, remote: 0, total: 0 });
    }
  };

  const controller: ProactiveController = {
    status,
    setEnabled(next: boolean) {
      if (typeof next !== 'boolean') configError('proactive setEnabled expects a boolean');
      enabled = next;
      return status();
    },
    async consult(input: unknown): Promise<ProactiveDecision> {
      let request;
      try {
        request = normalizeProactiveRequest(input, runtimeHash);
      } catch (error) {
        throw new ProactiveError(
          PROACTIVE_ERRORS.REQUEST,
          error instanceof Error ? error.message : 'malformed proactive request',
        );
      }
      const sid = request.sessionId ?? sessionId;
      const envelopeDigest = request.envelope.digest;
      const loopDigest = runtimeHash({ envelopeDigest, message: request.message });
      const zero = Object.freeze({ local: 0, remote: 0, total: 0 });
      if (!enabled) return decide({ status: 'disabled', envelopeDigest, loopDigest, recalled: zero });
      const key = ledgerKey(sid, envelopeDigest, loopDigest);
      if (spoken.has(key)) return decide({ status: 'already-spoken', envelopeDigest, loopDigest, recalled: zero });
      if (request.envelope.visibility !== 'full' || request.confidence < (minConfidence as number)) {
        return decide({ status: 'low-confidence', envelopeDigest, loopDigest, recalled: zero });
      }
      const coverage = wordCoverage(request.message, observationTerms(request.envelope), requireOpenLoop as boolean);
      if (coverage < 0 || coverage < (minTermCoverage as number)) {
        return decide({ status: 'gate-declined', envelopeDigest, loopDigest, recalled: zero });
      }
      const recalled = await recall(request.query ?? request.message, sid);
      if (gate !== null) {
        let verdict: unknown;
        try {
          verdict = await (gate as ProactiveGate)(Object.freeze({
            envelope: request.envelope,
            message: request.message,
            sessionId: sid,
            recalled,
          }));
        } catch {
          return decide({ status: 'gate-declined', envelopeDigest, loopDigest, recalled });
        }
        const speaks = verdict === true || verdict === 'SPEAK' || verdict === 'speak';
        const silences = verdict === false || verdict === 'SILENT' || verdict === 'silent';
        if (!speaks && !silences) return decide({ status: 'gate-declined', envelopeDigest, loopDigest, recalled });
        if (silences) return decide({ status: 'gate-declined', envelopeDigest, loopDigest, recalled });
      }
      spoken.add(key);
      return decide({ status: 'speak', envelopeDigest, loopDigest, recalled, message: request.message });
    },
    markSpoken(input: unknown): boolean {
      if (!isPlainObject(input)) throw new ProactiveError(PROACTIVE_ERRORS.REQUEST, 'markSpoken needs an object');
      const unknown = Object.keys(input).filter((key) => !['sessionId', 'envelopeDigest', 'loopDigest'].includes(key));
      if (unknown.length > 0) throw new ProactiveError(PROACTIVE_ERRORS.REQUEST, 'markSpoken has unknown fields');
      const rawSid = input.sessionId;
      let sid = sessionId;
      if (rawSid !== undefined) {
        if (sessionIdProblem(rawSid) !== null) throw new ProactiveError(PROACTIVE_ERRORS.REQUEST, 'markSpoken sessionId is invalid');
        sid = rawSid as string;
      }
      const envelopeDigest = validateDigest(input.envelopeDigest, 'markSpoken envelopeDigest');
      const loopDigest = input.loopDigest === undefined
        ? runtimeHash({ envelopeDigest, message: '' })
        : validateDigest(input.loopDigest, 'markSpoken loopDigest');
      const key = ledgerKey(sid, envelopeDigest, loopDigest);
      if (spoken.has(key)) return false;
      spoken.add(key);
      return true;
    },
    census(): ProactiveCensus {
      const snapshot = {
        ...counts,
        total: PROACTIVE_STATUSES.reduce((sum, statusName) => sum + counts[statusName], 0),
      };
      return Object.freeze(snapshot);
    },
  };
  return Object.freeze(controller);
}
