// Browser runtime: the enforced layer between a model-driven step and a
// provider session.
//
// The runtime owns everything a provider must not decide: closed action
// validation, origin policy, element-reference freshness, secret resolution
// and redaction, observation and text bounds, the action budget, per-call
// timeouts and a digest-chained trace. Observations returned to callers are
// frozen copies, and every failure records a named code in the trace.

import {
  BROWSER_ERRORS,
  BROWSER_LIMITS,
  BROWSER_SNAPSHOT_SCHEMA,
  browserActionProblem,
  browserObservationProblem,
  browserOrigin,
  browserScreenshotProblem,
  clipBrowserText,
  findBrowserNodes,
  type BrowserAction,
  type BrowserNode,
  type BrowserNodeMatch,
  type BrowserObservation,
  type BrowserOpenOptions,
  type BrowserProvider,
  type BrowserScreenshot,
  type BrowserScrollDirection,
  type BrowserSession,
  type BrowserViewport,
} from '@agentix-e/operon-specs';
import { BrowserError, toBrowserError } from './errors.js';
import { BROWSER_TRACE_GENESIS, digestValue } from './hash.js';

const SCROLL_DEFAULT_PX = 600;
const BROWSER_SECRET_KEYS = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const BROWSER_NODE_NAME_MAX = BROWSER_LIMITS.maxNameChars;

export interface BrowserRuntimeOptions {
  readonly provider: BrowserProvider;
  /** Exact origins allowed for page content; omitted means no origin policy. */
  readonly allowedOrigins?: readonly string[];
  /** Secret name to value; values are typed on request and never traced. */
  readonly secrets?: Readonly<Record<string, string>>;
  readonly maxActions?: number;
  readonly maxNodes?: number;
  readonly maxTextChars?: number;
  readonly actionTimeoutMs?: number;
  /**
   * Re-resolve a fresh element reference once by its (role, name) descriptor
   * after a missing or non-interactable interaction failure; default true.
   */
  readonly healSelectors?: boolean;
}

export interface BrowserTraceEntry {
  readonly index: number;
  readonly action: string;
  readonly ok: boolean;
  readonly url: string | null;
  readonly observationDigest: string | null;
  readonly error: string | null;
  /** Fresh reference a healed interaction was re-targeted to; null otherwise. */
  readonly healed: string | null;
  readonly prevDigest: string;
  readonly digest: string;
}

export interface BrowserTraceReport {
  readonly ok: boolean;
  readonly brokenIndex: number | null;
  readonly head: string;
}

export interface BrowserObserved {
  readonly observation: BrowserObservation;
  readonly digest: string;
}

export interface BrowserActed extends BrowserObserved {
  readonly index: number;
  /** Present only for a validated `screenshot` action: one bounded viewport image. */
  readonly screenshot?: BrowserScreenshot;
}

export interface BrowserStats {
  readonly actions: number;
  readonly observations: number;
  readonly failures: number;
  readonly secretsTyped: number;
  /** Interactions that succeeded only after re-resolving their reference. */
  readonly healed: number;
}

interface RefDescriptor {
  readonly role: string;
  readonly name: string;
}

export interface BrowserRunner {
  observe(): Promise<BrowserObserved>;
  /** Search the last observation's nodes for a case-insensitive substring. */
  find(query: string, limit?: number): readonly BrowserNodeMatch[];
  act(action: unknown): Promise<BrowserActed>;
  trace(): readonly BrowserTraceEntry[];
  verifyTrace(): BrowserTraceReport;
  stats(): BrowserStats;
  close(): Promise<void>;
}

export interface BrowserRuntime {
  open(options?: BrowserOpenOptions): Promise<BrowserRunner>;
}

function intOption(name: string, value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new TypeError(`browser ${name} must be an integer ${min}..${max}`);
  }
  return value as number;
}

function boolOption(name: string, value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new TypeError(`browser ${name} must be a boolean`);
  return value;
}

