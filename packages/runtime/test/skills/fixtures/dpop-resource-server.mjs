// Independent-process DPoP token endpoint + DPoP-protected resource server.
//
// Prints one JSON line `{"ready":true,"port":N}` when listening. The token
// endpoint issues opaque DPoP-bound access tokens after validating the token
// request proof (RFC 9449 section 5); the resource server validates every
// request against section 4.3 and section 7.1: single DPoP header, proof
// signature, typ/alg/jwk, htm/htu, iat freshness, ath hash of the access
// token, key thumbprint binding to the token, single-use jti and a rotating
// server nonce handed out through 401 `use_dpop_nonce` challenges.

import { createHash, createPublicKey, randomBytes, verify as verifySignature } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? '0');
const PROOF_TYP = 'dpop+jwt';
const PROOF_ALGS = new Set(['EdDSA', 'ES256']);
const NONCE = /^[A-Za-z0-9._~-]{16,128}$/;
const TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;
const MAX_PROOF_AGE_MS = 300_000;

const stats = {
  tokenRequests: 0,
  tokenGrants: 0,
  resourceRequests: 0,
  challenges: 0,
  allowed: 0,
  rejected: {},
};

function rejectReason(reason) {
  stats.rejected[reason] = (stats.rejected[reason] ?? 0) + 1;
}

function thumbprintOfJwk(jwk) {
  const canonical = jwk.kty === 'OKP'
    ? JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: jwk.x })
    : JSON.stringify({ crv: 'P-256', kty: 'EC', x: jwk.x, y: jwk.y });
  return createHash('sha256').update(canonical).digest('base64url');
}

function parseJwk(alg, record) {
  const keys = Object.keys(record).sort().join(',');
  if (alg === 'EdDSA') {
    if (keys !== 'crv,kty,x' || record.kty !== 'OKP' || record.crv !== 'Ed25519'
      || typeof record.x !== 'string') return null;
    return { kty: 'OKP', crv: 'Ed25519', x: record.x };
  }
  if (keys !== 'crv,kty,x,y' || record.kty !== 'EC' || record.crv !== 'P-256'
    || typeof record.x !== 'string' || typeof record.y !== 'string') return null;
  return { kty: 'EC', crv: 'P-256', x: record.x, y: record.y };
}

