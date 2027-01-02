// Minimal node:http adapter around the node storage port.
//
// The storage port is async and transport-free. This adapter exposes the
// journal over JSON request bodies: `GET /node/position` reports the position
// report and `POST /node/append` appends through the nine-method port with the
// same defaults as the job driver (epoch 0, no expected position). Request
// bodies are bounded; malformed JSON, oversize bodies and unknown routes are
// named refusals. When `tls` material is supplied it listens over node:https;
// a `ca` in that material turns the listener into mutual TLS (client
// certificates required and verified against the CA).

import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { MEMORY_SCHEMA_VERSIONS, MEMORY_TICKET_ERRORS, STORAGE_ERRORS, corsDecision, normalizeCorsPolicy } from '@agentix-e/operon-specs';
import type { CorsPolicy, Position, StorageIdempotency, StoragePort, StorageRequest } from '@agentix-e/operon-specs';
import { NODE_ERRORS, NodeError } from './errors.js';
import { nodeDelegateRequestInvalid } from './delegate.js';
import type { NodeAgentDelegate, NodeAgentDelegateRequest, NodeAgentDelegateResult } from './delegate.js';
import {
  nodeMemoryProposeRequestInvalid, nodeMemoryRecallRequestInvalid, nodeMemoryTicketRequestInvalid,
} from './memory.js';
import type { NodeMemoryHost } from './memory.js';
import {
  nodeProactiveConsultInvalid, nodeProactiveSpokenInvalid,
} from './proactive.js';
import type { NodeProactiveAuthority } from './proactive.js';
import { nodeSessionRecallRequestInvalid, nodeSessionTurnRequestInvalid } from './session.js';
import type { NodeSessionHost } from './session.js';
import type { NodeHttpServer, NodeTlsMaterial } from './types.js';
import type { NodeModelProxy } from './model-proxy.js';
import type { NodeSkillsPlane } from './skills-plane.js';

export const NODE_HTTP_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 1048576,
});

export const NODE_MEMORY_PATHS = Object.freeze({
  recall: '/node/memory/recall',
  propose: '/node/memory/propose',
  tickets: '/node/memory/tickets',
});

export const NODE_PROACTIVE_PATHS = Object.freeze({
  consult: '/node/proactive/consult',
  spoken: '/node/proactive/spoken',
});

export const NODE_SESSION_PATHS = Object.freeze({
  turn: '/node/session/turn',
  recall: '/node/session/recall',
  summary: '/node/session/summary',
});

export const NODE_SKILLS_PATHS = Object.freeze({
  importResource: '/node/skills/resources:import',
  validate: '/node/skills/validate',
  optimize: '/node/skills/optimize',
  extend: '/node/skills/extend',
  importDocument: '/node/skills/documents:import',
  wiki: '/node/skills/wiki',
  annotateVision: '/node/vision/annotate',
  selectModel: '/node/models/select',
  envMaterialize: '/node/skills/environments:materialize',
  envVerify: '/node/skills/environments:verify',
  envGc: '/node/skills/environments:gc',
});

export const NODE_HTTP_ROUTES = Object.freeze([
  'GET /node/position', 'POST /node/append', 'POST /node/agent/delegate',
  'POST /node/memory/recall', 'POST /node/memory/propose', 'POST /node/memory/tickets',
  'POST /node/proactive/consult', 'POST /node/proactive/spoken',
  'POST /node/session/turn', 'POST /node/session/recall', 'GET /node/session/summary',
  'POST /node/skills/resources:import', 'POST /node/skills/validate', 'POST /node/skills/optimize',
  'POST /node/skills/extend', 'POST /node/skills/documents:import', 'GET /node/skills/wiki',
  'POST /node/vision/annotate', 'POST /node/models/select',
  'POST /node/skills/environments:materialize', 'POST /node/skills/environments:verify',
  'POST /node/skills/environments:gc',
]);

const DELEGATE_PATH = '/node/agent/delegate';

