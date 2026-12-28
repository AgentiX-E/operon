import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  createDpopProver, generateDpopKeyPair,
} from '../../dist/sandbox/index.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/dpop-resource-server.mjs', import.meta.url));

interface HttpResult {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: { ok?: boolean; error?: string | null; principal?: Record<string, unknown> };
}

function httpCall(port: number, path: string, headers: Record<string, string>): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1', port, path, method: 'GET', headers, timeout: 5000,
    }, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const flat: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') flat[name] = value;
        }
        resolve({
          status: res.statusCode ?? 0,
          headers: flat,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as HttpResult['body'],
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end();
  });
}

function startFixture(tokens: readonly [string, { subject: string; jkt: string }][]): Promise<{
  child: ChildProcess; port: number;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FIXTURE], {
      env: { ...process.env, PORT: '0', DPOP_TOKENS: JSON.stringify(tokens) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`fixture start timeout: ${stderr}`));
    }, 8000);
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      clearTimeout(timer);
      try {
        const ready = JSON.parse(buffer.slice(0, newline)) as { port: number };
        resolve({ child, port: ready.port });
      } catch (error) {
        reject(error);
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`fixture exited early with code ${code as number}: ${stderr}`));
    });
  });
}

async function stopFixture(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
  });
}

test('independent-process DPoP resource server interoperates with HTTP clients', async () => {
  const edProver = createDpopProver({ privateKey: generateDpopKeyPair().privateKey });
  const ecProver = createDpopProver({ privateKey: generateDpopKeyPair('ES256').privateKey });
  const otherProver = createDpopProver({ privateKey: generateDpopKeyPair().privateKey });
  const { child, port } = await startFixture([
    ['e2e-ed', { subject: 'e2e-ed', jkt: edProver.jkt }],
    ['e2e-ec', { subject: 'e2e-ec', jkt: ecProver.jkt }],
  ]);
  const url = `http://127.0.0.1:${port}/orders`;
  try {
    const anonymous = await httpCall(port, '/orders?page=1', {});
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers['www-authenticate'], 'DPoP algs="EdDSA ES256"');
    assert.equal(anonymous.body.error, null);

    const challengeEd = await httpCall(port, '/orders?page=1', {
      authorization: 'DPoP e2e-ed',
      dpop: edProver.prove({ method: 'GET', url, accessToken: 'e2e-ed' }),
    });
    assert.equal(challengeEd.status, 401);
    assert.match(challengeEd.headers['www-authenticate'] as string, /error="use_dpop_nonce"/);
    assert.equal(challengeEd.headers['cache-control'], 'no-store');
    const nonceEd = challengeEd.headers['dpop-nonce'] as string;
    assert.match(nonceEd, /^[A-Za-z0-9._~-]{16,128}$/);

    const acceptedEd = await httpCall(port, '/orders?page=1', {
      authorization: 'DPoP e2e-ed',
      dpop: edProver.prove({ method: 'GET', url, accessToken: 'e2e-ed', nonce: nonceEd, jti: 'ed-1' }),
    });
    assert.equal(acceptedEd.status, 200);
    assert.equal(acceptedEd.body.ok, true);
    assert.equal((acceptedEd.body.principal as Record<string, unknown>).subject, 'e2e-ed');
    assert.equal((acceptedEd.body.principal as Record<string, unknown>).htu, url);
    assert.deepEqual(
      Object.keys(acceptedEd.body.principal as Record<string, unknown>),
      ['subject', 'jkt', 'jti', 'htm', 'htu', 'iat'],
    );
    assert.ok(!JSON.stringify(acceptedEd.body).includes('eyJ'));
    const nonceEd2 = acceptedEd.headers['dpop-nonce'] as string;
    assert.notEqual(nonceEd2, nonceEd);

    // A fresh jti with the rotated nonce succeeds; replaying that jti does not.
    const nextEd = await httpCall(port, '/orders', {
      authorization: 'DPoP e2e-ed',
      dpop: edProver.prove({ method: 'GET', url, accessToken: 'e2e-ed', nonce: nonceEd2, jti: 'ed-replay' }),
    });
    assert.equal(nextEd.status, 200);
    const nonceEd3 = nextEd.headers['dpop-nonce'] as string;
    assert.notEqual(nonceEd3, nonceEd2);
    const replayEd = await httpCall(port, '/orders', {
      authorization: 'DPoP e2e-ed',
      dpop: edProver.prove({ method: 'GET', url, accessToken: 'e2e-ed', nonce: nonceEd3, jti: 'ed-replay' }),
    });
    assert.equal(replayEd.status, 401);
    assert.equal(replayEd.body.error, 'invalid_dpop_proof');

    const challengeEc = await httpCall(port, '/orders', {
      authorization: 'DPoP e2e-ec',
      dpop: ecProver.prove({ method: 'GET', url, accessToken: 'e2e-ec' }),
    });
    assert.equal(challengeEc.status, 401);
    const nonceEc = challengeEc.headers['dpop-nonce'] as string;
    const acceptedEc = await httpCall(port, '/orders', {
      authorization: 'DPoP e2e-ec',
      dpop: ecProver.prove({ method: 'GET', url, accessToken: 'e2e-ec', nonce: nonceEc }),
    });
    assert.equal(acceptedEc.status, 200);
    assert.equal((acceptedEc.body.principal as Record<string, unknown>).subject, 'e2e-ec');

    const bearer = await httpCall(port, '/orders', {
      authorization: 'Bearer e2e-ed',
      dpop: edProver.prove({ method: 'GET', url, accessToken: 'e2e-ed' }),
    });
    assert.equal(bearer.status, 401);
    assert.equal(bearer.body.error, 'invalid_token');
    assert.match(bearer.headers['www-authenticate'] as string, /error="invalid_token"/);

    const challengeForBinding = await httpCall(port, '/orders', {
      authorization: 'DPoP e2e-ed',
      dpop: edProver.prove({ method: 'GET', url, accessToken: 'e2e-ed' }),
    });
    const nonceBinding = challengeForBinding.headers['dpop-nonce'] as string;
    const wrongBinding = await httpCall(port, '/orders', {
      authorization: 'DPoP e2e-ed',
      dpop: otherProver.prove({
        method: 'GET', url, accessToken: 'e2e-ed', nonce: nonceBinding,
      }),
    });
    assert.equal(wrongBinding.status, 401);
    assert.equal(wrongBinding.body.error, 'invalid_token');
    assert.match(wrongBinding.headers['www-authenticate'] as string, /Invalid DPoP key binding/);
  } finally {
    await stopFixture(child);
  }
});
