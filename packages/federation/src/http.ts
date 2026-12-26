// Minimal node:http adapter around the federation site state machine.
//
// A site already decides role, epoch fencing and replication order without a
// socket. This adapter exposes one site over JSON request bodies: reads of the
// site snapshot and entries, append on a home, accept on a mirror, promote and
// mirror transitions. Request bodies are bounded; malformed JSON, oversize
// bodies and unknown routes are named refusals. When `tls` material is
// supplied it listens over node:https; a `ca` in that material turns the
// listener into mutual TLS (client certificates required and verified).

import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import {
  OAUTH_PROTECTED_RESOURCE_PATH, normalizeProtectedResourceMetadata,
} from '@agentix-e/operon-specs';
import type { ProtectedResourceMetadata } from '@agentix-e/operon-specs';
import { FederationError, FEDERATION_ERRORS } from './errors.js';
import {
  federationDelegateRequestInvalid,
} from './delegate.js';
import type {
  FederationAgentDelegate, FederationAgentDelegateRequest,
} from './delegate.js';
import { SITE_CONTRACT } from './site.js';
import { createFederationMemory } from './memory.js';
import type {
  BoundAddress, FederationHttpServer, FederationServerOptions, FederationSite, FederationTlsMaterial,
} from './types.js';

export const FEDERATION_HTTP_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 1048576,
});

export const FEDERATION_HTTP_ROUTES = Object.freeze([
  'GET /federation/site',
  'GET /federation/entries',
  'POST /federation/append',
  'POST /federation/accept',
  'POST /federation/promote',
  'POST /federation/mirror',
  'POST /federation/agent/delegate',
  'POST /federation/memory/propose',
  'POST /federation/memory/recall',
  'POST /federation/memory/erase',
]);

const DELEGATE_PATH = '/federation/agent/delegate';
const MEMORY_PATHS: Readonly<Record<string, 'propose' | 'recall' | 'erase'>> = Object.freeze({
  '/federation/memory/propose': 'propose',
  '/federation/memory/recall': 'recall',
  '/federation/memory/erase': 'erase',
});
const DISCOVERY_METHOD = 'GET';

const METHODS: Readonly<Record<string, string>> = Object.freeze({
  '/federation/site': 'GET',
  '/federation/entries': 'GET',
  '/federation/append': 'POST',
  '/federation/accept': 'POST',
  '/federation/promote': 'POST',
  '/federation/mirror': 'POST',
  [DELEGATE_PATH]: 'POST',
  '/federation/memory/propose': 'POST',
  '/federation/memory/recall': 'POST',
  '/federation/memory/erase': 'POST',
});

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPem = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const configError = (message: string): FederationError => new FederationError(FEDERATION_ERRORS.CONFIG, message);
const isDelegatePort = (value: unknown): value is FederationAgentDelegate =>
  isObject(value) && typeof (value as Partial<FederationAgentDelegate>).delegate === 'function';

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

const STATUS: Readonly<Record<string, number>> = Object.freeze({
  [FEDERATION_ERRORS.SCHEMA]: 400,
  [FEDERATION_ERRORS.REFERENCE_INVALID]: 400,
  [FEDERATION_ERRORS.JOB_INVALID]: 400,
  [FEDERATION_ERRORS.REQUEST_INVALID]: 400,
  [FEDERATION_ERRORS.NOT_HOME]: 409,
  [FEDERATION_ERRORS.NOT_MIRROR]: 409,
  [FEDERATION_ERRORS.EPOCH_FENCED]: 409,
  [FEDERATION_ERRORS.PROMOTION]: 409,
  [FEDERATION_ERRORS.REPLICATION_CONFLICT]: 409,
  [FEDERATION_ERRORS.SEQUENCE]: 409,
  [FEDERATION_ERRORS.PARITY]: 409,
  [FEDERATION_ERRORS.MEMORY_INPUT]: 400,
  [FEDERATION_ERRORS.MEMORY_FAILED]: 502,
  [FEDERATION_ERRORS.MEMORY_BACKEND]: 502,
  [FEDERATION_ERRORS.MEMORY_ERASE_UNSUPPORTED]: 501,
});

function tlsMaterial(tls: unknown): FederationTlsMaterial | null {
  if (tls === null) return null;
  if (!isObject(tls)) throw configError('tls must be an object with key and cert');
  const { key, cert, ca } = tls;
  if (!isPem(key) || !isPem(cert)) {
    throw configError('tls key and cert must be non-empty PEM strings');
  }
  let caValue: string | null = null;
  if (ca !== undefined && ca !== null) {
    if (!isPem(ca)) throw configError('tls ca must be a non-empty PEM string or null');
    caValue = ca;
  }
  return Object.freeze({ key, cert, ca: caValue });
}

async function readJsonObject(req: IncomingMessage, maxBodyBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBodyBytes) {
      throw new FederationError(FEDERATION_ERRORS.REQUEST_INVALID, 'request body exceeds the byte limit', { maxBodyBytes });
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.length === 0) {
    throw new FederationError(FEDERATION_ERRORS.REQUEST_INVALID, 'request needs a JSON object body');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FederationError(FEDERATION_ERRORS.REQUEST_INVALID, 'request body is not valid JSON');
  }
  if (!isObject(parsed)) {
    throw new FederationError(FEDERATION_ERRORS.REQUEST_INVALID, 'request body must be a JSON object');
  }
  return parsed;
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function refuse(res: ServerResponse, status: number, code: string, message: string): void {
  send(res, status, { ok: false, code, message });
}