function normalizeOrigins(raw: unknown): Set<string> | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) throw new TypeError('browser allowedOrigins must be an array of origins');
  const origins = new Set<string>();
  for (const entry of raw) {
    const origin = browserOrigin(entry);
    if (origin === null) throw new TypeError(`browser allowedOrigin ${JSON.stringify(entry)} is not an http(s) origin`);
    origins.add(origin);
  }
  return origins;
}

function normalizeSecrets(raw: unknown): Map<string, string> {
  const secrets = new Map<string, string>();
  if (raw === undefined) return secrets;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('browser secrets must be a plain object');
  }
  for (const [name, value] of Object.entries(raw)) {
    if (!BROWSER_SECRET_KEYS.test(name)) throw new TypeError(`browser secret name ${JSON.stringify(name)} is invalid`);
    if (typeof value !== 'string' || value === '') throw new TypeError(`browser secret ${name} must be a non-empty string`);
    if (value.length > BROWSER_LIMITS.maxTextLength) {
      throw new TypeError(`browser secret ${name} must be at most ${BROWSER_LIMITS.maxTextLength} characters`);
    }
    secrets.set(name, value);
  }
  return secrets;
}

function normalizeViewport(raw: unknown): BrowserViewport | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('browser viewport must be an object');
  }
  const record = raw as Record<string, unknown>;
  const { width, height } = record;
  const { minViewport, maxViewport } = BROWSER_LIMITS;
  if (!Number.isInteger(width) || (width as number) < minViewport.width || (width as number) > maxViewport.width) {
    throw new TypeError(`browser viewport width must be an integer ${minViewport.width}..${maxViewport.width}`);
  }
  if (!Number.isInteger(height) || (height as number) < minViewport.height || (height as number) > maxViewport.height) {
    throw new TypeError(`browser viewport height must be an integer ${minViewport.height}..${maxViewport.height}`);
  }
  return Object.freeze({ width: width as number, height: height as number });
}

function hasSessionMethods(target: unknown): target is BrowserSession {
  if (target === null || typeof target !== 'object') return false;
  const record = target as Record<string, unknown>;
  return ['act', 'observe', 'close'].every((name) => typeof record[name] === 'function');
}

