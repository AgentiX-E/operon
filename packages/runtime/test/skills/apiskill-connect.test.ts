import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import net from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  API_SKILL_ERRORS, CONNECT_TRANSPORT_DEFAULTS, CONNECT_TRANSPORT_METRICS_SCHEMA, createConnectTransport,
  createStaffProxy, fingerprintCredential,
} from '../../dist/skills/index.js';
import type { ConnectTransportResponse } from '../../dist/skills/index.js';

const errorOf = (err: unknown): { code?: string } => err as { code?: string };
const isCode = (code: string) => (err: unknown): boolean => errorOf(err).code === code;

type EchoBody = {
  method: string;
  url: string;
  headers: Record<string, string>;
  rawHeaders: string[];
  body: string;
  secure: boolean;
  host: string;
};
const asJsonResponse = (response: ConnectTransportResponse): ConnectTransportResponse & { body: EchoBody } =>
  response as ConnectTransportResponse & { body: EchoBody };

const CERT = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUNUDi8ZijaMA8VX462IC8pjOyqKAwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyMDA2Mjc0M1oXDTM2MTIx
NzA2Mjc0M1owFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAxn/tf9UrxhR0TyYvE1zLnwSYXBoizo11Bzpe5SdvjhH5
qMP2ZiXz7i3oQgkc6VXQFhdSjLqUN28T1xT3taZPylXPShhILtu+9iCOoIDEwHtG
C2OOpX3kQ5VhGMWLRTwUA15HROaNKe1FDyKy35/8TTyg5SI3RV0oFJKdxNUDCF+9
hKa42+nhlj8k44m1uShQBiypJSu/dgpMrVg41DnRt8Sb3KWxwnZTNAZhzMqLWrbL
cOZLRxV5cGZvD51UWAGFBH7IhOMARhCm6nEjuuogaqZ8VGn4zHQWkjtYIQ7gHZHb
0hsuTddmV29KRefl6htcrRxgP0UmSlrByOTsXg9FswIDAQABo28wbTAdBgNVHQ4E
FgQUdMN2I46Y2ET9/la4154lcahMLDUwHwYDVR0jBBgwFoAUdMN2I46Y2ET9/la4
154lcahMLDUwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SH
BH8AAAEwDQYJKoZIhvcNAQELBQADggEBAJoVNyoXU3864pQgnq0YQYGaOQCz84jP
MROwHkL2GZxPMKXaUV0C/vmhmF9f8iM7CCuSZn6QVq1zUrjHoJ+NAx/KvWRS9fGk
Ys5VR7g0+HCQjDV4P1TKW2nHUD6hKJXIouMPHgZ67DS5mqCanMzmg7xsXw1BPDhX
uuvNfRFcbh5glc8rjxJRJNrsRzbgvzZN2ZLVBnauY4pqd+qOkBhA5rQNDB9c2lYj
f7w+faWgUuxpRCVHO5+YWVl628wwqyiy25Li8RWc4+gaftfR7dJpO6TMnQuc2bHm
R4D4kxp6ewisX1uoIEprNIOIZOu5etIHyycy7URsvpS35FGXAqolDuQ=
-----END CERTIFICATE-----`;
const KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDGf+1/1SvGFHRP
Ji8TXMufBJhcGiLOjXUHOl7lJ2+OEfmow/ZmJfPuLehCCRzpVdAWF1KMupQ3bxPX
FPe1pk/KVc9KGEgu2772II6ggMTAe0YLY46lfeRDlWEYxYtFPBQDXkdE5o0p7UUP
IrLfn/xNPKDlIjdFXSgUkp3E1QMIX72Eprjb6eGWPyTjibW5KFAGLKklK792Ckyt
WDjUOdG3xJvcpbHCdlM0BmHMyotatstw5ktHFXlwZm8PnVRYAYUEfsiE4wBGEKbq
cSO66iBqpnxUafjMdBaSO1ghDuAdkdvSGy5N12ZXb0pF5+XqG1ytHGA/RSZKWsHI
5OxeD0WzAgMBAAECggEAPuMqwFQuARxb2POU+IJutFuFVbCmFGB2kiqpA9qhmhYR
zaj/+E7P4EbFDZ7LfRVFzqnm6lT2PjW/yGWJMRCWuNjEyom03Lub3WhlJ26EZyLn
Bxasi7u9xLefwnRbcjzdbk/BLpAIax8TwP7SQszx5xptMwrLDfu8hgAJYeHGizES
MZTZyXdRDm2QqC5/gKFqg38R2d3Uz45PsyZa47KVN7im/d0I0z90EVaG/3v3mtTT
AOCIs4ULUUfu5IRrcEbbhBNb8Cv22r1qdcMcmwj/uMqNvYTsccHlSvLXiUx/ODR6
IjnVS8w5ap6EiwQzhcLubr31QPIaybLo44h8NnqkaQKBgQD7PGr8+pr27Ffo2h65
oMupOISRT7ecUYpk6pRF2D4VKocPJoCfkUskTxJXEzyc6Q85SLZlz1MZ30ov6KQg
Wff8UjVv+whbPpVWaHnmT8dwTAkq5hFyXlPagvnHLqWWLsBZHCF16E8pHvSKqQRo
rEOjP0IcoCEab6PyxcPYCEV59QKBgQDKQ4Ky3P3a8lHfVV3SEv/htyKx0bvpeN6n
w61ZNWWGl/GziyBdb7BTsELvXYB6jEgBi+cIkdCdtEJOXIeMlZ0vDG4QNNSHYU/f
755QaqjWWBEymyfinEJZnZmX/2srOTTuuNYbHLT+N9n7AqkW5/k73kTwq0scHprQ
Km5zcj8wBwKBgQDrFOabXrdf81hyxp5XXZET/5F0Et6gw1+2/BTPof69eXS1BXb3
WFGyYNataY+e1yjqlhIuA6gjnl7ho1Ln/qdfj2D3LjLshgvgtZPSoLXiaxNs86hB
lufpoAKukQRaGdbbysm4dS6VMKTrlilM9Fu5xfhLpr4y6WHESa7uVxcDfQKBgQCJ
h5INMLrj7zTAWPlsaELZJX9Pzb6qJ+etxx3NtMMN268bWBRvtAv/O7CntbowmcY0
Vv6HEy74rKMRSVVZwDmazibgmiuQyhhXukS5hWy8IjG/aUSbj4iGCuVvNtuWDlXx
pHjhAooG+c8cIFj9HEqZ7K6PvslZm23E8bUchqh0bQKBgGB5mkmxFUEh2BQjaKFK
zaHE9SDn/fIzEmribvjCYeDlM3UQwnm3NqIWzRBOcUKEWaenN9HR2i6er9WFYGzY
832A1AotXZ0g4Vu1ePhurqJOhl7ZINPxKU3jTSTIDK1wGzn4GsAp+qIQALuJunhz
jbbxu4YisoKZsHjcj9tqy3im
-----END PRIVATE KEY-----`;

