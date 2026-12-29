// Merge-callback bus for skill repositories.
//
// Verifies GitHub (X-Hub-Signature-256 HMAC) and GitLab (X-Gitlab-Token)
// webhooks, publishes only merged-to-main events, deduplicates by delivery id
// with payload conflict detection, assigns monotonic sequence numbers and HLC
// keys, and exposes resumable SSE frames. A node callback applies events
// idempotently through an injected convergence function.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { hash } from '../hash.js';

export const CALLBACK_PROVIDERS = Object.freeze(['github', 'github-enterprise', 'gitlab', 'gitlab-ee'] as const);
export type CallbackProvider = (typeof CALLBACK_PROVIDERS)[number];

export interface CallbackConfig {
  readonly provider: CallbackProvider;
  readonly webhookSecretRef: string;
  readonly mainBranch?: string;
  readonly nodeId?: string;
}

export interface CallbackEnvelope {
  readonly results: readonly unknown[];
  readonly applied: readonly { readonly kind: string; readonly branch: string; readonly sha: string }[];
  readonly degraded: readonly string[];
  readonly checks: Readonly<Record<string, unknown>>;
  readonly explain: string;
}

export interface SkillMergeEvent {
  readonly seq: number;
  readonly id: string;
  readonly type: 'skill.merge';
  readonly provider: string;
  readonly branch: string;
  readonly sha: string;
  readonly deliveryId: string;
  readonly envelope: CallbackEnvelope;
}

export interface WebhookResponse {
  readonly ok: boolean;
  readonly published: boolean;
  readonly duplicate: boolean;
  readonly event: SkillMergeEvent | null;
  readonly reason: string | null;
  readonly code: string | null;
  readonly message: string | null;
}

export interface WebhookSecretResolver {
  (ref: string): string;
}

export interface NodeConvergence {
  (nodeId: string, event: SkillMergeEvent): Promise<{ readonly headDigest: string }> | { readonly headDigest: string };
}

export interface CallbackBusOptions {
  readonly config: CallbackConfig;
  readonly secretFor: WebhookSecretResolver;
  readonly converge?: NodeConvergence;
  readonly now?: () => number;
}

export interface NodeCallbackResult {
  readonly ok: boolean;
  readonly applied: boolean;
  readonly duplicate: boolean;
  readonly headDigest: string | null;
  readonly code: string | null;
  readonly message: string | null;
}

export interface CallbackBus {
  receiveWebhook(headers: Readonly<Record<string, string | undefined>>, rawBody: string | Uint8Array): Promise<WebhookResponse>;
  events(): readonly SkillMergeEvent[];
  sseStream(lastEventId?: string | null): string;
  onNodeCallback(nodeId: string, event: SkillMergeEvent): Promise<NodeCallbackResult>;
}

/** Monotonic HLC key: timestamp, sequence and node id in sortable hex form. */
export function hlcKey(timestampMs: number, seq: number, nodeId = 'node'): string {
  if (!Number.isFinite(timestampMs) || timestampMs < 0) throw new TypeError('timestampMs must be a non-negative finite number');
  if (!Number.isInteger(seq) || seq < 0) throw new TypeError('seq must be a non-negative integer');
  if (typeof nodeId !== 'string' || nodeId.length === 0) throw new TypeError('nodeId must be a non-empty string');
  return `${Math.trunc(timestampMs).toString(16).padStart(12, '0')}-${seq.toString(16).padStart(4, '0')}-${nodeId}`;
}

