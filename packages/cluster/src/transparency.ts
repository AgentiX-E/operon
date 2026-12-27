// Cluster HTTP port group over the consensus-ordered transparency log.
//
// The log arrives as a structural port so the cluster package stays independent
// of the private sandbox package. This layer owns the closed request shapes,
// strict decimal path and query parsing, and the refusal of unknown query
// parameters; the log validates entry payloads and returns its proofs and
// signed checkpoints unchanged in the five-key envelope. Domain refusals from
// the log travel through the existing problem mapping with their codes intact.

import { CLUSTER_ERRORS, ClusterError } from './errors.js';
import type { PortContext, PortHandler } from './types.js';

export interface ClusterTransparencyAppendInput {
  readonly kind: string;
  readonly payload: unknown;
}

/**
 * The structural transparency log the port group calls. A sandbox
 * transparency log satisfies it directly; any method may answer a promise or
 * a value because the cluster pipeline awaits handlers either way.
 */
export interface ClusterTransparencyLog {
  append(input: ClusterTransparencyAppendInput): unknown;
  leaf(index: number): unknown;
  inclusionProof(index: number, treeSize?: number): unknown;
  consistencyProof(first: number, second: number): unknown;
  checkpoint(): unknown;
}

export interface ClusterTransparencyPortsOptions {
  readonly log: ClusterTransparencyLog;
}

export interface ClusterTransparencyPorts {
  readonly transparency: Readonly<Record<
    'append' | 'leaf' | 'inclusion' | 'consistency' | 'checkpoint', PortHandler
  >>;
  readonly [group: string]: Readonly<Record<string, PortHandler>>;
}

const LOG_METHODS = Object.freeze([
  'append', 'leaf', 'inclusionProof', 'consistencyProof', 'checkpoint',
] as const);

const INDEX = /^(0|[1-9][0-9]{0,14})$/;
const POSITIVE = /^[1-9][0-9]{0,14}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string, details: Record<string, unknown> = {}): ClusterError =>
  new ClusterError(CLUSTER_ERRORS.TRANSPARENCY_INPUT, message, details);

const config = (message: string): ClusterError =>
  new ClusterError(CLUSTER_ERRORS.CONFIG, message);

function logOf(value: unknown): ClusterTransparencyLog {
  if (!isRecord(value)) throw config('transparency log must be an object');
  for (const method of LOG_METHODS) {
    if (typeof value[method] !== 'function') {
      throw config(`transparency log must expose ${method}()`);
    }
  }
  return value as unknown as ClusterTransparencyLog;
}

function requireNoQuery(context: PortContext, label: string): void {
  const keys = Object.keys(context.query);
  if (keys.length > 0) {
    throw bad(`${label} routes accept no query parameters`, { keys: Object.freeze(keys) });
  }
}

function parseDecimal(value: unknown, pattern: RegExp, label: string): number {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw bad(`${label} must be a decimal integer`, { field: label });
  }
  return Number(value);
}

function parseAppendBody(context: PortContext): ClusterTransparencyAppendInput {
  const body: unknown = context.body;
  if (!isRecord(body)) throw bad('transparency append body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (key !== 'kind' && key !== 'payload') {
      throw bad(`transparency append body carries unknown field ${key}`, { field: key });
    }
  }
  if (!Object.hasOwn(body, 'kind')) throw bad('transparency append needs kind', { field: 'kind' });
  if (!Object.hasOwn(body, 'payload')) {
    throw bad('transparency append needs payload', { field: 'payload' });
  }
  const kind: unknown = body.kind;
  if (typeof kind !== 'string') throw bad('kind must be a string', { field: 'kind' });
  return { kind, payload: body.payload };
}

function optionalTreeSize(context: PortContext): number | undefined {
  for (const key of Object.keys(context.query)) {
    if (key !== 'treeSize') throw bad(`transparency inclusion rejects query field ${key}`, { field: key });
  }
  if (!Object.hasOwn(context.query, 'treeSize')) return undefined;
  return parseDecimal(context.query.treeSize, POSITIVE, 'treeSize');
}

/**
 * Build the `transparency` port group and validate the injected log once, at
 * assembly time, so a missing method is a configuration refusal rather than a
 * request-time 500.
 */
export function createClusterTransparencyPorts(
  options: ClusterTransparencyPortsOptions,
): ClusterTransparencyPorts {
  if (!isRecord(options)) throw config('cluster transparency ports options must be an object');
  for (const key of Object.keys(options)) {
    if (key !== 'log') throw config(`cluster transparency ports do not accept ${key}`);
  }
  const log = logOf(options.log);

  const append: PortHandler = (context) => {
    requireNoQuery(context, 'transparency append');
    return log.append(parseAppendBody(context));
  };

  const leaf: PortHandler = (context) => {
    requireNoQuery(context, 'transparency leaf');
    const index = parseDecimal(context.params.index, INDEX, 'index');
    return log.leaf(index);
  };

  const inclusion: PortHandler = (context) => {
    const index = parseDecimal(context.params.index, INDEX, 'index');
    const treeSize = optionalTreeSize(context);
    return treeSize === undefined ? log.inclusionProof(index) : log.inclusionProof(index, treeSize);
  };

  const consistency: PortHandler = (context) => {
    requireNoQuery(context, 'transparency consistency');
    const first = parseDecimal(context.params.first, POSITIVE, 'first');
    const second = parseDecimal(context.params.second, POSITIVE, 'second');
    return log.consistencyProof(first, second);
  };

  const checkpoint: PortHandler = (context) => {
    requireNoQuery(context, 'transparency checkpoint');
    return log.checkpoint();
  };

  const transparency = Object.freeze({ append, leaf, inclusion, consistency, checkpoint });
  return Object.freeze({ transparency });
}