type ListenableServer = {
  listen(port: number, host: string, callback: () => void): unknown;
};
type CloseableServer = {
  closeAllConnections?: () => void;
  close(callback: () => void): unknown;
};

const listen = (server: ListenableServer): Promise<void> =>
  new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
const closeServer = (server: CloseableServer): Promise<void> => new Promise<void>((resolve) => {
  server.closeAllConnections?.();
  server.close(() => resolve());
});

async function httpTarget() {
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/slow') {
      await new Promise((resolve) => setTimeout(resolve, 120));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"slow":true}');
      return;
    }
    if (req.url === '/truncated') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: 'x'.repeat(120) }));
      return;
    }
    if (req.url === '/chunked') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"a":');
      setTimeout(() => res.end('1}'), 10);
      return;
    }
    if (req.url === '/partial') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"partial":');
      setTimeout(() => res.destroy(), 10);
      return;
    }
    if (req.url === '/bad-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not json');
      return;
    }
    if (req.url === '/empty-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('');
      return;
    }
    if (req.url === '/text') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('plain text');
      return;
    }
    if (req.url === '/no-type') {
      res.writeHead(200, { 'content-length': '2' });
      res.end('{}');
      return;
    }
    if (req.url === '/reserved-response') {
      res.setHeader('__proto__', 'kept');
      res.setHeader('content-type', 'application/json');
      res.writeHead(200);
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      method: req.method, url: req.url, headers: req.headers, rawHeaders: req.rawHeaders, body,
    }));
  });
  await listen(server);
  return { server, port: (server.address() as AddressInfo).port };
}

async function httpsTarget() {
  const server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ secure: true, url: req.url, host: req.headers.host }));
  });
  await listen(server);
  return { server, port: (server.address() as AddressInfo).port };
}

