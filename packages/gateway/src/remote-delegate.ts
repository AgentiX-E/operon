// Gateway-side client for a remote agent delegate endpoint.
//
// The browser-facing gateway resolves a session and a closed envelope, then
// forwards the envelope to the host process that owns the authoritative
// journal. This module is the second hop: it posts the same envelope over
// HTTP or HTTPS (with optional mutual TLS) to `/node/agent/delegate` and
// returns exactly the receipt the gateway contract expects. Network failures,
// timeouts, oversize responses and unreadable bodies collapse to
// `E_GATEWAY_DELEGATE_TRANSPORT`; a host refusal that names a code keeps that
// code, and a malformed success stays `E_GATEWAY_DELEGATE_FAILED`.

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { STREAM_ERRORS, DELEGATE_ERRORS } from './stream.js';
import type { AgentDelegatePort, AgentDelegateRequest } from './stream.js';

export const REMOTE_DELEGATE_DEFAULTS = Object.freeze({
  timeoutMs: 30000,
  maxResponseBytes: 1048576,
});

export interface RemoteDelegateTls {
  readonly key: string;
  readonly cert: string;
  readonly ca?: string | null;
}

export interface RemoteAgentDelegateOptions {
  /** Full URL of the host delegate endpoint, http(s)://host:port/path. */
  readonly endpoint: string;
  /** Client certificate material; only meaningful for an https endpoint. */
  readonly tls?: RemoteDelegateTls | null;
  /** Whole-round-trip deadline in milliseconds. */
  readonly timeoutMs?: number;
  /** Largest accepted response body in bytes. */
  readonly maxResponseBytes?: number;
  /** Static headers added to every request (for example a service token). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Maps a host response body to a delegate receipt; the body itself by default. */
  readonly interpret?: (body: unknown) => unknown;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

function configError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: STREAM_ERRORS.CONFIG });
}

function validTls(value: unknown): RemoteDelegateTls | null {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value)) throw configError('tls must be an object with key and cert');
  const { key, cert, ca } = value;
  if (!isNonEmptyString(key) || !isNonEmptyString(cert)) {
    throw configError('tls key and cert must be non-empty PEM strings');
  }
  if (ca !== undefined && ca !== null && !isNonEmptyString(ca)) {
    throw configError('tls ca must be a non-empty PEM string or null');
  }
  return Object.freeze({ key, cert, ca: ca ?? null });
}

function validateEndpoint(endpoint: unknown): URL {
  if (!isNonEmptyString(endpoint)) throw configError('endpoint must be a non-empty URL string');
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw configError('endpoint must be an absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw configError('endpoint must use http or https');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw configError('endpoint must not embed credentials');
  }
  return url;
}

function positiveInt(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw configError(`${label} must be a positive integer`);
  }
  return value;
}

/** Validate a delegate receipt; return the acceptable shape or null. */
function receiptOf(parsed: unknown): unknown | null {
  if (!isPlainObject(parsed) || typeof parsed.ok !== 'boolean') return null;
  if (parsed.ok === false) {
    return isNonEmptyString(parsed.code) ? { ok: false, code: parsed.code } : null;
  }
  const authority = parsed.authority;
  if (!isPlainObject(authority) || typeof authority.position !== 'number'
    || !Number.isInteger(authority.position) || authority.position < 0
    || !isNonEmptyString(authority.digest)) {
    return null;
  }
  return {
    ok: true,
    value: parsed.value === undefined ? null : parsed.value,
    authority: { position: authority.position, digest: authority.digest },
  };
}

/**
 * Create a gateway delegate port backed by one remote host endpoint.
 *
 * The returned port never throws: every failure is a refused receipt so the
 * gateway can answer 200 with the refusal instead of a 5xx, while the browser
 * host surfaces the named code unchanged.
 */
export function createRemoteAgentDelegate(options: RemoteAgentDelegateOptions): AgentDelegatePort {
  const raw: unknown = options;
  if (!isPlainObject(raw)) throw configError('remote delegate options must be an object');
  const url = validateEndpoint(raw.endpoint);
  const tls = validTls(raw.tls);
  if (tls !== null && url.protocol !== 'https:') {
    throw configError('tls material requires an https endpoint');
  }
  const timeoutMs = positiveInt(raw.timeoutMs, REMOTE_DELEGATE_DEFAULTS.timeoutMs, 'timeoutMs');
  const maxResponseBytes = positiveInt(
    raw.maxResponseBytes, REMOTE_DELEGATE_DEFAULTS.maxResponseBytes, 'maxResponseBytes',
  );
  const rawHeaders = raw.headers;
  if (rawHeaders !== undefined && (!isPlainObject(rawHeaders)
    || Object.values(rawHeaders).some((value) => typeof value !== 'string'))) {
    throw configError('headers must be an object of string values');
  }
  const extraHeaders: Readonly<Record<string, string>> = Object.freeze({
    ...((rawHeaders ?? {}) as Readonly<Record<string, string>>),
  });
  if (raw.interpret !== undefined && typeof raw.interpret !== 'function') {
    throw configError('interpret must be a function');
  }
  const interpret = raw.interpret as ((body: unknown) => unknown) | undefined;
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const transport = (payload: string, sessionId: string): Promise<{ status: number | undefined; body: string } | null> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (value: { status: number | undefined; body: string } | null): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const req = send(url, {
        method: 'POST',
        headers: {
          ...extraHeaders,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'x-operon-session': sessionId,
        },
        ...(tls === null ? {} : { key: tls.key, cert: tls.cert, ...(tls.ca === null ? {} : { ca: tls.ca }) }),
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxResponseBytes) {
            res.destroy();
            finish(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy();
        finish(null);
      });
      req.on('error', () => finish(null));
      req.end(payload);
    });

  return Object.freeze({
    delegate: async (request: AgentDelegateRequest, sessionId: string): Promise<unknown> => {
      if (!isPlainObject(request) || !isNonEmptyString(sessionId)) {
        return { ok: false, code: DELEGATE_ERRORS.INPUT };
      }
      let payload: string;
      try {
        payload = JSON.stringify(request);
      } catch {
        return { ok: false, code: DELEGATE_ERRORS.INPUT };
      }
      const response = await transport(payload, sessionId);
      if (response === null) return { ok: false, code: DELEGATE_ERRORS.TRANSPORT };
      let parsed: unknown;
      try {
        parsed = JSON.parse(response.body);
      } catch {
        return { ok: false, code: DELEGATE_ERRORS.TRANSPORT };
      }
      if (response.status !== 200) {
        const code = isPlainObject(parsed) && isNonEmptyString(parsed.code) ? parsed.code : DELEGATE_ERRORS.TRANSPORT;
        return { ok: false, code };
      }
      const receipt = interpret === undefined ? parsed : interpret(parsed);
      return receiptOf(receipt) ?? { ok: false, code: DELEGATE_ERRORS.FAILED };
    },
  });
}