function timeoutGuard<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new BrowserError(BROWSER_ERRORS.TIMEOUT, `browser ${label} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, guard]).finally(() => {
    clearTimeout(timer);
  });
}

function summaryOf(action: BrowserAction, amount?: number, secret?: { name: string; length: number }): string {
  if (action.kind === 'navigate') return `navigate ${action.url}`;
  if (action.kind === 'click') return `click ${action.ref}`;
  if (action.kind === 'type') {
    if (secret !== undefined) return `type ${action.ref} secret:${secret.name}(${secret.length})`;
    return `type ${action.ref} text(${(action.text as string).length})`;
  }
  if (action.kind === 'press') return `press ${action.key}`;
  if (action.kind === 'scroll') return `scroll ${action.direction} ${amount as number}`;
  if (action.kind === 'tab') {
    if (action.op === 'open') return `tab open ${action.url}`;
    return `tab ${action.op} ${action.index}`;
  }
  return 'back';
}

/** Canonical digest of one validated observation. */
export function browserObservationDigest(observation: BrowserObservation): string {
  return digestValue(observation);
}

function traceDigestOf(entry: Omit<BrowserTraceEntry, 'digest'>): string {
  return digestValue({
    index: entry.index,
    action: entry.action,
    ok: entry.ok,
    url: entry.url,
    observationDigest: entry.observationDigest,
    error: entry.error,
    healed: entry.healed,
    prevDigest: entry.prevDigest,
  });
}

/** Recompute a trace chain; the first broken link is reported by index. */
export function verifyBrowserTrace(entries: readonly BrowserTraceEntry[]): BrowserTraceReport {
  let prev = BROWSER_TRACE_GENESIS;
  for (const [index, entry] of entries.entries()) {
    const expected = traceDigestOf({
      index,
      action: entry.action,
      ok: entry.ok,
      url: entry.url,
      observationDigest: entry.observationDigest,
      error: entry.error,
      healed: entry.healed,
      prevDigest: prev,
    });
    if (entry.index !== index || entry.prevDigest !== prev || entry.digest !== expected) {
      return Object.freeze({ ok: false, brokenIndex: index, head: prev });
    }
    prev = entry.digest;
  }
  return Object.freeze({ ok: true, brokenIndex: null, head: prev });
}

function normalizeObservation(
  raw: BrowserObservation,
  maxNodes: number,
  maxTextChars: number,
  secrets: ReadonlyMap<string, string>,
): BrowserObservation {
  const pairs = [...secrets.entries()];
  const redact = (value: string): string => {
    let out = value;
    for (const [name, secretValue] of pairs) {
      if (out.includes(secretValue)) out = out.split(secretValue).join(`<secret:${name}>`);
    }
    return out;
  };
  let truncated = raw.truncated;
  const title = clipBrowserText(redact(raw.title), BROWSER_NODE_NAME_MAX);
  truncated = truncated || title.truncated;
  const text = clipBrowserText(redact(raw.text), maxTextChars);
  truncated = truncated || text.truncated;
  const nodes: BrowserNode[] = [];
  for (const node of raw.nodes) {
    if (nodes.length >= maxNodes) {
      truncated = true;
      break;
    }
    const role = clipBrowserText(redact(node.role), BROWSER_NODE_NAME_MAX);
    const name = clipBrowserText(redact(node.name), BROWSER_NODE_NAME_MAX);
    let value: { text: string; truncated: boolean } | null = null;
    if (node.value !== undefined) value = clipBrowserText(redact(node.value), BROWSER_NODE_NAME_MAX);
    if (role.truncated || name.truncated) truncated = true;
    if (value !== null && value.truncated) truncated = true;
    const built: { ref: string; depth: number; role: string; name: string; value?: string; disabled?: boolean } = {
      ref: node.ref,
      depth: node.depth,
      role: role.text,
      name: name.text,
    };
    if (value !== null) built.value = value.text;
    if (node.disabled !== undefined) built.disabled = node.disabled;
    nodes.push(Object.freeze(built));
  }
  return Object.freeze({
    schema: BROWSER_SNAPSHOT_SCHEMA,
    url: raw.url,
    title: title.text,
    nodes: Object.freeze(nodes),
    text: text.text,
    truncated,
  });
}

export function createBrowserRuntime(options: BrowserRuntimeOptions): BrowserRuntime {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('browser runtime options must be an object');
  }
  const provider = options.provider;
  if (provider === null || typeof provider !== 'object' || typeof provider.open !== 'function') {
    throw new TypeError('browser runtime needs a provider implementing open(options)');
  }
  const allowedOrigins = normalizeOrigins(options.allowedOrigins);
  const secrets = normalizeSecrets(options.secrets);
  const maxActions = intOption('maxActions', options.maxActions, BROWSER_LIMITS.maxActions, 1, 1000);
  const maxNodes = intOption('maxNodes', options.maxNodes, BROWSER_LIMITS.maxNodes, 1, 1000);
  const maxTextChars = intOption('maxTextChars', options.maxTextChars, BROWSER_LIMITS.maxTextChars, 1, 100000);
  const actionTimeoutMs = intOption('actionTimeoutMs', options.actionTimeoutMs, BROWSER_LIMITS.actionTimeoutMs, 1, 120000);
  const healSelectors = boolOption('healSelectors', options.healSelectors, true);

  return {
    async open(openOptions?: BrowserOpenOptions): Promise<BrowserRunner> {
      if (openOptions !== undefined && (openOptions === null || typeof openOptions !== 'object')) {
        throw new TypeError('browser open options must be an object');
      }
      const viewport = normalizeViewport(openOptions?.viewport);
      const request: BrowserOpenOptions = {
        maxNodes,
        maxTextChars,
        ...(viewport === undefined ? {} : { viewport }),
      };
      let session: BrowserSession;
      try {
        const opened = await timeoutGuard(Promise.resolve().then(() => provider.open(request)), actionTimeoutMs, 'open');
        if (!hasSessionMethods(opened)) {
          throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, 'browser provider returned an invalid session');
        }
        session = opened;
      } catch (error) {
        throw toBrowserError(error, BROWSER_ERRORS.PROVIDER_FAILED, 'browser open failed');
      }

      let closed = false;
      let actions = 0;
      let observations = 0;
      let failures = 0;
      let secretsTyped = 0;
      let healedCount = 0;
      let lastRefs = new Set<string>();
      let lastDescriptors = new Map<string, RefDescriptor>();
      let lastNodes: readonly BrowserNode[] = Object.freeze([]);
      const entries: BrowserTraceEntry[] = [];
      let head = BROWSER_TRACE_GENESIS;

      const ensureOpen = (): void => {
        if (closed) throw new BrowserError(BROWSER_ERRORS.SESSION_CLOSED, 'browser session is closed');
      };

      const record = (
        action: string,
        ok: boolean,
        url: string | null,
        observationDigest: string | null,
        error: string | null,
        healed: string | null,
      ): BrowserTraceEntry => {
        const index = entries.length;
        const digest = traceDigestOf({
          index, action, ok, url, observationDigest, error, healed, prevDigest: head,
        });
        const entry: BrowserTraceEntry = Object.freeze({
          index, action, ok, url, observationDigest, error, healed, prevDigest: head, digest,
        });
        entries.push(entry);
        head = digest;
        return entry;
      };

      const clearRefs = (): void => {
        lastRefs = new Set<string>();
        lastDescriptors = new Map<string, RefDescriptor>();
      };

      const ensureAllowedOrigin = (url: string): void => {
        if (allowedOrigins === null || url === 'about:blank') return;
        const origin = browserOrigin(url);
        if (origin === null || !allowedOrigins.has(origin)) {
          throw new BrowserError(
            BROWSER_ERRORS.NAVIGATION_BLOCKED,
            `navigation left allowed origins: ${url}`,
          );
        }
      };

      const acceptObservation = (raw: unknown): BrowserObserved => {
        const problem = browserObservationProblem(raw);
        if (problem !== null) throw new BrowserError(BROWSER_ERRORS.OBSERVATION_INVALID, problem);
        const observation = normalizeObservation(raw as BrowserObservation, maxNodes, maxTextChars, secrets);
        ensureAllowedOrigin(observation.url);
        observations += 1;
        lastRefs = new Set(observation.nodes.map((node) => node.ref));
        lastDescriptors = new Map(observation.nodes.map((node) => [node.ref, { role: node.role, name: node.name }]));
        lastNodes = observation.nodes;
        return { observation, digest: browserObservationDigest(observation) };
      };

      /** Re-resolve one descriptor on a fresh observation; null when ambiguous or unavailable. */
      const healRef = async (ref: string): Promise<string | null> => {
        // Only fresh references are healable, so the descriptor is always present.
        const descriptor = lastDescriptors.get(ref) as RefDescriptor;
        let observation: BrowserObservation;
        try {
          const raw = await timeoutGuard(Promise.resolve().then(() => session.observe()), actionTimeoutMs, 'observe');
          if (browserObservationProblem(raw) !== null) return null;
          observation = normalizeObservation(raw as BrowserObservation, maxNodes, maxTextChars, secrets);
          ensureAllowedOrigin(observation.url);
        } catch {
          return null;
        }
        const matches = observation.nodes.filter(
          (node) => node.role === descriptor.role && node.name === descriptor.name,
        );
        if (matches.length !== 1) return null;
        return (matches[0] as BrowserNode).ref;
      };

      const requireRef = (ref: string): void => {
        if (!lastRefs.has(ref)) {
          throw new BrowserError(
            BROWSER_ERRORS.REF_STALE,
            `element ref ${ref} is not in the last observation; observe before acting`,
          );
        }
      };

      return {
        find(query: string, limit?: number): readonly BrowserNodeMatch[] {
          return Object.freeze(findBrowserNodes(lastNodes, query, limit));
        },

        async observe(): Promise<BrowserObserved> {
          ensureOpen();
          try {
            const raw = await timeoutGuard(Promise.resolve().then(() => session.observe()), actionTimeoutMs, 'observe');
            return acceptObservation(raw);
          } catch (error) {
            throw toBrowserError(error, BROWSER_ERRORS.PROVIDER_FAILED, 'browser observe failed');
          }
        },

        async act(action: unknown): Promise<BrowserActed> {
          ensureOpen();
          const problem = browserActionProblem(action);
          if (problem !== null) throw new BrowserError(BROWSER_ERRORS.ACTION_INVALID, problem);
          const valid = action as BrowserAction;
          if (actions >= maxActions) {
            throw new BrowserError(BROWSER_ERRORS.ACTION_LIMIT, `browser session reached the ${maxActions}-action limit`);
          }
          if (valid.kind === 'screenshot') {
            const capture = session.screenshot;
            if (typeof capture !== 'function') {
              throw new BrowserError(
                BROWSER_ERRORS.SCREENSHOT_UNSUPPORTED,
                'browser provider does not implement screenshot()',
              );
            }
            actions += 1;
            try {
              const rawShot = await timeoutGuard(
                Promise.resolve().then(() => capture.call(session)),
                actionTimeoutMs,
                'screenshot',
              );
              const problem = browserScreenshotProblem(rawShot);
              if (problem !== null) {
                throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, `browser screenshot invalid: ${problem}`);
              }
              const shot = Object.freeze({ ...(rawShot as BrowserScreenshot) });
              const rawObs = await timeoutGuard(Promise.resolve().then(() => session.observe()), actionTimeoutMs, 'observe');
              const observed = acceptObservation(rawObs);
              const summary = `screenshot ${shot.width}x${shot.height} ${shot.mime} ${shot.bytes}b`;
              const entry = record(summary, true, observed.observation.url, observed.digest, null, null);
              return { observation: observed.observation, digest: observed.digest, index: entry.index, screenshot: shot };
            } catch (error) {
              failures += 1;
              clearRefs();
              const mapped = toBrowserError(error, BROWSER_ERRORS.PROVIDER_FAILED, 'browser screenshot failed');
              record('screenshot', false, null, null, mapped.code, null);
              throw mapped;
            }
          }
          let providerAction: BrowserAction;
          let summary: string;
          let typedSecret: string | null = null;
          let healTarget: { readonly ref: string; readonly retarget: (ref: string) => BrowserAction } | null = null;
          if (valid.kind === 'navigate') {
            const origin = browserOrigin(valid.url);
            if (allowedOrigins !== null && (origin === null || !allowedOrigins.has(origin))) {
              throw new BrowserError(BROWSER_ERRORS.ORIGIN_NOT_ALLOWED, `origin of ${valid.url} is not allowed`);
            }
            providerAction = { kind: 'navigate', url: valid.url };
            summary = summaryOf(valid);
          } else if (valid.kind === 'click') {
            requireRef(valid.ref);
            providerAction = { kind: 'click', ref: valid.ref };
            healTarget = { ref: valid.ref, retarget: (ref) => ({ kind: 'click', ref }) };
            summary = summaryOf(valid);
          } else if (valid.kind === 'type') {
            requireRef(valid.ref);
            let text: string;
            if (valid.secret !== undefined) {
              const value = secrets.get(valid.secret);
              if (value === undefined) {
                throw new BrowserError(BROWSER_ERRORS.SECRET_UNKNOWN, `unknown browser secret ${valid.secret}`);
              }
              text = value;
              typedSecret = valid.secret;
              summary = summaryOf(valid, undefined, { name: valid.secret, length: value.length });
            } else {
              text = valid.text as string;
              summary = summaryOf(valid);
            }
            providerAction = { kind: 'type', ref: valid.ref, text };
            healTarget = { ref: valid.ref, retarget: (ref) => ({ kind: 'type', ref, text }) };
          } else if (valid.kind === 'press') {
            providerAction = { kind: 'press', key: valid.key };
            summary = summaryOf(valid);
          } else if (valid.kind === 'scroll') {
            const direction: BrowserScrollDirection = valid.direction;
            const amount = valid.amount ?? SCROLL_DEFAULT_PX;
            providerAction = { kind: 'scroll', direction, amount };
            summary = summaryOf(valid, amount);
          } else if (valid.kind === 'tab') {
            if (valid.op === 'open') {
              const origin = browserOrigin(valid.url);
              if (allowedOrigins !== null && (origin === null || !allowedOrigins.has(origin))) {
                throw new BrowserError(BROWSER_ERRORS.ORIGIN_NOT_ALLOWED, `origin of ${valid.url} is not allowed`);
              }
              providerAction = { kind: 'tab', op: 'open', url: valid.url };
            } else {
              providerAction = { kind: 'tab', op: valid.op, index: valid.index };
            }
            summary = summaryOf(valid);
          } else {
            providerAction = { kind: 'back' };
            summary = summaryOf(valid);
          }

          const attempt = async (next: BrowserAction): Promise<BrowserObserved> => {
            const raw = await timeoutGuard(
              Promise.resolve().then(() => session.act(next)),
              actionTimeoutMs,
              'act',
            );
            return acceptObservation(raw);
          };

          actions += 1;
          try {
            let observed: BrowserObserved;
            let healedRef: string | null = null;
            try {
              observed = await attempt(providerAction);
            } catch (error) {
              const mapped = toBrowserError(error, BROWSER_ERRORS.PROVIDER_FAILED, 'browser act failed');
              const healable = mapped.code === BROWSER_ERRORS.ELEMENT_MISSING
                || mapped.code === BROWSER_ERRORS.NOT_INTERACTABLE;
              if (!(healSelectors && healTarget !== null && healable)) throw mapped;
              const freshRef = await healRef(healTarget.ref);
              if (freshRef === null) throw mapped;
              observed = await attempt(healTarget.retarget(freshRef));
              healedRef = freshRef;
            }
            if (typedSecret !== null) secretsTyped += 1;
            if (healedRef !== null) healedCount += 1;
            const entry = record(summary, true, observed.observation.url, observed.digest, null, healedRef);
            return { observation: observed.observation, digest: observed.digest, index: entry.index };
          } catch (error) {
            failures += 1;
            clearRefs();
            const mapped = toBrowserError(error, BROWSER_ERRORS.PROVIDER_FAILED, 'browser act failed');
            record(summary, false, null, null, mapped.code, null);
            throw mapped;
          }
        },

        trace(): readonly BrowserTraceEntry[] {
          return Object.freeze(entries.slice());
        },

        verifyTrace(): BrowserTraceReport {
          return verifyBrowserTrace(entries);
        },

        stats(): BrowserStats {
          return Object.freeze({ actions, observations, failures, secretsTyped, healed: healedCount });
        },

        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          try {
            await timeoutGuard(Promise.resolve().then(() => session.close()), actionTimeoutMs, 'close');
          } catch (error) {
            throw toBrowserError(error, BROWSER_ERRORS.PROVIDER_FAILED, 'browser close failed');
          }
        },
      };
    },
  };
}