async function proxyServer(mode: string = 'ok') {
  const connects: string[] = [];
  const proxyAuth: Array<string | null> = [];
  const sockets = new Set<Socket>();
  const server = createHttpServer();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('connect', (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    connects.push(req.url as string);
    proxyAuth.push(req.headers['proxy-authorization'] ?? null);
    clientSocket.on('error', () => {});
    if (mode === '407') {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n');
      return;
    }
    if (mode === '403') {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    if (mode === 'garbage') {
      clientSocket.end('NOT-HTTP\r\n\r\n');
      return;
    }
    if (mode === 'extra') {
      clientSocket.end('HTTP/1.1 200 Connection Established\r\n\r\nEXTRA');
      return;
    }
    if (mode === 'close') {
      clientSocket.destroy();
      return;
    }
    if (mode === 'silent') return;
    if (mode === 'no-headers') {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n');
      return;
    }
    if (mode === 'huge-header') {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\nX-Pad: ' + 'x'.repeat(64));
      return;
    }
    const [host, port] = (req.url as string).split(':') as [string, string];
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
      clientSocket.on('close', () => upstream.destroy());
    });
    upstream.on('error', () => clientSocket.destroy());
  });
  await listen(server);
  return {
    server,
    port: (server.address() as AddressInfo).port,
    connects,
    proxyAuth,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

test('CONNECT_TRANSPORT validates proxy and request configuration', () => {
  assert.equal(CONNECT_TRANSPORT_DEFAULTS.connectTimeoutMs, 10000);
  for (const value of [null, [], 'x']) {
    assert.throws(() => createConnectTransport(value), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const proxy of [undefined, null, 5, {}, { host: ' ', port: 80 }, { host: 'h', port: 0 },
    { host: 'h', port: 70000 }, { host: 'h', port: 80, username: '' },
    { host: 'h', port: 80, username: 'u', password: 5 }, { host: 'h', port: 80, password: 'p' }]) {
    assert.throws(() => createConnectTransport({ proxy }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const url of ['not a url', 'ftp://proxy:8080', 'http://proxy:8080/path', 'http://proxy:8080?x=1',
    'http://proxy:8080#f']) {
    assert.throws(() => createConnectTransport({ proxy: url }), isCode(API_SKILL_ERRORS.INPUT));
  }
  const defaultsUrl = createConnectTransport({ proxy: 'http://127.0.0.1' });
  assert.equal(defaultsUrl.request instanceof Function, true);
  for (const [key, value] of [
    ['connectTimeoutMs', 0], ['requestTimeoutMs', 1.5], ['maxHeaderBytes', 0], ['maxResponseBytes', 0],
    ['rejectUnauthorized', 'true'],
  ] as Array<[string, unknown]>) {
    assert.throws(() => createConnectTransport({ proxy: { host: '127.0.0.1', port: 80 }, [key]: value }),
      isCode(API_SKILL_ERRORS.INPUT));
  }
  const transport = createConnectTransport({ proxy: { host: '127.0.0.1', port: 80 }, rejectUnauthorized: false });
  return transport.request(null as never).then(
    () => assert.fail('should reject'),
    (err) => assert.equal(errorOf(err).code, API_SKILL_ERRORS.INPUT),
  );
});

test('CONNECT_TRANSPORT tunnels HTTP requests and preserves the policy contract', async () => {
  const target = await httpTarget();
  const proxy = await proxyServer('ok');
  const transport = createConnectTransport({
    proxy: `http://user:pass@127.0.0.1:${proxy.port}`,
    connectTimeoutMs: 2000,
    requestTimeoutMs: 2000,
  });
  try {
    for (const [request, code] of [
      [undefined, null],
      [{ url: '' }, API_SKILL_ERRORS.INPUT],
      [{ url: 'not a url' }, API_SKILL_ERRORS.INPUT],
      [{ url: 'ftp://example.com/x' }, API_SKILL_ERRORS.INPUT],
      [{ url: 'http://u:p@127.0.0.1/x' }, API_SKILL_ERRORS.INPUT],
      [{ url: `http://127.0.0.1:${target.port}/`, method: 'G3T' }, API_SKILL_ERRORS.INPUT],
      [{ url: `http://127.0.0.1:${target.port}/`, method: 5 }, API_SKILL_ERRORS.INPUT],
      [{ url: `http://127.0.0.1:${target.port}/`, headers: 'bad' }, API_SKILL_ERRORS.INPUT],
      [{ url: `http://127.0.0.1:${target.port}/`, headers: { 'bad header': 'x' } }, API_SKILL_ERRORS.INPUT],
      [{ url: `http://127.0.0.1:${target.port}/`, headers: { 'x-a': 'a\r\nb' } }, API_SKILL_ERRORS.INPUT],
      [{ url: `http://127.0.0.1:${target.port}/`, body: 42 }, API_SKILL_ERRORS.INPUT],
      [{ url: `http://127.0.0.1:${target.port}/`, timeoutMs: 0 }, API_SKILL_ERRORS.INPUT],
      [{ url: `http://127.0.0.1:${target.port}/`, maxBytes: 0 }, API_SKILL_ERRORS.INPUT],
    ] as Array<[unknown, string | null]>) {
      await assert.rejects(() => transport.request(request as Parameters<typeof transport.request>[0]), (err) => (code === null
        ? errorOf(err).code === API_SKILL_ERRORS.INPUT : errorOf(err).code === code));
    }
    const echoed = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo?x=1`,
      method: 'post',
      headers: { 'X-Test': 'yes' },
      body: { item: 'widget' },
    }));
    assert.equal(echoed.status, 200);
    assert.equal(echoed.body.method, 'POST');
    assert.equal(echoed.body.url, '/echo?x=1');
    assert.equal(echoed.body.headers['x-test'], 'yes');
    assert.equal(echoed.body.headers['content-type'], 'application/json');
    assert.equal(echoed.body.headers['content-length'], String(Buffer.byteLength('{"item":"widget"}')));
    assert.equal(echoed.body.body, '{"item":"widget"}');
    assert.equal(echoed.truncated, false);
    assert.equal(echoed.bytes > 0, true);
    assert.equal(proxy.connects[0], `127.0.0.1:${target.port}`);
    assert.equal(proxy.proxyAuth[0], `Basic ${Buffer.from('user:pass').toString('base64')}`);
    assert.equal(Object.isFrozen(echoed), true);

    const get = asJsonResponse(await transport.request({ url: `http://127.0.0.1:${target.port}/get` }));
    assert.equal(get.body.method, 'GET');
    const stringBody = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`, method: 'PUT', body: 'raw-body',
    }));
    assert.equal(stringBody.body.method, 'PUT');
    assert.equal(stringBody.body.body, 'raw-body');
    assert.equal(stringBody.body.headers['content-length'], '8');
    assert.equal(stringBody.body.headers['content-type'], undefined);
    const bufferBody = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`, method: 'PATCH', body: Buffer.from('buf'),
    }));
    assert.equal(bufferBody.body.body, 'buf');

    const chunked = await transport.request({ url: `http://127.0.0.1:${target.port}/chunked` });
    assert.deepEqual(chunked.body, { a: 1 });
    const text = await transport.request({ url: `http://127.0.0.1:${target.port}/text` });
    assert.equal(text.body, 'plain text');
    const badJson = await transport.request({ url: `http://127.0.0.1:${target.port}/bad-json` });
    assert.equal(badJson.body, 'not json');
    const emptyJson = await transport.request({ url: `http://127.0.0.1:${target.port}/empty-json` });
    assert.equal(emptyJson.body, null);
    const noType = await transport.request({ url: `http://127.0.0.1:${target.port}/no-type` });
    assert.equal(noType.body, '{}');
    const hostOverride = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`, headers: { Host: 'override.example' },
    }));
    assert.equal(hostOverride.body.headers.host, 'override.example');
    const hostLower = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`, headers: { host: 'lower.example' },
    }));
    assert.equal(hostLower.body.headers.host, 'lower.example');
    const truncated = await transport.request({
      url: `http://127.0.0.1:${target.port}/truncated`, maxBytes: 5,
    });
    assert.equal(truncated.truncated, true);
    assert.equal(Buffer.byteLength(truncated.body as string, 'utf8'), 5);
    assert.equal(truncated.bytes > 5, true);
    const exact = await transport.request({
      url: `http://127.0.0.1:${target.port}/truncated`, maxBytes: 10,
    });
    assert.equal(exact.truncated, true);
    assert.equal(Buffer.byteLength(exact.body as string, 'utf8'), 10);

    // The staff proxy gates the call before this transport ever dials the proxy.
    const allowPolicy = {
      authorize: () => ({ allowed: true, via: 'whitelist', host: '127.0.0.1', port: target.port, method: 'POST' }),
    };
    const denyPolicy = { authorize: () => ({ allowed: false }) };
    const credentials = { alice: fingerprintCredential('alice', 'good') };
    const before = proxy.connects.length;
    const deniedProxy = createStaffProxy({ policy: denyPolicy, transport, credentials, now: () => 1000 });
    deniedProxy.open({ sessionId: 's1', principal: 'alice', token: 'good' });
    await assert.rejects(() => deniedProxy.call({
      sessionId: 's1', method: 'POST', url: `http://127.0.0.1:${target.port}/denied`,
    }), isCode(API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED));
    assert.equal(proxy.connects.length, before);

    const allowedProxy = createStaffProxy({ policy: allowPolicy, transport, credentials, now: () => 1000 });
    allowedProxy.open({ sessionId: 's2', principal: 'alice', token: 'good' });
    const through = await allowedProxy.call({
      sessionId: 's2', method: 'POST', url: `http://127.0.0.1:${target.port}/through`, body: { a: 1 },
    }) as { via?: string; body: EchoBody };
    assert.equal(through.via, 'staff-proxy');
    assert.equal(through.body.method, 'POST');
    assert.equal(through.body.body, '{"a":1}');
    assert.equal(proxy.connects.length, before + 1);
    assert.equal(JSON.stringify(allowedProxy.audit()).includes('pass'), false);

    // A proxy URL with a username but no password sends an empty password.
    const userOnly = createConnectTransport({
      proxy: `http://user@127.0.0.1:${proxy.port}`, connectTimeoutMs: 2000, requestTimeoutMs: 2000,
    });
    const viaUserOnly = asJsonResponse(await userOnly.request({ url: `http://127.0.0.1:${target.port}/echo` }));
    assert.equal(viaUserOnly.body.method, 'GET');
    assert.equal(proxy.proxyAuth.at(-1), `Basic ${Buffer.from('user:').toString('base64')}`);

    // Request timeout: the target accepts the tunnel and stalls the response.
    const slow = createConnectTransport({
      proxy: { host: '127.0.0.1', port: proxy.port }, requestTimeoutMs: 2000,
    });
    await assert.rejects(() => slow.request({
      url: `http://127.0.0.1:${target.port}/slow`, timeoutMs: 30,
    }), (err) => errorOf(err).code === 'ETIMEDOUT');
    await assert.rejects(() => slow.request({
      url: `http://127.0.0.1:${target.port}/partial`, timeoutMs: 2000,
    }), (err) => [API_SKILL_ERRORS.PROXY_CONNECT, API_SKILL_ERRORS.PROXY_RESPONSE, 'ETIMEDOUT'].includes(errorOf(err).code as string));
  } finally {
    await proxy.close();
    await closeServer(target.server);
  }
});

