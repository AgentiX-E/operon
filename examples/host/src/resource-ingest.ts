// Example host wiring for resource import: the Playground import entry asks
// `/skills/resources:ingest` for a resource URI and kind; this host runs the
// product's deterministic extractor, derives the candidate skill and evaluates
// the four skill gates, returning the progress and per-gate outcome the panel
// renders.
//
// The gate inputs (the op registry, the held-out comparison and the optional
// sandbox record) are host inputs: the host wires them and never evaluates a
// gate itself. A resource import is not a registration: an accepted candidate
// is recorded as a wiki node with its resource digest so the panel can show
// that the wiki lookup finds it.

import { skills as __skills } from '@agentix-e/operon-runtime';
import { HOST_ERRORS, fail, requestPath } from './errors.js';

const { evaluateGates, ingest, candidateFromResource } = __skills;

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

/** The extractor kinds the import entry speaks: doc, video, code and ops. */
export const RESOURCE_KINDS = Object.freeze(['doc', 'video', 'code', 'ops'] as const);

/** Map the import kind onto the product extractor's kind vocabulary. */
const PRODUCT_KIND: Readonly<Record<string, string>> = Object.freeze({
  doc: 'document',
  video: 'video',
  code: 'code',
  ops: 'ops',
});

const TIER = /^S[0-4]$/;

export interface ResourceSource {
  /** One of `doc`, `video`, `code` or `ops`. */
  readonly kind: string;
  readonly text: string;
  readonly title?: string;
}

export interface ResourceIngestSandbox {
  readonly tier: string;
  readonly exitCode: number;
  readonly stdoutDigest: string;
}

export interface ResourceIngestHostOptions {
  /** Resources the host is willing to import, keyed by their URI. */
  readonly resources: Readonly<Record<string, ResourceSource>>;
  /** Ops the host allows; the executability gate refuses any step outside it. */
  readonly registry: unknown;
  /** Held-out comparison the lift gate quantifies against. */
  readonly holdout: { readonly withSkill: number; readonly without: number };
  /** Optional sandbox record attached to every evaluated candidate. */
  readonly sandbox?: ResourceIngestSandbox;
}

export interface ResourceIngestRequest {
  readonly method?: string | undefined;
  readonly path?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
}

export interface ResourceIngestReply {
  readonly status: number;
  readonly body: unknown;
}

export interface ResourceIngestHost {
  handle(request: ResourceIngestRequest): ResourceIngestReply;
}

const envelope = (result: unknown): ResourceIngestReply => Object.freeze({
  status: 200,
  body: Object.freeze({
    results: Object.freeze([result]),
    applied: 1,
    degraded: false,
    checks: Object.freeze({ ok: true }),
    explain: Object.freeze({}),
  }),
});

const finite = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(HOST_ERRORS.INPUT, `${what} must be a finite number`, { what });
  }
  return value;
};

/**
 * Build the import surface of the example host. Every option is validated at
 * construction time so a misconfigured host fails once, before a request.
 */
