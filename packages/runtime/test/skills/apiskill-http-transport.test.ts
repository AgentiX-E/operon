import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, HTTP_TRANSPORT_DEFAULTS, HTTP_TRANSPORT_METRICS_SCHEMA, createHttpTransport,
} from '../../dist/skills/index.js';
import type { HttpTransportResponse } from '../../dist/skills/index.js';

type ErrorShape = { code?: string; message: string };
const errorOf = (err: unknown): ErrorShape => err as ErrorShape;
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
const asJsonResponse = (response: HttpTransportResponse): HttpTransportResponse & { body: EchoBody } =>
  response as HttpTransportResponse & { body: EchoBody };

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
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"slow":true}');
        }
      }, 120).unref();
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
      setTimeout(() => res.end('1}'), 10).unref();
      return;
    }
    if (req.url === '/partial') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"partial":');
      setTimeout(() => res.destroy(), 10).unref();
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
    if (req.url === '/reset') {
      req.socket.destroy();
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

test('HTTP_TRANSPORT defaults and configuration validation are explicit', async () => {
  assert.equal(HTTP_TRANSPORT_METRICS_SCHEMA, 'operon.apiskill.http-transport.metrics/v1');
  assert.deepEqual({ ...HTTP_TRANSPORT_DEFAULTS }, {
    timeoutMs: 15000, maxResponseBytes: 65536, rejectUnauthorized: true,
  });
  assert.equal(Object.isFrozen(HTTP_TRANSPORT_DEFAULTS), true);
  for (const value of [null, [], 'x']) {
    assert.throws(() => createHttpTransport(value), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const [key, value] of [
    ['timeoutMs', 0], ['timeoutMs', 1.5], ['maxResponseBytes', 0], ['maxResponseBytes', -1],
    ['rejectUnauthorized', 'true'],
  ] as Array<[string, unknown]>) {
    assert.throws(() => createHttpTransport({ [key]: value }), isCode(API_SKILL_ERRORS.INPUT));
  }
  const plain = createHttpTransport({ timeoutMs: 50, maxResponseBytes: 100, rejectUnauthorized: false });
  assert.equal(plain.request instanceof Function, true);
  assert.equal(plain.metrics().calls, 0);
  for (const request of [
    null,
    undefined,
    {},
    { url: '' },
    { url: 'not a url' },
    { url: 'ftp://example.com/x' },
    { url: 'http://u:p@127.0.0.1/x' },
    { url: 'http://u@127.0.0.1/x' },
    { url: 'http://:p@127.0.0.1/x' },
    { url: 'http://127.0.0.1:1/x', method: 'G3T' },
    { url: 'http://127.0.0.1:1/x', method: 5 },
    { url: 'http://127.0.0.1:1/x', headers: 'bad' },
    { url: 'http://127.0.0.1:1/x', headers: { 'bad header': 'x' } },
    { url: 'http://127.0.0.1:1/x', headers: { 'x-a': 'a\r\nb' } },
    { url: 'http://127.0.0.1:1/x', headers: { 'x-a': 5 } },
    { url: 'http://127.0.0.1:1/x', body: 42 },
    { url: 'http://127.0.0.1:1/x', timeoutMs: 0 },
    { url: 'http://127.0.0.1:1/x', maxBytes: 0 },
  ]) {
    await assert.rejects(() => plain.request(request as unknown as Parameters<typeof plain.request>[0]), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.equal(plain.metrics().calls, 0);
});

test('HTTP_TRANSPORT sends real requests, parses bodies and bounds responses', async () => {
  const target = await httpTarget();
  const transport = createHttpTransport({ timeoutMs: 2000, maxResponseBytes: 4096 });
  try {
    const get = asJsonResponse(await transport.request({ url: `http://127.0.0.1:${target.port}/get?x=1` }));
    assert.equal(get.status, 200);
    assert.equal(get.body.method, 'GET');
    assert.equal(get.body.url, '/get?x=1');
    assert.equal(get.body.headers.host, `127.0.0.1:${target.port}`);
    assert.equal(get.truncated, false);
    assert.equal(get.bytes > 0, true);
    assert.equal(get.headers['content-type'], 'application/json');
    assert.equal(Object.isFrozen(get), true);

    const customType = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`,
      method: 'post',
      headers: { 'content-type': 'application/vnd+json', 'X-Test': 'yes' },
      body: { item: 'widget' },
    }));
    assert.equal(customType.body.method, 'POST');
    assert.equal(customType.body.headers['content-type'], 'application/vnd+json');
    assert.equal(customType.body.headers['x-test'], 'yes');
    assert.equal(customType.body.headers['content-length'], String(Buffer.byteLength('{"item":"widget"}')));
    assert.equal(customType.body.body, '{"item":"widget"}');

    const upperType = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`,
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain' },
      body: [1, 2],
    }));
    assert.equal(upperType.body.headers['content-type'], 'text/plain');
    assert.equal(upperType.body.body, '[1,2]');

    const stringBody = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`, method: 'PUT', body: 'raw-body',
    }));
    assert.equal(stringBody.body.body, 'raw-body');
    assert.equal(stringBody.body.headers['content-type'], undefined);
    assert.equal(stringBody.body.headers['content-length'], '8');

    const bufferBody = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`, method: 'PATCH', body: Buffer.from('buf'),
    }));
    assert.equal(bufferBody.body.body, 'buf');

    const jsonDefault = asJsonResponse(await transport.request({
      url: `http://127.0.0.1:${target.port}/echo`, method: 'POST', body: { a: 1 },
    }));
    assert.equal(jsonDefault.body.headers['content-type'], 'application/json');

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

    const truncated = await transport.request({
      url: `http://127.0.0.1:${target.port}/truncated`, maxBytes: 5,
    });
    assert.equal(truncated.truncated, true);
    assert.equal(Buffer.byteLength(truncated.body as string, 'utf8'), 5);
    assert.equal(truncated.bytes > 5, true);

    const small = createHttpTransport({ maxResponseBytes: 10 });
    const bounded = await small.request({ url: `http://127.0.0.1:${target.port}/truncated` });
    assert.equal(bounded.truncated, true);
    assert.equal(Buffer.byteLength(bounded.body as string, 'utf8'), 10);

    const metrics = transport.metrics();
    assert.equal(metrics.schema, HTTP_TRANSPORT_METRICS_SCHEMA);
    assert.equal(metrics.calls, 12);
    assert.equal(metrics.attempts, 12);
    assert.equal(metrics.responses, 12);
    assert.equal(metrics.timeouts, 0);
    assert.equal(metrics.transportErrors, 0);
    assert.equal(metrics.bytesRead > 0, true);
    assert.equal(metrics.truncated, 1);
    assert.equal(Object.isFrozen(metrics), true);
    assert.equal(small.metrics().truncated, 1);
  } finally {
    await closeServer(target.server);
  }
});