test('CONNECT_TRANSPORT wraps https targets in TLS and fails closed on bad certificates', async () => {
  const target = await httpsTarget();
  const proxy = await proxyServer('ok');
  try {
    const tlsTransport = createConnectTransport({
      proxy: { host: '127.0.0.1', port: proxy.port }, ca: CERT, connectTimeoutMs: 2000, requestTimeoutMs: 2000,
    });
    const secure = asJsonResponse(await tlsTransport.request({ url: `https://localhost:${target.port}/secure` }));
    assert.equal(secure.status, 200);
    assert.equal(secure.body.secure, true);
    assert.equal(secure.body.host, `localhost:${target.port}`);
    const ip = asJsonResponse(await tlsTransport.request({ url: `https://127.0.0.1:${target.port}/ip` }));
    assert.equal(ip.body.secure, true);

    const untrusted = createConnectTransport({
      proxy: { host: '127.0.0.1', port: proxy.port }, connectTimeoutMs: 2000, requestTimeoutMs: 2000,
    });
    await assert.rejects(() => untrusted.request({ url: `https://localhost:${target.port}/secure` }),
      isCode(API_SKILL_ERRORS.PROXY_CONNECT));
    const insecure = createConnectTransport({
      proxy: { host: '127.0.0.1', port: proxy.port }, rejectUnauthorized: false,
      connectTimeoutMs: 2000, requestTimeoutMs: 2000,
    });
    const accepted = asJsonResponse(await insecure.request({ url: `https://localhost:${target.port}/insecure` }));
    assert.equal(accepted.body.secure, true);

    // A target that accepts TCP but never answers the TLS handshake times out.
    const stalledSockets = new Set<Socket>();
    const stalled = net.createServer((socket) => {
      stalledSockets.add(socket);
      socket.on('close', () => stalledSockets.delete(socket));
    });
    await listen(stalled);
    const stalledProxy = await proxyServer('ok');
    try {
      const stalledTransport = createConnectTransport({
        proxy: { host: '127.0.0.1', port: stalledProxy.port },
        ca: CERT, connectTimeoutMs: 30, requestTimeoutMs: 2000,
      });
      await assert.rejects(() => stalledTransport.request({
        url: `https://localhost:${(stalled.address() as AddressInfo).port}/x`,
      }), isCode(API_SKILL_ERRORS.PROXY_CONNECT));
    } finally {
      await stalledProxy.close();
      for (const socket of stalledSockets) socket.destroy();
      await closeServer(stalled);
    }
  } finally {
    await proxy.close();
    await closeServer(target.server);
  }
});