export function createResourceIngestHost(options: ResourceIngestHostOptions): ResourceIngestHost {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'resource ingest host options must be an object');
  if (!isObject(options.resources)) fail(HOST_ERRORS.INPUT, 'resources must be a URI-keyed map');
  const resources: Record<string, { readonly kind: string; readonly text: string; readonly title: string }> = {};
  for (const [uri, source] of Object.entries(options.resources)) {
    if (uri.length === 0) fail(HOST_ERRORS.INPUT, 'a resource URI must be non-empty');
    if (!isObject(source)) fail(HOST_ERRORS.INPUT, `resource ${uri} must be an object`, { uri });
    if (typeof source.kind !== 'string' || !(RESOURCE_KINDS as readonly string[]).includes(source.kind)) {
      fail(HOST_ERRORS.INPUT, `resource ${uri} carries a closed kind`, { uri, kind: source.kind });
    }
    if (typeof source.text !== 'string') fail(HOST_ERRORS.INPUT, `resource ${uri} needs text`, { uri });
    if (source.title !== undefined && typeof source.title !== 'string') {
      fail(HOST_ERRORS.INPUT, `resource ${uri} title must be a string when present`, { uri });
    }
    resources[uri] = Object.freeze({ kind: source.kind, text: source.text, title: source.title ?? uri });
  }
  const holdout = isObject(options.holdout) ? options.holdout : null;
  if (holdout === null) fail(HOST_ERRORS.INPUT, 'holdout must be { withSkill, without }');
  const withSkill = finite(holdout.withSkill, 'holdout.withSkill');
  const without = finite(holdout.without, 'holdout.without');
  let sandbox: ResourceIngestSandbox | null = null;
  if (options.sandbox !== undefined) {
    const raw = options.sandbox;
    if (!isObject(raw) || typeof raw.tier !== 'string' || !TIER.test(raw.tier)) {
      fail(HOST_ERRORS.INPUT, 'sandbox.tier must be S0..S4');
    }
    if (!Number.isInteger(raw.exitCode) || typeof raw.stdoutDigest !== 'string' || raw.stdoutDigest.length === 0) {
      fail(HOST_ERRORS.INPUT, 'sandbox needs an integer exitCode and a non-empty stdoutDigest');
    }
    sandbox = Object.freeze({
      tier: raw.tier,
      exitCode: raw.exitCode as number,
      stdoutDigest: raw.stdoutDigest,
    });
  }
  const registry = options.registry;

  // Accepted candidates are recorded by path so `/skills/wiki` can list them.
  const nodes = new Map<string, { path: string; digest: string; sources: string[]; aliases: string[] }>();

  interface GateRow {
    readonly gate: string;
    readonly passed: boolean;
    readonly code?: string;
  }

  function listResources(): Readonly<Record<string, unknown>> {
    return Object.freeze({
      resources: Object.freeze(Object.keys(resources).map((uri) => Object.freeze({
        uri,
        kind: resources[uri]!.kind,
        title: resources[uri]!.title,
      }))),
    });
  }

  function ingestResource(body: unknown): Readonly<Record<string, unknown>> {
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'ingest body must be an object');
    const uri = body.uri;
    const kind = body.kind;
    if (typeof uri !== 'string' || uri.length === 0) fail(HOST_ERRORS.INPUT, 'ingest needs a resource URI');
    if (typeof kind !== 'string' || !(RESOURCE_KINDS as readonly string[]).includes(kind)) {
      fail(HOST_ERRORS.INPUT, 'ingest kind is doc, video, code or ops', { kind });
    }
    if (!Object.prototype.hasOwnProperty.call(resources, uri)) {
      fail(HOST_ERRORS.INPUT, 'unknown resource URI', { uri });
    }
    const source = resources[uri]!;
    if (source.kind !== kind) fail(HOST_ERRORS.INPUT, 'resource kind does not match its declaration', { uri, kind });

    const resource = ingest({ kind: PRODUCT_KIND[kind] ?? kind, source: uri, text: source.text });
    const candidate = candidateFromResource(resource, { path: ['skills', kind, resource.id] });
    const evaluation = evaluateGates(candidate, { registry, holdout: { withSkill, without } });
    const gates: GateRow[] = evaluation.gates.map((gate) => Object.freeze({
      gate: gate.gate,
      passed: gate.ok,
      ...(gate.code === undefined ? {} : { code: gate.code }),
    }));
    const path = `skills/${kind}/${resource.id}`;
    const item = Object.freeze({
      path,
      gates: Object.freeze(gates),
      ...(sandbox === null ? {} : { sandbox }),
    });
    if (evaluation.ok && !nodes.has(path)) {
      nodes.set(path, { path, digest: resource.digest, sources: [uri], aliases: [] });
    }
    const extractors: Record<string, Readonly<Record<string, unknown>>> = {};
    for (const extractor of RESOURCE_KINDS) {
      extractors[extractor] = extractor === kind
        ? Object.freeze({ status: 'done', produced: resource.chunks.length })
        : Object.freeze({ status: 'pending', produced: 0 });
    }
    return Object.freeze({
      extractors: Object.freeze(extractors),
      items: Object.freeze([item]),
    });
  }

  function wikiNodes(prefix: string): Readonly<Record<string, unknown>> {
    const listed = [...nodes.values()]
      .filter((node) => node.path.startsWith(prefix))
      .map((node) => Object.freeze({
        path: node.path,
        digest: node.digest,
        sources: Object.freeze([...node.sources]),
        aliases: Object.freeze([...node.aliases]),
      }));
    return Object.freeze({ nodes: Object.freeze(listed) });
  }

  return Object.freeze({
    handle(request: ResourceIngestRequest): ResourceIngestReply {
      const method = request?.method ?? 'GET';
      const path = requestPath(request?.path);
      if (method === 'GET' && path === '/skills/resources') return envelope(listResources());
      if (method === 'POST' && path === '/skills/resources:ingest') return envelope(ingestResource(request?.body));
      if (method === 'GET' && path === '/skills/wiki') {
        const prefix = request?.query?.path;
        if (typeof prefix !== 'string') fail(HOST_ERRORS.INPUT, 'wiki lookup needs a path query');
        return envelope(wikiNodes(prefix));
      }
      return Object.freeze({
        status: 404,
        body: Object.freeze({ code: HOST_ERRORS.INPUT, detail: 'unknown route' }),
      });
    },
  });
}