/** Parse the SSE `Last-Event-ID` cursor; null when absent or malformed. */
export function parseSseCursor(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Return events with seq greater than the cursor (all events for null). */
export function resumeEvents(events: readonly SkillMergeEvent[], cursor: number | null): readonly SkillMergeEvent[] {
  if (!Array.isArray(events)) return Object.freeze([]);
  return Object.freeze(events.filter((event) => cursor === null || event.seq > cursor));
}

/** Encode one SSE frame: id is the sequence, data is the five-key envelope. */
export function encodeSseFrame(event: SkillMergeEvent): string {
  if (event === null || typeof event !== 'object' || !Number.isInteger(event.seq) || event.seq <= 0) {
    throw new TypeError('SSE frame requires an event with a positive sequence');
  }
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event.envelope)}\n\n`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const headerOf = (headers: Readonly<Record<string, string | undefined>>, name: string): string | undefined => {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) {
      const value = headers[key];
      return typeof value === 'string' ? value : undefined;
    }
  }
  return undefined;
};

const safeEqual = (a: string, b: string): boolean => {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
};

const reject = (code: string, message: string, duplicate = false): WebhookResponse => Object.freeze({
  ok: false, published: false, duplicate, event: null, reason: null, code, message,
});

const accepted = (
  published: boolean,
  duplicate: boolean,
  event: SkillMergeEvent | null,
  reason: string | null,
): WebhookResponse => Object.freeze({
  ok: true, published, duplicate, event, reason, code: null, message: null,
});

/**
 * Create the merge-callback bus. The webhook secret is resolved only inside
 * signature verification and never stored, logged or placed in an event.
 */
export function createCallbackBus(options: CallbackBusOptions): CallbackBus {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new NodeError(NODE_ERRORS.CALLBACK_INVALID, 'callback bus options must be an object');
  }
  const { config, secretFor } = options;
  if (!isObject(config)) throw new NodeError(NODE_ERRORS.CALLBACK_INVALID, 'callback config must be an object');
  if (typeof config.provider !== 'string' || !(CALLBACK_PROVIDERS as readonly string[]).includes(config.provider)) {
    throw new NodeError(NODE_ERRORS.CALLBACK_INVALID, `unknown callback provider ${String(config.provider)}`);
  }
  if (typeof config.webhookSecretRef !== 'string' || config.webhookSecretRef.length === 0) {
    throw new NodeError(NODE_ERRORS.CALLBACK_INVALID, 'webhookSecretRef must be a non-empty reference');
  }
  if (typeof secretFor !== 'function') throw new NodeError(NODE_ERRORS.CALLBACK_INVALID, 'secretFor must be a function');
  const provider = config.provider as CallbackProvider;
  const family: 'github' | 'gitlab' = provider === 'github' || provider === 'github-enterprise' ? 'github' : 'gitlab';
  const mainBranch = config.mainBranch ?? 'main';
  const nodeId = config.nodeId ?? 'node';
  const clock = options.now ?? (() => Date.now());

  const events: SkillMergeEvent[] = [];
  const deliveries = new Map<string, { bodyDigest: string; response: WebhookResponse }>();
  const nodes = new Map<string, { lastSeq: number; headDigest: string }>();
  let lastSeq = 0;
  let lastMs = 0;

  const remember = (deliveryId: string, bodyDigest: string, response: WebhookResponse): WebhookResponse => {
    deliveries.set(deliveryId, { bodyDigest, response });
    return response;
  };

  const publish = (
    deliveryId: string,
    branch: string,
    sha: string,
    bodyDigest: string,
  ): WebhookResponse => {
    lastSeq += 1;
    const ms = Math.max(clock(), lastMs);
    lastMs = ms;
    const envelope: CallbackEnvelope = Object.freeze({
      results: Object.freeze([]),
      applied: Object.freeze([Object.freeze({ kind: 'skill.projection', branch, sha })]),
      degraded: Object.freeze([]),
      checks: Object.freeze({ hlc: hlcKey(ms, lastSeq, nodeId), merge: true, deliveryId }),
      explain: `merged ${sha} into ${branch}`,
    });
    const event: SkillMergeEvent = Object.freeze({
      seq: lastSeq,
      id: deliveryId,
      type: 'skill.merge',
      provider,
      branch,
      sha,
      deliveryId,
      envelope,
    });
    events.push(event);
    return remember(deliveryId, bodyDigest, accepted(true, false, event, null));
  };

  return Object.freeze({
    async receiveWebhook(
      headers: Readonly<Record<string, string | undefined>>,
      rawBody: string | Uint8Array,
    ): Promise<WebhookResponse> {
      if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
        return reject(NODE_ERRORS.CALLBACK_INVALID, 'headers must be an object');
      }
      const bodyText = typeof rawBody === 'string'
        ? rawBody
        : rawBody instanceof Uint8Array ? Buffer.from(rawBody).toString('utf8') : null;
      if (bodyText === null) return reject(NODE_ERRORS.CALLBACK_INVALID, 'raw body must be a string or bytes');

      let secret: string;
      try {
        secret = secretFor(config.webhookSecretRef);
      } catch (error) {
        return reject(NODE_ERRORS.CALLBACK_INVALID, `webhook secret unavailable: ${(error as Error).message}`);
      }
      if (typeof secret !== 'string' || secret.length === 0) {
        return reject(NODE_ERRORS.CALLBACK_INVALID, 'webhook secret resolver returned an empty secret');
      }

      if (family === 'github') {
        const signature = headerOf(headers, 'x-hub-signature-256');
        if (signature === undefined || !signature.startsWith('sha256=')) {
          return reject(NODE_ERRORS.CALLBACK_SIGNATURE, 'missing sha256 webhook signature');
        }
        const expected = createHmac('sha256', secret).update(bodyText).digest('hex');
        if (!safeEqual(signature.slice('sha256='.length), expected)) {
          return reject(NODE_ERRORS.CALLBACK_SIGNATURE, 'webhook signature does not match');
        }
      } else {
        const token = headerOf(headers, 'x-gitlab-token');
        if (token === undefined || !safeEqual(token, secret)) {
          return reject(NODE_ERRORS.CALLBACK_SIGNATURE, 'gitlab webhook token does not match');
        }
      }

      const bodyDigest = hash(bodyText);
      const deliveryHeader = family === 'github'
        ? headerOf(headers, 'x-github-delivery')
        : headerOf(headers, 'x-gitlab-event-uuid');
      if (family === 'github' && (deliveryHeader === undefined || deliveryHeader.length === 0)) {
        return reject(NODE_ERRORS.CALLBACK_INVALID, 'github delivery id header is missing');
      }
      const deliveryId = deliveryHeader !== undefined && deliveryHeader.length > 0
        ? deliveryHeader
        : `gitlab:${bodyDigest.slice(0, 24)}`;

      const prior = deliveries.get(deliveryId);
      if (prior !== undefined) {
        if (prior.bodyDigest !== bodyDigest) {
          return reject(NODE_ERRORS.CALLBACK_CONFLICT, `delivery ${deliveryId} was reused with a different payload`);
        }
        // A re-delivery is acknowledged without publishing again.
        return Object.freeze({ ...prior.response, published: false, duplicate: true });
      }

      let body: unknown;
      try {
        body = JSON.parse(bodyText);
      } catch (error) {
        return reject(NODE_ERRORS.CALLBACK_INVALID, `webhook body is not JSON: ${(error as Error).message}`);
      }
      if (!isObject(body)) return reject(NODE_ERRORS.CALLBACK_INVALID, 'webhook body must be a JSON object');

      let branch: string | null = null;
      let sha: string | null = null;
      if (family === 'github') {
        const eventName = headerOf(headers, 'x-github-event');
        if (eventName !== 'pull_request') {
          return remember(deliveryId, bodyDigest, accepted(false, false, null, 'ignored-event'));
        }
        const pull = body.pull_request;
        if (body.action !== 'closed' || !isObject(pull) || pull.merged !== true) {
          return remember(deliveryId, bodyDigest, accepted(false, false, null, 'not-merged'));
        }
        const base = isObject(pull.base) ? pull.base.ref : undefined;
        const candidateSha = pull.merge_commit_sha ?? (isObject(pull.head) ? pull.head.sha : undefined);
        if (typeof base !== 'string' || base.length === 0) {
          return reject(NODE_ERRORS.CALLBACK_INVALID, 'pull_request base ref is missing');
        }
        if (typeof candidateSha !== 'string' || candidateSha.length === 0) {
          return reject(NODE_ERRORS.CALLBACK_INVALID, 'pull_request merge sha is missing');
        }
        branch = base;
        sha = candidateSha;
      } else {
        const eventName = headerOf(headers, 'x-gitlab-event');
        if (eventName !== undefined && eventName !== 'Merge Request Hook') {
          return remember(deliveryId, bodyDigest, accepted(false, false, null, 'ignored-event'));
        }
        const attributes = body.object_attributes;
        if (body.object_kind !== 'merge_request' || !isObject(attributes) || attributes.state !== 'merged') {
          return remember(deliveryId, bodyDigest, accepted(false, false, null, 'not-merged'));
        }
        const target = attributes.target_branch;
        const lastCommit = body.last_commit;
        const candidateSha = attributes.merge_commit_sha ?? (isObject(lastCommit) ? lastCommit.id : undefined);
        if (typeof target !== 'string' || target.length === 0) {
          return reject(NODE_ERRORS.CALLBACK_INVALID, 'merge_request target branch is missing');
        }
        if (typeof candidateSha !== 'string' || candidateSha.length === 0) {
          return reject(NODE_ERRORS.CALLBACK_INVALID, 'merge_request merge sha is missing');
        }
        branch = target;
        sha = candidateSha;
      }
      if (branch !== mainBranch) {
        return remember(deliveryId, bodyDigest, accepted(false, false, null, 'non-main-branch'));
      }
      return publish(deliveryId, branch, sha, bodyDigest);
    },

    events(): readonly SkillMergeEvent[] {
      return Object.freeze([...events]);
    },

    sseStream(lastEventId = null): string {
      const cursor = parseSseCursor(lastEventId);
      return resumeEvents(events, cursor).map((event) => encodeSseFrame(event)).join('');
    },

    async onNodeCallback(nodeId: string, event: SkillMergeEvent): Promise<NodeCallbackResult> {
      if (typeof nodeId !== 'string' || nodeId.length === 0) {
        return Object.freeze({
          ok: false, applied: false, duplicate: false, headDigest: null,
          code: NODE_ERRORS.CALLBACK_INVALID, message: 'nodeId must be a non-empty string',
        });
      }
      if (!isObject(event) || !Number.isInteger(event.seq) || event.seq <= 0) {
        return Object.freeze({
          ok: false, applied: false, duplicate: false, headDigest: null,
          code: NODE_ERRORS.CALLBACK_INVALID, message: 'callback event needs a positive sequence',
        });
      }
      const state = nodes.get(nodeId) ?? { lastSeq: 0, headDigest: '' };
      if (event.seq <= state.lastSeq) {
        return Object.freeze({
          ok: true, applied: false, duplicate: true, headDigest: state.headDigest || null,
          code: null, message: null,
        });
      }
      if (options.converge === undefined) {
        return Object.freeze({
          ok: false, applied: false, duplicate: false, headDigest: null,
          code: NODE_ERRORS.CALLBACK_UNWIRED, message: 'no node convergence function is wired',
        });
      }
      let headDigest: string;
      try {
        const result = await options.converge(nodeId, event);
        if (!isObject(result) || typeof result.headDigest !== 'string' || result.headDigest.length === 0) {
          throw new Error('convergence must return a non-empty headDigest');
        }
        headDigest = result.headDigest;
      } catch (error) {
        return Object.freeze({
          ok: false, applied: false, duplicate: false, headDigest: null,
          code: NODE_ERRORS.CALLBACK_INVALID, message: (error as Error).message,
        });
      }
      nodes.set(nodeId, { lastSeq: event.seq, headDigest });
      return Object.freeze({
        ok: true, applied: true, duplicate: false, headDigest, code: null, message: null,
      });
    },
  });
}