test('CONNECT_TRANSPORT maps proxy refusals, malformed answers and timeouts', async () => {
  const target = await httpTarget();
  try {
    const expectProxy = async (
      mode: string,
      options: Record<string, unknown>,
      code: string,
      overrides: Record<string, unknown> = {},
    ) => {
      const proxy = await proxyServer(mode);
      try {
        const transport = createConnectTransport({
          proxy: { host: '127.0.0.1', port: proxy.port },
          connectTimeoutMs: 200, requestTimeoutMs: 2000, ...options, ...overrides,
        });
        await assert.rejects(() => transport.request({
          url: `http://127.0.0.1:${target.port}/x`,
        }), isCode(code));
      } finally {
        await proxy.close();
      }
    };
    await expectProxy('407', {}, API_SKILL_ERRORS.PROXY_AUTH);
    await expectProxy('403', {}, API_SKILL_ERRORS.PROXY_CONNECT);
    await expectProxy('garbage', {}, API_SKILL_ERRORS.PROXY_RESPONSE);
    await expectProxy('extra', {}, API_SKILL_ERRORS.PROXY_RESPONSE);
    await expectProxy('close', {}, API_SKILL_ERRORS.PROXY_CONNECT);
    await expectProxy('no-headers', {}, API_SKILL_ERRORS.PROXY_CONNECT);
    await expectProxy('huge-header', { maxHeaderBytes: 32 }, API_SKILL_ERRORS.PROXY_RESPONSE);
    await expectProxy('silent', { connectTimeoutMs: 30 }, API_SKILL_ERRORS.PROXY_CONNECT);

    // Default ports and IPv6 authorities are formatted before the proxy dials.
    const portProxy = await proxyServer('403');
    try {
      const defaultsTransport = createConnectTransport({
        proxy: { host: '127.0.0.1', port: portProxy.port }, connectTimeoutMs: 200, requestTimeoutMs: 2000,
      });
      await assert.rejects(() => defaultsTransport.request({ url: 'http://127.0.0.1/x' }),
        isCode(API_SKILL_ERRORS.PROXY_CONNECT));
      assert.equal(portProxy.connects[0], '127.0.0.1:80');
      await assert.rejects(() => defaultsTransport.request({ url: 'https://localhost/x' }),
        isCode(API_SKILL_ERRORS.PROXY_CONNECT));
      assert.equal(portProxy.connects[1], 'localhost:443');
      await assert.rejects(() => defaultsTransport.request({ url: 'http://[::1]:8080/x' }),
        isCode(API_SKILL_ERRORS.PROXY_CONNECT));
      assert.equal(portProxy.connects[2], '[::1]:8080');
      await assert.rejects(() => defaultsTransport.request({
        url: 'http://127.0.0.1/x', headers: { Host: 'override.example' },
      }), isCode(API_SKILL_ERRORS.PROXY_CONNECT));
      assert.equal(portProxy.connects[3], '127.0.0.1:80');
    } finally {
      await portProxy.close();
    }

    // A closed proxy port refuses the connection.
    const temp = createHttpServer();
    await listen(temp);
    const deadPort = (temp.address() as AddressInfo).port;
    await closeServer(temp);
    const refused = createConnectTransport({
      proxy: { host: '127.0.0.1', port: deadPort }, connectTimeoutMs: 200,
    });
    await assert.rejects(() => refused.request({ url: `http://127.0.0.1:${target.port}/x` }),
      isCode(API_SKILL_ERRORS.PROXY_CONNECT));
  } finally {
    await closeServer(target.server);
  }
});