type ServerStorage = Pick<StoragePort, 'position' | 'append'>;

interface TlsInput {
  readonly key?: unknown;
  readonly cert?: unknown;
  readonly ca?: unknown;
}

interface NodeServerOptions {
  readonly storage?: ServerStorage;
  readonly host?: string;
  readonly port?: number;
  readonly tls?: TlsInput | null;
  readonly maxBodyBytes?: number;
  /** The host's agent delegate port, mounted at POST /node/agent/delegate. */
  readonly agentDelegate?: unknown;
  /** The host's durable memory host, mounted under /node/memory/*. */
  readonly memory?: unknown;
  /** The host's proactive authority, mounted under /node/proactive/*. */
  readonly proactive?: unknown;
  /** The host's session surface, mounted under /node/session/*. */
  readonly session?: unknown;
  /** Skills plane, mounted under /node/skills/*, /node/vision/annotate and /node/models/select. */
  readonly skills?: unknown;
  /** Same-origin model asset proxy, mounted at GET /node/models/<sha256>. */
  readonly models?: unknown;
  /** Opt-in cross-origin read policy; absent means no CORS header at all. */
  readonly cors?: unknown;
}

const isDelegatePort = (value: unknown): value is NodeAgentDelegate =>
  isObject(value) && typeof (value as Partial<NodeAgentDelegate>).delegate === 'function';

const isProactiveAuthority = (value: unknown): value is NodeProactiveAuthority => isObject(value)
  && typeof (value as Partial<NodeProactiveAuthority>).decide === 'function'
  && typeof (value as Partial<NodeProactiveAuthority>).markSpoken === 'function';

const isSessionHost = (value: unknown): value is NodeSessionHost => isObject(value)
  && typeof (value as Partial<NodeSessionHost>).turn === 'function'
  && typeof (value as Partial<NodeSessionHost>).recall === 'function'
  && typeof (value as Partial<NodeSessionHost>).summary === 'function';

const isModelProxy = (value: unknown): value is NodeModelProxy => isObject(value)
  && typeof (value as Partial<NodeModelProxy>).handle === 'function';

const SKILLS_METHODS = [
  'importResource', 'validateSkill', 'optimizeSkill', 'extendSkill', 'importSkillDocument',
  'searchWiki', 'annotateVision', 'selectModel',
  'materializeEnvironment', 'verifyEnvironment', 'gcEnvironments',
] as const;

const isSkillsPlane = (value: unknown): value is NodeSkillsPlane => isObject(value)
  && SKILLS_METHODS.every((name) => typeof (value as Record<string, unknown>)[name] === 'function');

const MODEL_PATH_PREFIX = '/node/models/';
const MODEL_SHA = /^[0-9a-f]{64}$/;

const isMemoryHost = (value: unknown): value is NodeMemoryHost => isObject(value)
  && isObject(value.provider)
  && typeof (value.provider as { recall?: unknown }).recall === 'function'
  && typeof (value.provider as { propose?: unknown }).propose === 'function'
  && typeof (value as { issueTicket?: unknown }).issueTicket === 'function';

/** A recall answer is items or one known ticket failure code, never both. */
function recallResultProblem(result: unknown): string | null {
  if (!isObject(result)) return 'the memory provider returned a non-object recall result';
  const items = result.items;
  const skipped = result.skipped;
  if (Array.isArray(items)) {
    if (skipped !== undefined) return 'a recall result carries items or skipped, not both';
    for (const item of items) {
      if (!isObject(item) || typeof item.id !== 'string' || typeof item.text !== 'string') {
        return 'a memory item needs string id and text';
      }
    }
    return null;
  }
  if (isObject(skipped) && typeof skipped.code === 'string'
    && (MEMORY_TICKET_ERRORS as readonly string[]).includes(skipped.code)) {
    return null;
  }
  return 'a recall result needs items or a known ticket failure code';
}