// Returns { ok: true, proof } or { ok: false, reason }.
function verifyProof(raw, demand, seen) {
  if (typeof raw !== 'string' || raw === '') return { ok: false, reason: 'proof-missing' };
  const segments = raw.split('.');
  if (segments.length !== 3 || segments.some((part) => part === '')) {
    return { ok: false, reason: 'proof-malformed' };
  }
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(segments[0], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'proof-malformed' };
  }
  try {
    payload = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'proof-malformed' };
  }
  if (header === null || typeof header !== 'object' || payload === null || typeof payload !== 'object') {
    return { ok: false, reason: 'proof-malformed' };
  }
  if (Object.keys(header).sort().join(',') !== 'alg,jwk,typ' || header.typ !== PROOF_TYP
    || !PROOF_ALGS.has(header.alg)) {
    return { ok: false, reason: 'proof-header' };
  }
  const jwk = header.jwk === null || typeof header.jwk !== 'object' ? null : parseJwk(header.alg, header.jwk);
  if (jwk === null) return { ok: false, reason: 'proof-header' };
  for (const name of Object.keys(payload)) {
    if (!['ath', 'htm', 'htu', 'iat', 'jti', 'nonce'].includes(name)) {
      return { ok: false, reason: 'proof-claims' };
    }
  }
  if (payload.htm !== demand.method) return { ok: false, reason: 'proof-binding' };
  if (payload.htu !== demand.url) return { ok: false, reason: 'proof-binding' };
  if (typeof payload.jti !== 'string' || payload.jti === '') return { ok: false, reason: 'proof-claims' };
  if (typeof payload.iat !== 'number' || !Number.isInteger(payload.iat)) {
    return { ok: false, reason: 'proof-claims' };
  }
  if (demand.accessToken !== undefined) {
    const expected = createHash('sha256').update(demand.accessToken).digest('base64url');
    if (payload.ath !== expected) return { ok: false, reason: 'ath' };
  } else if (payload.ath !== undefined) {
    return { ok: false, reason: 'ath' };
  }
  let key;
  try {
    key = createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    return { ok: false, reason: 'proof-header' };
  }
  const data = Buffer.from(`${segments[0]}.${segments[1]}`);
  const signature = Buffer.from(segments[2], 'base64url');
  const valid = header.alg === 'ES256'
    ? verifySignature('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature)
    : verifySignature(null, data, key, signature);
  if (!valid) return { ok: false, reason: 'signature' };
  const nowMs = Date.now();
  if (Math.abs(nowMs - payload.iat * 1000) > MAX_PROOF_AGE_MS) {
    return { ok: false, reason: 'proof-stale' };
  }
  const jkt = thumbprintOfJwk(jwk);
  const replayKey = `${jkt}:${payload.jti}`;
  if (seen.has(replayKey)) return { ok: false, reason: 'replay' };
  seen.set(replayKey, payload.iat * 1000 + MAX_PROOF_AGE_MS);
  return {
    ok: true,
    proof: { jkt, jti: payload.jti, nonce: payload.nonce },
  };
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

const tokens = new Map();
const seenJti = new Map();
const seenTokenJti = new Map();
let issued = 0;
let nonce = randomBytes(24).toString('base64url');

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://placeholder');
  if (req.method === 'GET' && url.pathname === '/__stats') {
    sendJson(res, 200, stats);
    return;
  }
  const host = typeof req.headers.host === 'string' ? req.headers.host : `127.0.0.1:${PORT}`;
  const origin = `http://${host}`;
  if (req.method === 'POST' && url.pathname === '/oauth/token') {
    stats.tokenRequests += 1;
    readBody(req).then((text) => {
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      if (body === null || typeof body !== 'object') {
        rejectReason('token-body');
        sendJson(res, 400, { error: 'invalid_request' });
        return;
      }
      const verified = verifyProof(req.headers.dpop, {
        method: 'POST', url: `${origin}/oauth/token`,
      }, seenTokenJti);
      if (!verified.ok) {
        rejectReason(`token-${verified.reason}`);
        sendJson(res, 400, { error: 'invalid_dpop_proof' });
        return;
      }
      issued += 1;
      const accessToken = `at-${issued}-${randomBytes(12).toString('base64url')}`;
      tokens.set(accessToken, { jkt: verified.proof.jkt, expiresAt: Date.now() + 3_600_000 });
      stats.tokenGrants += 1;
      sendJson(res, 200, {
        access_token: accessToken,
        token_type: 'DPoP',
        expires_in: 3600,
      });
    }).catch(() => { sendJson(res, 400, { error: 'invalid_request' }); });
    return;
  }
  if (url.pathname.startsWith('/v1/resource')) {
    stats.resourceRequests += 1;
    const rejected = (status, error, reason) => {
      rejectReason(reason);
      sendJson(res, status, { error }, {
        'www-authenticate': `DPoP error="${error}"`,
      });
    };
    const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const match = /^DPoP ([^\s]+)$/.exec(authorization);
    if (match === null) {
      rejected(401, 'invalid_token', authorization.startsWith('Bearer ') ? 'downgrade' : 'scheme');
      return;
    }
    const accessToken = match[1];
    if (!TOKEN.test(accessToken)) {
      rejected(401, 'invalid_token', 'token-format');
      return;
    }
    const record = tokens.get(accessToken);
    if (record === undefined || record.expiresAt <= Date.now()) {
      rejected(401, 'invalid_token', 'token');
      return;
    }
    const dpopHeaders = req.headers.dpop;
    if (Array.isArray(dpopHeaders)) {
      rejected(401, 'invalid_dpop_proof', 'proof-duplicate');
      return;
    }
    const verified = verifyProof(dpopHeaders, {
      method: req.method, url: `${origin}${url.pathname}`, accessToken,
    }, seenJti);
    if (!verified.ok) {
      rejected(401, 'invalid_dpop_proof', verified.reason);
      return;
    }
    if (verified.proof.jkt !== record.jkt) {
      rejected(401, 'invalid_token', 'binding');
      return;
    }
    if (verified.proof.nonce !== nonce) {
      stats.challenges += 1;
      rejectReason('nonce');
      sendJson(res, 401, { error: 'use_dpop_nonce' }, {
        'www-authenticate': 'DPoP error="use_dpop_nonce", algs="EdDSA ES256"',
        'dpop-nonce': nonce,
      });
      return;
    }
    nonce = randomBytes(24).toString('base64url');
    stats.allowed += 1;
    if (req.method === 'POST' && req.url !== undefined && url.pathname.endsWith('/confirm')) {
      readBody(req).then(() => {
        sendJson(res, 200, { id: 'res-1' }, { 'dpop-nonce': nonce });
      }).catch(() => { sendJson(res, 400, { error: 'invalid_request' }); });
      return;
    }
    sendJson(res, 200, { id: 'res-1' }, { 'dpop-nonce': nonce });
    return;
  }
  sendJson(res, 404, { error: 'not_found' });
});
server.listen(PORT, '127.0.0.1', () => {
  const address = server.address();
  process.stdout.write(`${JSON.stringify({ ready: true, port: address.port })}\n`);
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
});