test('CONNECT_TRANSPORT HA proxy endpoints validate configuration and expose frozen metrics', async () => {
  assert.equal(CONNECT_TRANSPORT_DEFAULTS.maxProxies, 8);
  assert.equal(CONNECT_TRANSPORT_METRICS_SCHEMA, 'operon.apiskill.connect-transport.metrics/v1');
  for (const options of [undefined, {}, { proxy: undefined }, { proxies: undefined },
    { proxy: { host: '127.0.0.1', port: 80 }, proxies: [{ host: '127.0.0.1', port: 80 }] },
    { proxies: null }, { proxies: 'http://127.0.0.1:80' }, { proxies: [] },
    { proxies: Array.from({ length: 9 }, (_, i) => ({ host: '127.0.0.1', port: 8080 + i })) },
    { proxies: [{ host: '127.0.0.1', port: 80 }, null] },
    { proxies: [{ host: '127.0.0.1' }] }]) {
    assert.throws(() => createConnectTransport(options), isCode(API_SKILL_ERRORS.INPUT));
  }
  const target = await httpTarget();
  const proxy = await proxyServer('ok');
  try {
    const transport = createConnectTransport({
      proxies: [{ host: '127.0.0.1', port: proxy.port }],
      connectTimeoutMs: 200, requestTimeoutMs: 2000,
    });
    assert.equal(Object.isFrozen(transport), true);
    const before = transport.metrics();
    assert.deepEqual(before, {
      schema: CONNECT_TRANSPORT_METRICS_SCHEMA,
      calls: 0, attempts: 0, tunnelFailures: 0, failovers: 0, upstreamFailures: 0, byEndpoint: [0],
    });
    assert.equal(Object.isFrozen(before), true);
    assert.equal(Object.isFrozen(before.byEndpoint), true);
    const echoed = await transport.request({ url: `http://127.0.0.1:${target.port}/echo` });
    assert.equal(echoed.status, 200);
    const after = transport.metrics();
    assert.notEqual(after, before);
    assert.deepEqual(after, {
      schema: CONNECT_TRANSPORT_METRICS_SCHEMA,
      calls: 1, attempts: 1, tunnelFailures: 0, failovers: 0, upstreamFailures: 0, byEndpoint: [1],
    });
    assert.throws(() => { after.byEndpoint.push(1); }, TypeError);
  } finally {
    await proxy.close();
    await closeServer(target.server);
  }
});