test('HTTP_TRANSPORT maps timeouts and failures and honours TLS options', async () => {
  const target = await httpTarget();
  const secure = await httpsTarget();
  try {
    const transport = createHttpTransport({ timeoutMs: 2000, maxResponseBytes: 4096 });
    await assert.rejects(() => transport.request({
      url: `http://127.0.0.1:${target.port}/slow`, timeoutMs: 20,
    }), (err) => errorOf(err).code === 'ETIMEDOUT');
    assert.equal(transport.metrics().timeouts, 1);

    await assert.rejects(() => transport.request({
      url: `http://127.0.0.1:${target.port}/reset`,
    }), (err) => errorOf(err).code === undefined && errorOf(err).message === 'http transport request failed');
    await assert.rejects(() => transport.request({
      url: `http://127.0.0.1:${target.port}/partial`,
    }), (err) => errorOf(err).message === 'http transport request failed');
    assert.equal(transport.metrics().transportErrors, 2);
    assert.equal(transport.metrics().responses, 0);

    const insecure = createHttpTransport({ timeoutMs: 2000, rejectUnauthorized: false });
    const plain = asJsonResponse(await insecure.request({ url: `https://127.0.0.1:${secure.port}/secure` }));
    assert.equal(plain.body.secure, true);
    assert.equal(plain.body.host, `127.0.0.1:${secure.port}`);

    await assert.rejects(() => transport.request({
      url: `https://127.0.0.1:${secure.port}/secure`,
    }), (err) => errorOf(err).message === 'http transport request failed');
    assert.equal(transport.metrics().transportErrors, 3);

    const verified = createHttpTransport({
      timeoutMs: 2000, ca: CERT, cert: CERT, key: KEY,
    });
    const tls = asJsonResponse(await verified.request({ url: `https://127.0.0.1:${secure.port}/secure` }));
    assert.equal(tls.body.secure, true);
    const vm = verified.metrics();
    assert.equal(vm.schema, HTTP_TRANSPORT_METRICS_SCHEMA);
    assert.equal(vm.calls, 1);
    assert.equal(vm.attempts, 1);
    assert.equal(vm.responses, 1);
    assert.equal(vm.timeouts, 0);
    assert.equal(vm.transportErrors, 0);
    assert.equal(vm.bytesRead > 0, true);
    assert.equal(vm.truncated, 0);
    assert.throws(() => { vm.calls = 9; }, TypeError);
  } finally {
    await closeServer(target.server);
    await closeServer(secure.server);
  }
});

test('HTTP_TRANSPORT keeps reserved header names as own data in both directions', async () => {
  const target = await httpTarget();
  const transport = createHttpTransport({ timeoutMs: 2000 });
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
    await closeServer(target.server);
  }
});