/** A propose receipt carries boolean admitted and optional string id/reason. */
function proposeResultProblem(result: unknown): string | null {
  if (!isObject(result)) return 'the memory provider returned a non-object propose result';
  if (typeof result.admitted !== 'boolean') return 'a propose result needs a boolean admitted';
  if (result.id !== undefined && result.id !== null && typeof result.id !== 'string') {
    return 'a propose result id must be a string or null';
  }
  if (result.reason !== undefined && result.reason !== null && typeof result.reason !== 'string') {
    return 'a propose result reason must be a string or null';
  }
  return null;
}

/** An issued ticket is a bounded `operon.memory.ticket/1` reference. */
function ticketResultProblem(ticket: unknown): string | null {
  if (!isObject(ticket)) return 'the memory host returned a non-object ticket';
  if (ticket.schema !== MEMORY_SCHEMA_VERSIONS.TICKET) {
    return 'a ticket carries the operon.memory.ticket/1 schema';
  }
  if (typeof ticket.token !== 'string' || ticket.token.length === 0) return 'a ticket needs a non-empty token';
  return null;
}

/** A delegate receipt is closed: success carries an authority, refusal a code. */
function receiptProblem(result: unknown): string | null {
  if (!isObject(result) || typeof result.ok !== 'boolean') return 'the delegate port returned a non-envelope result';
  if (result.ok === false) {
    return typeof result.code === 'string' && result.code.trim().length > 0
      ? null : 'a refused delegate result carries a non-empty code';
  }
  const authority = result.authority;
  if (!isObject(authority) || typeof authority.position !== 'number' || !Number.isInteger(authority.position)
    || authority.position < 0 || typeof authority.digest !== 'string' || authority.digest.length === 0) {
    return 'a successful delegate result carries an authority position and digest';
  }
  return null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isPem = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
const isStorage = (value: unknown): value is ServerStorage =>
  isObject(value) && typeof value.position === 'function' && typeof value.append === 'function';
const configError = (message: string): NodeError => new NodeError(NODE_ERRORS.CONFIG, message);

const STATUS: Readonly<Record<string, number>> = Object.freeze({
  [NODE_ERRORS.REQUEST_INVALID]: 400,
  [NODE_ERRORS.JOB_INVALID]: 400,
  [STORAGE_ERRORS.SCHEMA]: 400,
  [STORAGE_ERRORS.NOT_FOUND]: 404,
  [STORAGE_ERRORS.POSITION_CONFLICT]: 409,
  [STORAGE_ERRORS.IDEMPOTENCY_CONFLICT]: 409,
  [STORAGE_ERRORS.EPOCH_FENCED]: 409,
  [STORAGE_ERRORS.READ_ONLY]: 409,
  [STORAGE_ERRORS.UNSUPPORTED]: 409,
  [NODE_ERRORS.PROACTIVE_UNWIRED]: 501,
  [NODE_ERRORS.PROACTIVE_INPUT]: 400,
  [NODE_ERRORS.PROACTIVE_FAILED]: 502,
  [NODE_ERRORS.SESSION_UNWIRED]: 501,
  [NODE_ERRORS.SESSION_INPUT]: 400,
  [NODE_ERRORS.SESSION_FAILED]: 502,
  [NODE_ERRORS.SKILLS_UNWIRED]: 501,
  [NODE_ERRORS.SKILLS_INPUT]: 400,
  [NODE_ERRORS.SKILLS_FAILED]: 502,
  [NODE_ERRORS.CONFIG]: 501,
});

function tlsMaterial(tls: unknown): NodeTlsMaterial | null {
  if (tls === null) return null;
  if (!isObject(tls)) throw configError('tls must be an object with key and cert');
  const { key, cert, ca } = tls;
  if (!isPem(key) || !isPem(cert)) {
    throw configError('tls key and cert must be non-empty PEM strings');
  }
  if (ca !== undefined && ca !== null && !isPem(ca)) {
    throw configError('tls ca must be a non-empty PEM string or null');
  }
  return Object.freeze({ key, cert, ca: ca ?? null });
}

async function readBody(req: IncomingMessage, maxBodyBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBodyBytes) {
      throw new NodeError(NODE_ERRORS.REQUEST_INVALID, 'request body exceeds the byte limit', { maxBodyBytes });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(
  res: ServerResponse, status: number, payload: unknown, headers: Readonly<Record<string, string>> = {},
): void {
  res.writeHead(status, { ...headers, 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function refuse(res: ServerResponse, status: number, code: string, message: string): void {
  send(res, status, { ok: false, code, message });
}

const headerString = (value: string | string[] | undefined): string | undefined => (
  typeof value === 'string' ? value : Array.isArray(value) ? value.join(', ') : undefined
);

const SKILLS_ROUTE_METHODS = new Map<string, { readonly method: 'GET' | 'POST'; readonly name: keyof NodeSkillsPlane }>([
  [NODE_SKILLS_PATHS.importResource, { method: 'POST', name: 'importResource' }],
  [NODE_SKILLS_PATHS.validate, { method: 'POST', name: 'validateSkill' }],
  [NODE_SKILLS_PATHS.optimize, { method: 'POST', name: 'optimizeSkill' }],
  [NODE_SKILLS_PATHS.extend, { method: 'POST', name: 'extendSkill' }],
  [NODE_SKILLS_PATHS.importDocument, { method: 'POST', name: 'importSkillDocument' }],
  [NODE_SKILLS_PATHS.wiki, { method: 'GET', name: 'searchWiki' }],
  [NODE_SKILLS_PATHS.annotateVision, { method: 'POST', name: 'annotateVision' }],
  [NODE_SKILLS_PATHS.selectModel, { method: 'POST', name: 'selectModel' }],
  [NODE_SKILLS_PATHS.envMaterialize, { method: 'POST', name: 'materializeEnvironment' }],
  [NODE_SKILLS_PATHS.envVerify, { method: 'POST', name: 'verifyEnvironment' }],
  [NODE_SKILLS_PATHS.envGc, { method: 'POST', name: 'gcEnvironments' }],
]);

async function invokeSkills(
  skills: NodeSkillsPlane, name: keyof NodeSkillsPlane, input: unknown,
): Promise<unknown> {
  try {
    const method = skills[name] as (argument: unknown) => unknown;
    return await method(input);
  } catch (error) {
    const code = isObject(error) && typeof error.code === 'string' ? error.code : '';
    const message = error instanceof Error ? error.message : String(error);
    if (code === NODE_ERRORS.SKILLS_INPUT || code === NODE_ERRORS.SKILLS_UNWIRED
      || code === NODE_ERRORS.SKILLS_FAILED || code === NODE_ERRORS.CONFIG) {
      throw error;
    }
    throw new NodeError(NODE_ERRORS.SKILLS_FAILED, `${code.length > 0 ? code : NODE_ERRORS.INTERNAL}: ${message}`);
  }
}

async function handleSkills(
  req: IncomingMessage, res: ServerResponse, path: string, skills: NodeSkillsPlane | null,
  maxBodyBytes: number,
): Promise<boolean> {
  const route = SKILLS_ROUTE_METHODS.get(path);
  if (route === undefined) return false;
  if (req.method !== route.method) {
    refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED,
      route.method === 'GET' ? 'skills wiki only accepts GET' : 'skills routes only accept POST');
    return true;
  }
  if (skills === null) {
    refuse(res, 501, NODE_ERRORS.SKILLS_UNWIRED, 'no skills plane is wired');
    return true;
  }
  if (route.method === 'GET') {
    const query = new URL(req.url ?? '', 'http://node.invalid').searchParams;
    const rawTopK = query.get('topK');
    const topK = rawTopK === null || rawTopK === ''
      ? undefined
      : (/^\d+$/.test(rawTopK) ? Number(rawTopK) : rawTopK);
    const input = topK === undefined
      ? { q: query.get('q') ?? '' }
      : { q: query.get('q') ?? '', topK };
    const result = await invokeSkills(skills, route.name, input);
    send(res, 200, { ok: true, result });
    return true;
  }
  const raw = await readBody(req, maxBodyBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse(res, 400, NODE_ERRORS.SKILLS_INPUT, 'skills body is not valid JSON');
    return true;
  }
  if (!isObject(parsed)) {
    refuse(res, 400, NODE_ERRORS.SKILLS_INPUT, 'skills body must be a JSON object');
    return true;
  }
  const result = await invokeSkills(skills, route.name, parsed);
  send(res, 200, { ok: true, result });
  return true;
}

export function createNodeServer({
  storage, host = NODE_HTTP_DEFAULTS.host, port = NODE_HTTP_DEFAULTS.port, tls = null,
  maxBodyBytes = NODE_HTTP_DEFAULTS.maxBodyBytes, agentDelegate = null, memory = null, proactive = null, session = null,
  skills = null, models = null, cors,
}: NodeServerOptions = {}): NodeHttpServer {
  if (!isStorage(storage)) {
    throw new TypeError('node server requires a storage with position() and append()');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw configError('maxBodyBytes must be a positive integer');
  }
  if (agentDelegate !== null && !isDelegatePort(agentDelegate)) {
    throw configError('agentDelegate provides delegate(request, sessionId)');
  }
  if (memory !== null && !isMemoryHost(memory)) {
    throw configError('memory provides provider.recall, provider.propose and issueTicket');
  }
  if (proactive !== null && !isProactiveAuthority(proactive)) {
    throw configError('proactive provides decide and markSpoken');
  }
  if (session !== null && !isSessionHost(session)) {
    throw configError('session provides turn, recall and summary');
  }
  if (skills !== null && !isSkillsPlane(skills)) {
    throw configError('skills provides importResource, validateSkill, optimizeSkill, extendSkill, importSkillDocument, searchWiki, annotateVision, selectModel, materializeEnvironment, verifyEnvironment and gcEnvironments');
  }
  if (models !== null && !isModelProxy(models)) {
    throw configError('models provides handle(sha256, options)');
  }
  const corsPolicy: CorsPolicy | null = normalizeCorsPolicy(cors);
  const delegatePort: NodeAgentDelegate | null = agentDelegate === null ? null : agentDelegate as NodeAgentDelegate;
  const memoryHost: NodeMemoryHost | null = memory === null ? null : memory as NodeMemoryHost;
  const proactiveAuthority: NodeProactiveAuthority | null = proactive === null ? null : proactive as NodeProactiveAuthority;
  const sessionHost: NodeSessionHost | null = session === null ? null : session as NodeSessionHost;
  const skillsPlane: NodeSkillsPlane | null = skills === null ? null : skills as NodeSkillsPlane;
  const modelProxy: NodeModelProxy | null = models === null ? null : models as NodeModelProxy;
  const secure = tlsMaterial(tls);
  const listener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const corsDecisionValue = corsDecision(corsPolicy, {
        method: req.method ?? 'GET',
        origin: headerString(req.headers.origin),
        requestMethod: headerString(req.headers['access-control-request-method']),
        requestHeaders: headerString(req.headers['access-control-request-headers']),
      });
      if (corsDecisionValue.kind === 'refuse') {
        send(res, corsDecisionValue.status, { ok: false, code: corsDecisionValue.code, message: corsDecisionValue.message }, corsDecisionValue.headers);
        return;
      }
      if (corsDecisionValue.kind === 'preflight') {
        for (const [name, value] of Object.entries(corsDecisionValue.headers)) res.setHeader(name, value);
        res.writeHead(corsDecisionValue.status);
        res.end();
        return;
      }
      if (corsDecisionValue.kind === 'cors') {
        for (const [name, value] of Object.entries(corsDecisionValue.headers)) res.setHeader(name, value);
      }
      const path = req.url!.split('?')[0] ?? '';
      if (path === '/node/position') {
        if (req.method !== 'GET') {
          refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED, 'position only accepts GET');
          return;
        }
        send(res, 200, { ok: true, storage: await storage.position() });
        return;
      }
      if (path === DELEGATE_PATH) {
        if (req.method !== 'POST') {
          refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED, 'delegate only accepts POST');
          return;
        }
        if (delegatePort === null) {
          refuse(res, 501, NODE_ERRORS.DELEGATE_UNWIRED, 'no agent delegate port is wired');
          return;
        }
        const raw = await readBody(req, maxBodyBytes);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          refuse(res, 400, NODE_ERRORS.DELEGATE_INPUT, 'delegate body is not valid JSON');
          return;
        }
        const invalid = nodeDelegateRequestInvalid(parsed);
        if (invalid !== null) {
          refuse(res, 400, NODE_ERRORS.DELEGATE_INPUT, invalid);
          return;
        }
        const session = req.headers['x-operon-session'];
        if (typeof session !== 'string' || session.trim().length === 0) {
          refuse(res, 400, NODE_ERRORS.DELEGATE_INPUT, 'delegate needs an x-operon-session header');
          return;
        }
        let result: NodeAgentDelegateResult;
        try {
          result = await delegatePort.delegate(parsed as NodeAgentDelegateRequest, session);
        } catch {
          refuse(res, 502, NODE_ERRORS.DELEGATE_FAILED, 'the delegate port raised');
          return;
        }
        const problem = receiptProblem(result);
        if (problem !== null) {
          refuse(res, 502, NODE_ERRORS.DELEGATE_FAILED, problem);
          return;
        }
        send(res, 200, result);
        return;
      }
      if (path === NODE_MEMORY_PATHS.recall || path === NODE_MEMORY_PATHS.propose
        || path === NODE_MEMORY_PATHS.tickets) {
        if (req.method !== 'POST') {
          refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED, 'memory routes only accept POST');
          return;
        }
        if (memoryHost === null) {
          refuse(res, 501, NODE_ERRORS.MEMORY_UNWIRED, 'no memory host is wired');
          return;
        }
        const raw = await readBody(req, maxBodyBytes);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          refuse(res, 400, NODE_ERRORS.MEMORY_INPUT, 'memory body is not valid JSON');
          return;
        }
        const memorySession = req.headers['x-operon-session'];
        if (typeof memorySession !== 'string' || memorySession.trim().length === 0) {
          refuse(res, 400, NODE_ERRORS.MEMORY_INPUT, 'memory routes need an x-operon-session header');
          return;
        }
        try {
          if (path === NODE_MEMORY_PATHS.recall) {
            const invalid = nodeMemoryRecallRequestInvalid(parsed);
            if (invalid !== null) {
              refuse(res, 400, NODE_ERRORS.MEMORY_INPUT, invalid);
              return;
            }
            const recalled = await memoryHost.provider.recall(parsed);
            const problem = recallResultProblem(recalled);
            if (problem !== null) {
              refuse(res, 502, NODE_ERRORS.MEMORY_FAILED, problem);
              return;
            }
            send(res, 200, recalled);
            return;
          }
          if (path === NODE_MEMORY_PATHS.propose) {
            const invalid = nodeMemoryProposeRequestInvalid(parsed);
            if (invalid !== null) {
              refuse(res, 400, NODE_ERRORS.MEMORY_INPUT, invalid);
              return;
            }
            const admitted = await memoryHost.provider.propose(parsed);
            const problem = proposeResultProblem(admitted);
            if (problem !== null) {
              refuse(res, 502, NODE_ERRORS.MEMORY_FAILED, problem);
              return;
            }
            send(res, 200, admitted);
            return;
          }
          const invalid = nodeMemoryTicketRequestInvalid(parsed);
          if (invalid !== null) {
            refuse(res, 400, NODE_ERRORS.MEMORY_INPUT, invalid);
            return;
          }
          const ticket = await memoryHost.issueTicket(parsed);
          const problem = ticketResultProblem(ticket);
          if (problem !== null) {
            refuse(res, 502, NODE_ERRORS.MEMORY_FAILED, problem);
            return;
          }
          send(res, 200, { ok: true, ticket });
          return;
        } catch {
          refuse(res, 502, NODE_ERRORS.MEMORY_FAILED, 'the memory host raised');
          return;
        }
      }
      if (path === NODE_PROACTIVE_PATHS.consult || path === NODE_PROACTIVE_PATHS.spoken) {
        if (req.method !== 'POST') {
          refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED, 'proactive routes only accept POST');
          return;
        }
        if (proactiveAuthority === null) {
          refuse(res, 501, NODE_ERRORS.PROACTIVE_UNWIRED, 'no proactive authority is wired');
          return;
        }
        const raw = await readBody(req, maxBodyBytes);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          refuse(res, 400, NODE_ERRORS.PROACTIVE_INPUT, 'proactive body is not valid JSON');
          return;
        }
        const invalid = path === NODE_PROACTIVE_PATHS.consult
          ? nodeProactiveConsultInvalid(parsed) : nodeProactiveSpokenInvalid(parsed);
        if (invalid !== null) {
          refuse(res, 400, NODE_ERRORS.PROACTIVE_INPUT, invalid);
          return;
        }
        try {
          if (path === NODE_PROACTIVE_PATHS.consult) {
            const result = await proactiveAuthority.decide(parsed);
            send(res, 200, { ok: true, result });
            return;
          }
          const result = await proactiveAuthority.markSpoken(parsed);
          send(res, 200, { ok: true, result });
          return;
        } catch (error) {
          const code = (error as { code?: unknown } | null | undefined)?.code;
          if (code === NODE_ERRORS.PROACTIVE_INPUT) throw error;
          if (code === 'E_AGENT_HOST_AUTHORITY_STALE') {
            refuse(res, 409, code, 'the proactive authority moved past the expected position');
            return;
          }
          refuse(res, 502, NODE_ERRORS.PROACTIVE_FAILED, 'the proactive authority raised');
          return;
        }
      }
      if (path === NODE_SESSION_PATHS.turn || path === NODE_SESSION_PATHS.recall
        || path === NODE_SESSION_PATHS.summary) {
        const wantsGet = path === NODE_SESSION_PATHS.summary;
        if (wantsGet && req.method !== 'GET') {
          refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED, 'session summary only accepts GET');
          return;
        }
        if (!wantsGet && req.method !== 'POST') {
          refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED, 'session routes only accept POST');
          return;
        }
        if (sessionHost === null) {
          refuse(res, 501, NODE_ERRORS.SESSION_UNWIRED, 'no session host is wired');
          return;
        }
        try {
          if (wantsGet) {
            const query = new URL(req.url ?? '', 'http://node.invalid').searchParams;
            const summary = sessionHost.summary(query.get('sessionId') ?? '');
            send(res, 200, { ok: true, summary });
            return;
          }
          const raw = await readBody(req, maxBodyBytes);
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            refuse(res, 400, NODE_ERRORS.SESSION_INPUT, 'session body is not valid JSON');
            return;
          }
          if (path === NODE_SESSION_PATHS.turn) {
            const invalid = nodeSessionTurnRequestInvalid(parsed);
            if (invalid !== null) {
              refuse(res, 400, NODE_ERRORS.SESSION_INPUT, invalid);
              return;
            }
            const turn = await sessionHost.turn(parsed);
            send(res, 200, { ok: true, turn });
            return;
          }
          const invalid = nodeSessionRecallRequestInvalid(parsed);
          if (invalid !== null) {
            refuse(res, 400, NODE_ERRORS.SESSION_INPUT, invalid);
            return;
          }
          const recalled = await sessionHost.recall(parsed);
          send(res, 200, { ok: true, result: recalled });
          return;
        } catch (error) {
          const code = (error as { code?: unknown } | null | undefined)?.code;
          if (code === NODE_ERRORS.SESSION_INPUT) {
            refuse(res, 400, NODE_ERRORS.SESSION_INPUT, (error as Error).message);
            return;
          }
          refuse(res, 502, NODE_ERRORS.SESSION_FAILED, 'the session host raised');
          return;
        }
      }
      if (await handleSkills(req, res, path, skillsPlane, maxBodyBytes)) return;
      if (path.startsWith(MODEL_PATH_PREFIX)) {
        if (req.method !== 'GET') {
          refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED, 'model assets only accept GET');
          return;
        }
        if (modelProxy === null) {
          refuse(res, 404, NODE_ERRORS.ROUTE_UNKNOWN, `unknown route ${req.method} ${path}`);
          return;
        }
        const sha = path.slice(MODEL_PATH_PREFIX.length);
        if (!MODEL_SHA.test(sha)) {
          refuse(res, 404, NODE_ERRORS.ROUTE_UNKNOWN, 'unknown model asset');
          return;
        }
        const ifNoneMatch = headerString(req.headers['if-none-match']);
        const result = await modelProxy.handle(sha, { ifNoneMatch: ifNoneMatch ?? null });
        if (result.status === 200 || result.status === 304) {
          res.writeHead(result.status, { ...result.headers });
          res.end(result.body === null ? undefined : Buffer.from(result.body));
          return;
        }
        if (result.status === 404) {
          refuse(res, 404, NODE_ERRORS.ROUTE_UNKNOWN, 'unknown model asset');
          return;
        }
        refuse(res, 502, NODE_ERRORS.INTERNAL, 'model asset upstream failed');
        return;
      }
      if (path === '/node/append') {
        if (req.method !== 'POST') {
          refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED, 'append only accepts POST');
          return;
        }
        const raw = await readBody(req, maxBodyBytes);
        if (raw.length === 0) {
          refuse(res, 400, NODE_ERRORS.REQUEST_INVALID, 'append needs a JSON object body');
          return;
        }
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          refuse(res, 400, NODE_ERRORS.REQUEST_INVALID, 'append body is not valid JSON');
          return;
        }
        if (!isObject(body)) {
          refuse(res, 400, NODE_ERRORS.REQUEST_INVALID, 'append body must be a JSON object');
          return;
        }
        const request: StorageRequest<unknown> = {
          epoch: (body.epoch ?? 0) as number,
          expectedPosition: (body.expectedPosition === undefined ? null : body.expectedPosition) as Position | null,
          body: body.body,
        };
        if (body.idempotency !== undefined) request.idempotency = body.idempotency as StorageIdempotency;
        send(res, 200, { ok: true, receipt: await storage.append(request) });
        return;
      }
      refuse(res, 404, NODE_ERRORS.ROUTE_UNKNOWN, `unknown route ${req.method} ${path}`);
    } catch (err) {
      const details = err as { code?: unknown; message?: unknown } | null | undefined;
      const code = typeof details?.code === 'string' ? details.code : NODE_ERRORS.INTERNAL;
      const message = typeof details?.message === 'string' ? details.message : 'internal error';
      refuse(res, STATUS[code] ?? 500, code, message);
    }
  };

  const server = secure === null
    ? createHttpServer(listener)
    : createHttpsServer({
      key: secure.key,
      cert: secure.cert,
      ...(secure.ca === null ? {} : { ca: secure.ca, requestCert: true, rejectUnauthorized: true }),
    }, listener);
  const protocol = secure === null ? 'http' : 'https';

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address() as AddressInfo;
        resolve({ host, port: address.port, url: `${protocol}://${host}:${address.port}` });
      });
    }),
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
    }),
    closeNow: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