test('CONNECT_TRANSPORT HA proxies fail over only before request bytes leave the client', async () => {
  const target = await httpTarget();
  const p1 = await proxyServer('403');
  const p2 = await proxyServer('407');
  const p3 = await proxyServer('ok');
  const silent = await proxyServer('silent');
  const reject = await proxyServer('407');
  const slowA = await proxyServer('ok');
  const slowB = await proxyServer('ok');
  try {
    const transport = createConnectTransport({
      proxies: [
        { host: '127.0.0.1', port: p1.port },
        `http://u:p@127.0.0.1:${p2.port}`,
        { host: '127.0.0.1', port: p3.port },
      ],
      connectTimeoutMs: 200, requestTimeoutMs: 2000,
    });
    const posted = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`, method: 'POST', body: { item: 'widget' },
    }));
    assert.equal(posted.status, 200);
    assert.equal(posted.body.method, 'POST');
    assert.equal(posted.body.body, '{"item":"widget"}');
    assert.equal(p1.connects.length, 1);
    assert.equal(p2.connects.length, 1);
    assert.equal(p3.connects.length, 1);
    assert.equal(p2.proxyAuth[0], `Basic ${Buffer.from('u:p').toString('base64')}`);
    assert.deepEqual(transport.metrics(), {
      schema: CONNECT_TRANSPORT_METRICS_SCHEMA,
      calls: 1, attempts: 3, tunnelFailures: 2, failovers: 2, upstreamFailures: 0, byEndpoint: [1, 1, 1],
    });

    // Every endpoint fails: the last tunnel error is surfaced after bounded attempts.
    const failing = createConnectTransport({
      proxies: [
        { host: '127.0.0.1', port: silent.port },
        { host: '127.0.0.1', port: reject.port },
      ],
      connectTimeoutMs: 30, requestTimeoutMs: 2000,
    });
    await assert.rejects(() => failing.request({ url: `http://127.0.0.1:${target.port}/x` }),
      isCode(API_SKILL_ERRORS.PROXY_AUTH));
    assert.deepEqual(failing.metrics(), {
      schema: CONNECT_TRANSPORT_METRICS_SCHEMA,
      calls: 1, attempts: 2, tunnelFailures: 2, failovers: 1, upstreamFailures: 0, byEndpoint: [1, 1],
    });

    // Once the tunnel is established, a write timeout is never replayed through another proxy.
    const writes = createConnectTransport({
      proxies: [
        { host: '127.0.0.1', port: slowA.port },
        { host: '127.0.0.1', port: slowB.port },
      ],
      connectTimeoutMs: 200, requestTimeoutMs: 30,
    });
    await assert.rejects(() => writes.request({
      url: `http://127.0.0.1:${target.port}/slow`, method: 'POST', body: { order: 1 },
    }), (err) => errorOf(err).code === 'ETIMEDOUT');
    assert.equal(slowA.connects.length, 1);
    assert.equal(slowB.connects.length, 0);
    assert.deepEqual(writes.metrics(), {
      schema: CONNECT_TRANSPORT_METRICS_SCHEMA,
      calls: 1, attempts: 1, tunnelFailures: 0, failovers: 0, upstreamFailures: 1, byEndpoint: [1, 0],
    });

    // The same EgressPolicy decision governs the HA transport: a denial dials zero proxies,
    // and an allow reaches the upstream through the first healthy endpoint with one audit line.
    const policyProxyA = await proxyServer('403');
    const policyProxyB = await proxyServer('ok');
    try {
      const ha = createConnectTransport({
        proxies: [
          { host: '127.0.0.1', port: policyProxyA.port },
          { host: '127.0.0.1', port: policyProxyB.port },
        ],
        connectTimeoutMs: 200, requestTimeoutMs: 2000,
      });
      const credentials = { alice: fingerprintCredential('alice', 'good') };
      const denied = createStaffProxy({
        policy: { authorize: () => ({ allowed: false }) },
        transport: ha, credentials, now: () => 1000,
      });
      denied.open({ sessionId: 's1', principal: 'alice', token: 'good' });
      await assert.rejects(() => denied.call({
        sessionId: 's1', method: 'GET', url: `http://127.0.0.1:${target.port}/denied`,
      }), isCode(API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED));
      assert.equal(policyProxyA.connects.length, 0);
      assert.equal(policyProxyB.connects.length, 0);
      assert.equal(ha.metrics().calls, 0);
      assert.equal(denied.audit().length, 1);
      assert.equal(denied.audit()[0]!.decision, 'deny');

      const allowed = createStaffProxy({
        policy: { authorize: () => ({ allowed: true }) },
        transport: ha, credentials, now: () => 1000,
      });
      allowed.open({ sessionId: 's2', principal: 'alice', token: 'good' });
      const through = await allowed.call({
        sessionId: 's2', method: 'POST', url: `http://127.0.0.1:${target.port}/through`, body: { a: 1 },
      });
      assert.equal(through.status, 200);
      assert.equal(through.via, 'staff-proxy');
      assert.equal(through.attempts, 1);
      assert.equal(through.retries, 0);
      assert.equal(policyProxyA.connects.length, 1);
      assert.equal(policyProxyB.connects.length, 1);
      assert.equal(allowed.audit().length, 1);
      assert.equal(allowed.audit()[0]!.decision, 'allow');
      assert.equal(JSON.stringify(allowed.audit()).includes('good'), false);
      assert.deepEqual(ha.metrics(), {
        schema: CONNECT_TRANSPORT_METRICS_SCHEMA,
        calls: 1, attempts: 2, tunnelFailures: 1, failovers: 1, upstreamFailures: 0, byEndpoint: [1, 1],
      });
    } finally {
      await policyProxyA.close();
      await policyProxyB.close();
    }
  } finally {
    await p1.close();
    await p2.close();
    await p3.close();
    await silent.close();
    await reject.close();
    await slowA.close();
    await slowB.close();
    await closeServer(target.server);
  }
});

test('CONNECT_TRANSPORT keeps reserved header names as own data in both directions', async () => {
  const target = await httpTarget();
  const proxy = await proxyServer('ok');
  const transport = createConnectTransport({
    proxy: `http://127.0.0.1:${proxy.port}`,
    connectTimeoutMs: 2000,
    requestTimeoutMs: 2000,
  });
  try {
    const sent = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`,
      headers: JSON.parse('{"__proto__":"kept","x-test":"yes"}'),
    }));
    assert.ok(sent.body.rawHeaders.includes('__proto__'));
    assert.ok(sent.body.rawHeaders.includes('kept'));
    const received = await transport.request({ url: `http://127.0.0.1:${target.port}/reserved-response` });
    assert.equal(Object.hasOwn(received.headers, '__proto__'), true);
    assert.equal(received.headers['__proto__'], 'kept');
    assert.equal(Object.getPrototypeOf(received.headers), Object.prototype);
    assert.deepEqual(received.body, {});
  } finally {
    await proxy.close();
    await closeServer(target.server);
  }
});
