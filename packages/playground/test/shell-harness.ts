// Shared harness for the shell end-to-end tests: a real HTTP server over a
// real socket, the shell sources served from the repository, and a readable
// projection of Chromium's accessibility tree.

import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { encodeStream } = __gateway;
type EncodableStream = __gateway.EncodableStream;
type GatewayLike = __gateway.GatewayLike;

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const examplesRoot = resolve(repoRoot, 'examples', 'shell') + sep;
const shellIndex = 'examples/shell/index.html';
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(
  predicate: () => boolean,
  options: { timeout?: number; interval?: number } = {},
): Promise<void> {
  const { timeout = 10000, interval = 25 } = options;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(interval);
  }
  throw new Error('timed out waiting for condition');
}

export interface AxNode {
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  properties?: readonly { name?: string; value?: { value?: unknown } }[];
}

export interface NormalizedAxNode {
  role: string;
  name: string;
  props: Record<string, unknown>;
}

/** A readable view of Chromium's accessibility tree: role, name and states. */
export function normalizeAx(nodes: readonly unknown[]): NormalizedAxNode[] {
  return (nodes as readonly AxNode[])
    .filter((node) => node.ignored !== true)
    .map((node) => ({
      role: ((node.role?.value ?? '') as string).replace(/[^a-z]/gi, '').toLowerCase(),
      name: (node.name?.value ?? '') as string,
      props: Object.fromEntries((node.properties ?? []).map((p) => [p.name, p.value?.value])),
    }));
}

export interface RecordedShellRequest {
  method: string | undefined;
  path: string;
  query: string;
  headers: IncomingHttpHeaders;
}

