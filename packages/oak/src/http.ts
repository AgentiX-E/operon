// A minimal node:http adapter around the compiled-kernel router.
//
// The router returns `{ status, body }` and never touches a socket, so the
// routes and refusals are testable without a listener. This adapter exists for
// the process entry: it parses the path, reads a bounded JSON body (1 MiB by
// default), hands the request to the router and writes the JSON response. When
// `tls` material is supplied it listens over node:https; a `ca` in that
// material turns the listener into mutual TLS (client certificates required and
// verified against the CA).

import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { OAK_ERRORS, OakError } from './errors.js';
import { createOakRouter } from './router.js';
import type { OakRequest, OakRouter } from './router.js';
import { assertOakProvider } from './provider.js';

export const OAK_HTTP_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 1048576,
});

export interface OakBoundAddress {
  host: string;
  port: number;
  url: string;
}

export interface OakTlsMaterial {
  readonly key: string;
  readonly cert: string;
  readonly ca: string | null;
}

export interface OakHttpServerOptions {
  readonly provider?: unknown;
  readonly router?: OakRouter;
  readonly host?: string;
  readonly port?: number;
  readonly tls?: unknown;
  readonly maxBodyBytes?: number;
}

export interface OakHttpServer {
  readonly server: HttpServer | HttpsServer;
  readonly router: OakRouter;
  listen(): Promise<OakBoundAddress>;
  close(): Promise<void>;
  closeNow(): Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isPem = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function tlsMaterial(tls: unknown): OakTlsMaterial | null {
  if (tls === null || tls === undefined) return null;
  if (!isRecord(tls)) throw new OakError(OAK_ERRORS.CONFIG, 'tls must be an object with key and cert');
  const key = tls.key;
  const cert = tls.cert;
  const ca = tls.ca;
  if (!isPem(key) || !isPem(cert)) {
    throw new OakError(OAK_ERRORS.CONFIG, 'tls key and cert must be non-empty PEM strings');
  }
  if (ca !== undefined && ca !== null && !isPem(ca)) {
    throw new OakError(OAK_ERRORS.CONFIG, 'tls ca must be a non-empty PEM string or null');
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
      throw new OakError(OAK_ERRORS.REQUEST_INVALID, 'request body exceeds the byte limit', { maxBodyBytes });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function headersOf(req: IncomingMessage): Record<string, string | string[] | undefined> {
  const headers: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(req.headers)) headers[key] = value as string | string[] | undefined;
  return headers;
}

export function createOakServer(options: OakHttpServerOptions = {}): OakHttpServer {
  const {
    host = OAK_HTTP_DEFAULTS.host,
    port = OAK_HTTP_DEFAULTS.port,
    tls = null,
    maxBodyBytes = OAK_HTTP_DEFAULTS.maxBodyBytes,
  } = options;
  const router = options.router ?? createOakRouter(assertOakProvider(options.provider));
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new OakError(OAK_ERRORS.CONFIG, 'maxBodyBytes must be a positive integer');
  }
  const secure = tlsMaterial(tls);

  const listener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = req.method!;
      let body: unknown;
      if (method !== 'GET' && method !== 'HEAD') {
        const raw = await readBody(req, maxBodyBytes);
        if (raw.trim().length > 0) {
          try {
            body = JSON.parse(raw);
          } catch {
            send(res, 400, { ok: false, code: OAK_ERRORS.REQUEST_INVALID, message: 'request body is not valid JSON' });
            return;
          }
        }
      }
      const request: OakRequest = {
        method,
        path: req.url!,
        headers: headersOf(req),
        ...(body === undefined ? {} : { body }),
      };
      const response = router.handle(request);
      send(res, response.status, response.body);
    } catch (err) {
      const details = err as { code?: unknown; message?: unknown } | null | undefined;
      const code = typeof details?.code === 'string' ? details.code : OAK_ERRORS.CONFIG;
      const message = typeof details?.message === 'string' ? details.message : 'internal error';
      const status = code === OAK_ERRORS.REQUEST_INVALID ? 400 : 500;
      send(res, status, { ok: false, code, message });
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
    router,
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