export function createFederationServer(options: FederationServerOptions = {}): FederationHttpServer {
  const {
    site, host = FEDERATION_HTTP_DEFAULTS.host, port = FEDERATION_HTTP_DEFAULTS.port, tls = null,
    maxBodyBytes = FEDERATION_HTTP_DEFAULTS.maxBodyBytes, agentDelegate = null,
    protectedResource = null, memory = undefined,
  } = options;
  const rawSite: unknown = site;
  if (!isObject(rawSite) || !SITE_CONTRACT.every((method) => typeof rawSite[method] === 'function')) {
    throw new TypeError('federation server requires a site implementing the site contract');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw configError('maxBodyBytes must be a positive integer');
  }
  if (agentDelegate !== null && !isDelegatePort(agentDelegate)) {
    throw configError('agentDelegate provides delegate(request, sessionId)');
  }
  const federationSite = rawSite as unknown as FederationSite;
  const delegatePort: FederationAgentDelegate | null =
    agentDelegate === null ? null : agentDelegate as FederationAgentDelegate;
  const memoryFacade = createFederationMemory(federationSite, memory);
  const discovery: ProtectedResourceMetadata | null = protectedResource === null
    ? null
    : normalizeProtectedResourceMetadata(protectedResource);
  if (protectedResource !== null && discovery === null) {
    throw configError('protectedResource must be a closed RFC 9728 resource description');
  }
  const secure = tlsMaterial(tls);
  const listener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const path = req.url!.split('?')[0]!;
      // The RFC 9728 document is mounted only when a host configured one; an
      // unconfigured path stays an unknown route, like any other.
      const method = path === OAUTH_PROTECTED_RESOURCE_PATH && discovery !== null
        ? DISCOVERY_METHOD
        : METHODS[path];
      if (method === undefined) {
        refuse(res, 404, FEDERATION_ERRORS.ROUTE_UNKNOWN, `unknown route ${req.method} ${path}`);
        return;
      }
      if (req.method !== method) {
        refuse(res, 405, FEDERATION_ERRORS.METHOD_NOT_ALLOWED, `${path} only accepts ${method}`);
        return;
      }
      if (method === 'GET') {
        if (path === OAUTH_PROTECTED_RESOURCE_PATH) send(res, 200, discovery);
        else if (path === '/federation/site') send(res, 200, { ok: true, site: federationSite.read() });
        else send(res, 200, { ok: true, entries: federationSite.entries() });
        return;
      }
      if (MEMORY_PATHS[path] !== undefined) {
        let body: Record<string, unknown>;
        try {
          body = await readJsonObject(req, maxBodyBytes);
        } catch (error) {
          refuse(res, 400, FEDERATION_ERRORS.MEMORY_INPUT, (error as Error).message);
          return;
        }
        const operation = MEMORY_PATHS[path];
        if (operation === 'propose') {
          send(res, 200, { ok: true, ...(await memoryFacade.propose(body)) });
        } else if (operation === 'recall') {
          send(res, 200, { ok: true, ...(await memoryFacade.recall(body)) });
        } else {
          send(res, 200, { ok: true, ...(await memoryFacade.erase(body)) });
        }
        return;
      }
      if (path === DELEGATE_PATH) {
        if (delegatePort === null) {
          refuse(res, 501, FEDERATION_ERRORS.DELEGATE_UNWIRED, 'no agent delegate port is wired');
          return;
        }
        let body: Record<string, unknown>;
        try {
          body = await readJsonObject(req, maxBodyBytes);
        } catch (error) {
          refuse(res, 400, FEDERATION_ERRORS.DELEGATE_INPUT, (error as Error).message);
          return;
        }
        const invalid = federationDelegateRequestInvalid(body);
        if (invalid !== null) {
          refuse(res, 400, FEDERATION_ERRORS.DELEGATE_INPUT, invalid);
          return;
        }
        const session = req.headers['x-operon-session'];
        if (typeof session !== 'string' || session.trim().length === 0) {
          refuse(res, 400, FEDERATION_ERRORS.DELEGATE_INPUT, 'delegate needs an x-operon-session header');
          return;
        }
        let result: unknown;
        try {
          result = await delegatePort.delegate(body as unknown as FederationAgentDelegateRequest, session);
        } catch {
          refuse(res, 502, FEDERATION_ERRORS.DELEGATE_FAILED, 'the delegate port raised');
          return;
        }
        const problem = receiptProblem(result);
        if (problem !== null) {
          refuse(res, 502, FEDERATION_ERRORS.DELEGATE_FAILED, problem);
          return;
        }
        send(res, 200, result);
        return;
      }
      const body = await readJsonObject(req, maxBodyBytes);
      let payload;
      if (path === '/federation/append') {
        payload = { ok: true, reference: federationSite.append(body.content) };
      } else if (path === '/federation/accept') {
        payload = { ok: true, result: federationSite.accept(body.reference, body.content) };
      } else if (path === '/federation/promote') {
        payload = { ok: true, result: federationSite.assumeHome(body.epoch as number) };
      } else {
        payload = { ok: true, result: federationSite.assumeMirror(body.maxEpoch as number) };
      }
      send(res, 200, payload);
    } catch (err) {
      const failure = err as { code?: unknown; message?: unknown } | null | undefined;
      const code = typeof failure?.code === 'string' ? failure.code : FEDERATION_ERRORS.INTERNAL;
      const message = typeof failure?.message === 'string' ? failure.message : 'internal error';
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
    listen: (): Promise<BoundAddress> => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address() as AddressInfo;
        resolve({ host, port: address.port, url: `${protocol}://${host}:${address.port}` });
      });
    }),
    close: (): Promise<void> => new Promise((resolve) => {
      server.close(() => resolve());
    }),
    closeNow: (): Promise<void> => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
