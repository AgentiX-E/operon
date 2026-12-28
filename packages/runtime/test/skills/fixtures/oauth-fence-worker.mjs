// One independent OS process that refreshes a shared OAuth2 credential through
// the file-backed compare-and-set vault and a real HTTP rotating token endpoint.
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createFencedOAuth2TokenSource } from '../../../dist/skills/index.js';
import { createFileVault } from './oauth-fence-vault.mjs';

const dir = process.env.OPERON_FENCE_E2E_DIR;
const tokenUrl = process.env.OPERON_FENCE_E2E_TOKEN_URL;
const holder = process.env.OPERON_FENCE_E2E_HOLDER;
const leaseMs = Number(process.env.OPERON_FENCE_E2E_LEASE_MS ?? '2000');

if (!dir || !tokenUrl || !holder) {
  process.stderr.write('missing fence worker environment\n');
  process.exit(2);
}

function httpFetchToken(request) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      credential_id: request.credentialId,
      now: request.now,
      ...(request.refreshToken === undefined ? {} : { refresh_token: request.refreshToken }),
    });
    const req = httpRequest(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch (error) {
          reject(error);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`token endpoint answered ${res.statusCode} ${parsed.error ?? ''}`.trim()));
          return;
        }
        resolve({
          accessToken: parsed.access_token,
          expiresAt: Date.now() + parsed.expires_in * 1000,
          ...(parsed.refresh_token === undefined ? {} : { refreshToken: parsed.refresh_token }),
        });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function appendMirror(writeback) {
  const fd = openSync(join(dir, 'mirror.log'), 'a');
  try {
    writeSync(fd, `${JSON.stringify(writeback)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const source = createFencedOAuth2TokenSource({
  fetchToken: httpFetchToken,
  vault: createFileVault(dir),
  holder,
  writeRefreshToken: appendMirror,
  leaseMs,
  waitTimeoutMs: 20_000,
  pollIntervalMs: 5,
  refreshSkewMs: 60_000,
  now: () => Date.now(),
});

process.stdout.write(`${JSON.stringify({ ready: true, holder })}\n`);

const lines = createInterface({ input: process.stdin });
lines.on('line', async (line) => {
  if (line.trim() === '') return;
  const command = JSON.parse(line);
  const call = () => {
    if (command.op === 'token') return source.token(command.credentialId);
    if (command.op === 'refresh') return source.refresh(command.credentialId, command.staleToken);
    if (command.op === 'invalidate') {
      source.invalidate(command.credentialId);
      return Promise.resolve(true);
    }
    return Promise.reject(new Error(`unknown op ${command.op}`));
  };
  const count = command.concurrent ?? 1;
  const settled = await Promise.allSettled(Array.from({ length: count }, call));
  const results = settled.map((outcome) => (outcome.status === 'fulfilled'
    ? { token: outcome.value }
    : {
      code: outcome.reason?.code ?? null,
      ref: outcome.reason?.details?.ref ?? null,
    }));
  process.stdout.write(`${JSON.stringify({ id: command.id, results })}\n`);
});