export interface ShellEntryRequest {
  method: string | undefined;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

export interface ShellEntryReply {
  status: number;
  body: unknown;
}

export interface ShellServer {
  url: string;
  requests: RecordedShellRequest[];
  setBlocked: (value: unknown) => void;
  blockedRequests: () => number;
  close: () => Promise<void>;
}

/**
 * Serve the shell and its package sources over a real socket and route every
 * /gateway/* path through the real gateway (the same Gateway.handle the
 * node:http adapter calls). The shell page is booted with a server-rendered
 * session handle, as a host would render it. An optional `entries` handler
 * answers the product-entry routes (`/skills/*`) with the host's own reply.
 */
export async function startShellServer(input: {
  gateway: GatewayLike;
  bootSession: string;
  entries?: (request: ShellEntryRequest) => ShellEntryReply | null | Promise<ShellEntryReply | null>;
  /** When set, the page advertises the Learn entry for this agent id. */
  learnAgent?: string;
  /** When set, the page advertises the Improve entry with this payload. */
  improve?: { readonly digest: string; readonly failureRunIds: readonly string[] };
  /** When set, the page advertises the Build entry for this agent and session. */
  build?: { readonly agentId: string; readonly sessionId: string };
  /** When false, the page does not advertise the Import entry (default true). */
  importSurface?: boolean;
  /** When true, the page advertises the Audit entry over `/audit/*` routes. */
  auditSurface?: boolean;
  /** When true, the page advertises the task-run surface over `/task-runs*` routes. */
  taskRunSurface?: boolean;
  /** When set, the page advertises the session panel with this default session id. */
  sessionSurface?: string;
}): Promise<ShellServer> {
  const { gateway, bootSession, entries, learnAgent, improve, build, importSurface = true, auditSurface, taskRunSurface, sessionSurface } = input;
  const requests: RecordedShellRequest[] = [];
  let blocked = false;
  let blockedCount = 0;
  const server = createServer(async (req, res) => {
    if (blocked) {
      blockedCount += 1;
      req.socket.destroy();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    requests.push({ method: req.method, path: pathname, query: url.search, headers: req.headers });
    if (pathname.startsWith('/gateway/')) {
      let body: unknown = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8');
        body = raw.length > 0 ? (JSON.parse(raw) as unknown) : null;
      }
      const result = gateway.handle({ method: req.method, path: pathname, headers: req.headers as unknown as Record<string, string | undefined>, body });
      if (result.headers?.['content-type'] === 'text/event-stream') {
        res.writeHead(result.status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.end(encodeStream(result.body as unknown as EncodableStream));
        return;
      }
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result.body));
      return;
    }
    if (entries && (pathname === '/skills' || pathname.startsWith('/skills/') || pathname.startsWith('/agents/') || pathname === '/runs' || pathname.startsWith('/runs/') || pathname === '/audit/trails' || pathname.startsWith('/audit/trails/') || pathname === '/task-runs' || pathname.startsWith('/task-runs/') || pathname === '/sessions/turns' || pathname === '/sessions/summary' || pathname === '/sessions/recall')) {
      let body: unknown = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8');
        body = raw.length > 0 ? (JSON.parse(raw) as unknown) : null;
      }
      const reply = await entries({
        method: req.method,
        path: pathname,
        query: Object.fromEntries(url.searchParams),
        body,
      });
      if (reply !== null) {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
        return;
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('GET only');
      return;
    }
    const allowed = pathname.startsWith('/packages/') || pathname.startsWith('/examples/shell/');
    if (!allowed) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const file = resolve(repoRoot, pathname.slice(1));
    const underPackages = `${resolve(repoRoot) + sep}packages${sep}`;
    if (!(file.startsWith(underPackages) || file.startsWith(examplesRoot)) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    if (pathname === `/${shellIndex}`) {
      const html = readFileSync(file, 'utf8');
      let injected = url.searchParams.get('anonymous') === '1'
        ? html
        : html.replace(
          '<meta name="operon-session" content="">',
          `<meta name="operon-session" content="${bootSession}">`,
        );
      if (entries && importSurface) {
        injected = injected.replace(
          '<meta name="operon-import" content="">',
          '<meta name="operon-import" content="resources">',
        );
      }
      if (learnAgent !== undefined) {
        injected = injected.replace(
          '<meta name="operon-learn" content="">',
          `<meta name="operon-learn" content="${learnAgent}">`,
        );
      }
      if (improve !== undefined) {
        const payload = JSON.stringify({ digest: improve.digest, failureRunIds: improve.failureRunIds })
          .replace(/&/g, '&amp;')
          .replace(/"/g, '&quot;')
          .replace(/</g, '&lt;');
        injected = injected.replace(
          '<meta name="operon-improve" content="">',
          `<meta name="operon-improve" content="${payload}">`,
        );
      }
      if (auditSurface === true) {
        injected = injected.replace(
          '<meta name="operon-audit" content="">',
          '<meta name="operon-audit" content="trails">',
        );
      }
      if (taskRunSurface === true) {
        injected = injected.replace(
          '<meta name="operon-task-runs" content="">',
          '<meta name="operon-task-runs" content="runs">',
        );
      }
      if (sessionSurface !== undefined) {
        const escaped = sessionSurface.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
        injected = injected.replace(
          '<meta name="operon-sessions" content="">',
          `<meta name="operon-sessions" content="${escaped}">`,
        );
      }
      if (build !== undefined) {
        const payload = JSON.stringify({ agentId: build.agentId, sessionId: build.sessionId })
          .replace(/&/g, '&amp;')
          .replace(/"/g, '&quot;')
          .replace(/</g, '&lt;');
        injected = injected.replace(
          '<meta name="operon-build" content="">',
          `<meta name="operon-build" content="${payload}">`,
        );
      }
      res.writeHead(200, { 'content-type': MIME['.html'] });
      res.end(injected);
      return;
    }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return new Promise<ShellServer>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolveListen({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        setBlocked: (value) => { blocked = Boolean(value); },
        blockedRequests: () => blockedCount,
        close: () => new Promise<void>((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}
