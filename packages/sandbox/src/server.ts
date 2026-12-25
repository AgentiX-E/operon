// Sandbox HTTP surface: the network form of the gateway.
//
// Four routes cover the read side (health, capabilities, providers) and the
// one write side (run). The module owns transport concerns only -- JSON body
// limits, status mapping and error envelopes -- and delegates every request
// decision to the injected gateway, so the HTTP layer cannot widen the
// eleven-field contract or bypass tier admission.

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { TIERS, resolveAdmission } from './tiers.js';
import type { AdmissionResult } from './tiers.js';
import type { SandboxGateway } from './gateway.js';
import type { ProviderRegistry } from './registry.js';

export const SANDBOX_HTTP_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 1_048_576,
});

export const SANDBOX_HTTP_ERRORS = Object.freeze({
  ROUTE_NOT_FOUND: 'E_SANDBOX_ROUTE_NOT_FOUND',
  METHOD_NOT_ALLOWED: 'E_SANDBOX_METHOD_NOT_ALLOWED',
  BODY_TOO_LARGE: 'E_SANDBOX_BODY_TOO_LARGE',
  BODY_INVALID: 'E_SANDBOX_BODY_INVALID',
});

export interface SandboxHttpOptions {
  readonly gateway: SandboxGateway;
  readonly registry?: ProviderRegistry;
  readonly declaredTier?: string;
  readonly available?: string[];
  readonly profile?: 'production' | 'development';
  readonly maxBodyBytes?: number;
  readonly host?: string;
  readonly port?: number;
}

export interface SandboxHttpServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

type Json = Record<string, unknown>;

interface RouteSpec {
  readonly method: 'GET' | 'POST';
  handle(options: ResolvedOptions, body: unknown): Promise<Json> | Json;
}

interface ResolvedOptions {
  readonly gateway: SandboxGateway;
  readonly registry: ProviderRegistry | undefined;
  readonly admission: AdmissionResult;
  readonly declaredTier: string;
  readonly maxBodyBytes: number;
}

const statusFor = (code: string): number => {
  if (code === SANDBOX_ERRORS.DISABLED) return 503;
  if (code === SANDBOX_ERRORS.REQUEST_INVALID) return 400;
  if (code === SANDBOX_ERRORS.PROVIDER_UNKNOWN) return 404;
  if (code === SANDBOX_ERRORS.REGISTRY_FROZEN) return 409;
  if (code === SANDBOX_ERRORS.CRASH) return 502;
  return 500;
};

const ROUTES: Readonly<Record<string, RouteSpec>> = Object.freeze({
  '/sandbox/health': {
    method: 'GET',
    handle: () => ({ ok: true, status: 'ok' }),
  },
  '/sandbox/capabilities': {
    method: 'GET',
    handle: (options) => ({
      declaredTier: options.declaredTier,
      effectiveTier: options.admission.effectiveTier,
      degraded: options.admission.degraded,
      tiers: [...TIERS],
      providers: options.registry === undefined ? [] : options.registry.list(),
    }),
  },
  '/sandbox/providers': {
    method: 'GET',
    handle: (options) => ({
      providers: options.registry === undefined ? [] : options.registry.list(),
    }),
  },
  '/sandbox/run': {
    method: 'POST',
    async handle(options, body) {
      const result = await options.gateway.run(body);
      return {
        exitCode: result.exitCode,
        stdout: Buffer.from(result.stdoutBytes).toString('utf8'),
        stderr: Buffer.from(result.stderrBytes).toString('utf8'),
        stdoutBytes: Buffer.from(result.stdoutBytes).toString('base64'),
        stderrBytes: Buffer.from(result.stderrBytes).toString('base64'),
        artifacts: result.artifacts,
        sbomDigest: result.sbomDigest,
        attestation: result.attestation,
        providerId: result.providerId,
        checks: result.checks,
        timings: result.timings as Json,
      };
    },
  },
});

const write = (res: ServerResponse, status: number, payload: Json, headers: Record<string, string> = {}): void => {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
};

const readBody = async (req: IncomingMessage, maxBodyBytes: number): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      const buffer = Buffer.from(chunk as Buffer);
      size += buffer.length;
      if (size > maxBodyBytes) {
        throw new SandboxError(SANDBOX_HTTP_ERRORS.BODY_TOO_LARGE, `request body exceeds ${maxBodyBytes} bytes`);
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (error instanceof SandboxError) throw error;
    throw new SandboxError(SANDBOX_HTTP_ERRORS.BODY_INVALID, 'request body could not be read');
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw new SandboxError(SANDBOX_HTTP_ERRORS.BODY_INVALID, `request body is not valid JSON: ${(error as Error).message}`);
  }
};

export function createSandboxHttpHandler(options: SandboxHttpOptions): (req: IncomingMessage, res: ServerResponse) => void {
  if (options === null || typeof options !== 'object' || typeof options.gateway?.run !== 'function') {
    throw new TypeError('sandbox http handler requires a gateway');
  }
  const declaredTier = options.declaredTier ?? 'J+D';
  const available = options.available ?? ['J+D'];
  const admission = resolveAdmission({ declared: declaredTier, available, profile: options.profile ?? 'production' });
  const resolved: ResolvedOptions = {
    gateway: options.gateway,
    registry: options.registry,
    admission,
    declaredTier,
    maxBodyBytes: options.maxBodyBytes ?? SANDBOX_HTTP_DEFAULTS.maxBodyBytes,
  };

  return (req, res) => {
    const path = (req.url as string).split('?')[0] as string;
    const route = ROUTES[path];
    if (route === undefined) {
      write(res, 404, { error: { code: SANDBOX_HTTP_ERRORS.ROUTE_NOT_FOUND, message: `unknown sandbox route ${path}` } });
      return;
    }
    if (req.method !== route.method) {
      write(res, 405, {
        error: { code: SANDBOX_HTTP_ERRORS.METHOD_NOT_ALLOWED, message: `${path} requires ${route.method}` },
      }, { allow: route.method });
      return;
    }
    void (async () => {
      try {
        const body = route.method === 'POST' ? await readBody(req, resolved.maxBodyBytes) : undefined;
        const payload = await route.handle(resolved, body);
        write(res, 200, payload);
      } catch (error) {
        if (error instanceof SandboxError) {
          const status = error.code === SANDBOX_HTTP_ERRORS.BODY_TOO_LARGE
            ? 413
            : error.code === SANDBOX_HTTP_ERRORS.BODY_INVALID
              ? 400
              : statusFor(error.code);
          write(res, status, { error: { code: error.code, message: error.message } });
          return;
        }
        const failureMessage = error instanceof Error ? error.message : 'sandbox request failed';
        write(res, 500, { error: { code: SANDBOX_ERRORS.CRASH, message: failureMessage } });
      }
    })();
  };
}

export async function startSandboxHttpServer(options: SandboxHttpOptions): Promise<SandboxHttpServer> {
  const handler = createSandboxHttpHandler(options);
  const host = options.host ?? SANDBOX_HTTP_DEFAULTS.host;
  const port = options.port ?? SANDBOX_HTTP_DEFAULTS.port;
  const server: Server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const boundPort = (server.address() as { port: number }).port;
  return {
    url: `http://${host}:${boundPort}`,
    port: boundPort,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

