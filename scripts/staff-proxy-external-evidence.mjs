#!/usr/bin/env node
// Real external API backend measurement for the Staff Proxy boundary.
//
// The orchestrator process holds only the RPC client, the secret map and the
// evaluation entry: it imports no HTTP client. A separate authority process
// assembles the real egress policy, memory whitelist store, HTTP transport,
// Staff Proxy, HITL hub and Staff Proxy RPC server, then serves them over a
// loopback JSON-line socket. The orchestrator reads `DEEPSEEK_API_KEY` from the
// environment, sends only its salted fingerprint to the authority config, and
// opens a session over RPC; the raw key never appears in a config file, an
// audit line or the evidence document.
//
// The run measures three things on the real `https://api.deepseek.com`
// endpoint: an allowed authorized `POST /chat/completions` through the proxy,
// a denied call to an un-whitelisted public host that records exactly one deny
// audit line and zero proxy transport attempts, and token/usage accounting for
// the measured completion. Exits non-zero when any assertion fails.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const fail = (message) => {
  throw new Error(message);
};

const expect = (condition, message) => {
  if (!condition) fail(message);
};

const skills = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
const sandbox = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'sandbox', 'index.js')).href);

const {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, ingestApiSkill, evaluateSkill, evaluationIsCurrent,
  fingerprintCredential, createStaffProxy, createStaffProxyRpcServer, createStaffProxyRpcClient,
  createStaffProxyClient, createHttpTransport, createHitlHub,
} = skills;
const { createMemoryWhitelistStore, createEgressPolicy, createEgressRule } = sandbox;

const ALLOWED_HOST = 'api.deepseek.com';
const DENIED_HOST = 'api.openai.com';

function chatOpenApi(serverUrl) {
  return {
    openapi: '3.0.3',
    info: { title: 'Chat completions API' },
    servers: [{ url: serverUrl }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearerAuth: [] }],
    paths: {
      '/chat/completions': {
        post: {
          operationId: 'createChatCompletion',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    model: { type: 'string' },
                    messages: { type: 'array' },
                    max_tokens: { type: 'integer' },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: 'completion',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      model: { type: 'string' },
                      choices: { type: 'array' },
                      usage: { type: 'object' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function chatSkill(model, prompt, maxTokens) {
  return {
    schema: API_SKILL_SCHEMA,
    name: 'deepseek-chat-completion',
    version: '1.0.0',
    task: 'Ask the pinned chat model for a one-word reply through the Staff Proxy',
    inputs: { model, prompt, maxTokens },
    steps: [
      {
        stepId: 'chat',
        operationId: 'createChatCompletion',
        method: 'POST',
        path: '/chat/completions',
        inputs: {
          path: {},
          query: {},
          body: {
            model: '{{input.model}}',
            messages: [{ role: 'user', content: '{{input.prompt}}' }],
            max_tokens: '{{input.maxTokens}}',
            temperature: 0,
            stream: false,
          },
        },
        extract: {
          outputs: {
            reply: 'body.choices.0.message.content',
            model: 'body.model',
            promptTokens: 'body.usage.prompt_tokens',
            completionTokens: 'body.usage.completion_tokens',
            totalTokens: 'body.usage.total_tokens',
          },
        },
        successCriteria: [{ condition: 'status-in', status: [200] }],
        onSuccess: [],
        onFailure: [],
      },
    ],
  };
}

// ── authority process ──────────────────────────────────────────────────────

async function runAuthority(configPath) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const store = createMemoryWhitelistStore();
  store.update((state) => ({
    ...state,
    entries: (config.whitelist ?? []).map((rule) => createEgressRule(rule, Date.now())),
  }));
  const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }) });
  const transport = createHttpTransport({ timeoutMs: config.timeoutMs ?? 30000, maxResponseBytes: 65536 });
  const hub = createHitlHub();
  const proxy = createStaffProxy({ policy, transport, credentials: config.fingerprints ?? {}, hub });
  const server = createStaffProxyRpcServer({ proxy, host: '127.0.0.1', port: 0 });
  const rpc = await server.listen();
  process.stdout.write(`${JSON.stringify({ ready: true, rpc: { host: rpc.host, port: rpc.port } })}\n`);
  const shutdown = async () => {
    await server.closeNow();
    process.exit(0);
  };
  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });
}

if (args[0] === '--authority') {
  const configPath = option('--authority');
  try {
    if (configPath === null) throw new Error('--authority needs a config path');
    await runAuthority(configPath);
  } catch (error) {
    console.error(`staff-proxy external authority failed: ${error?.message ?? error}`);
    process.exit(1);
  }
} else {
  try {
    await runOrchestrator();
  } catch (error) {
    console.error(`staff-proxy external evidence failed: ${error?.message ?? error}`);
    process.exit(1);
  }
}

// ── orchestrator ───────────────────────────────────────────────────────────

async function runOrchestrator() {
  const token = process.env.DEEPSEEK_API_KEY;
  if (typeof token !== 'string' || token === '') {
    console.error('staff-proxy external evidence: DEEPSEEK_API_KEY is not set for this runner');
    process.exit(2);
  }
  const model = option('--model', 'deepseek-chat');
  const maxTokens = Number(option('--max-tokens', '16'));
  const timeoutMs = Number(option('--timeout-ms', '45000'));
  const outFile = option('--out', null);
  expect(model !== '', '--model must not be empty');
  expect(Number.isInteger(maxTokens) && maxTokens > 0 && maxTokens <= 256, '--max-tokens must be an integer in [1, 256]');
  expect(Number.isInteger(timeoutMs) && timeoutMs >= 1000, '--timeout-ms must be an integer >= 1000');

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'operon-staff-proxy-'));
  const fingerprint = fingerprintCredential('alice', token);
  const configPath = path.join(tempDir, 'authority.json');
  const config = {
    fingerprints: { alice: fingerprint },
    whitelist: [{
      host: ALLOWED_HOST,
      port: 443,
      methods: ['POST'],
      expiresAt: null,
      grantedBy: 'apiskill-eval',
      note: 'external backend measurement',
    }],
  };
  fs.writeFileSync(configPath, JSON.stringify(config));

  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--authority', configPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const ready = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('authority did not become ready in time')), 15000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const line = buffer.split('\n')[0];
      if (!line || !buffer.includes('\n')) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(line));
      } catch (error) {
        reject(error);
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`authority exited before ready (${String(code)}): ${stderr}`));
    });
  });
  expect(ready?.ready === true, `authority did not report ready: ${stderr}`);

  const rpc = createStaffProxyRpcClient({
    host: ready.rpc.host,
    port: ready.rpc.port,
    requestTimeoutMs: timeoutMs + 15000,
  });
  const started = Date.now();
  try {
    const opened = await rpc.open({ sessionId: 'external-ext-1', principal: 'alice', token });
    expect(opened.ok === true, 'RPC open did not admit the session');
    expect(opened.fingerprint === fingerprint, 'RPC open fingerprint mismatch');
    const client = createStaffProxyClient(rpc, { sessionId: 'external-ext-1', tool: 'apiskill.external' });

    const prompt = 'Reply with the single word OK.';
    const allowedCatalog = ingestApiSkill({
      openapi: [chatOpenApi(`https://${ALLOWED_HOST}`)],
      overrides: { 'non-prod': `https://${ALLOWED_HOST}` },
    });
    const allowedSkill = chatSkill(model, prompt, maxTokens);
    const before = await rpc.metrics();
    const evaluation = await evaluateSkill({
      skill: allowedSkill,
      catalog: allowedCatalog,
      inputs: { model, prompt, maxTokens },
      secrets: { BEARER_AUTH: token },
      proxy: client,
    });
    expect(evaluation.pass === true, `allowed evaluation failed: ${JSON.stringify(evaluation.trace)}`);
    expect(evaluation.error === null, 'allowed evaluation reported an error');
    expect(evaluation.trace.length === 1 && evaluation.trace[0].status === 200, 'allowed step did not return 200');
    expect(evaluation.trace[0].via === 'staff-proxy', 'allowed step was not routed through the staff proxy');
    expect(typeof evaluation.trace[0].exchangeId === 'string' && evaluation.trace[0].exchangeId.startsWith('ex_'), 'missing exchange id');
    expect(typeof evaluation.outputs.chat?.reply === 'string' && evaluation.outputs.chat.reply.length > 0, 'completion reply missing');
    expect(evaluationIsCurrent(evaluation, allowedSkill, allowedCatalog), 'evaluation digest is not current');
    const afterAllowed = await rpc.metrics();
    expect(afterAllowed.calls === 1 && afterAllowed.attempts === 1, 'allowed call did not register exactly one proxy attempt');

    const deniedCatalog = ingestApiSkill({
      openapi: [chatOpenApi(`https://${DENIED_HOST}`)],
      overrides: { 'non-prod': `https://${DENIED_HOST}` },
    });
    const deniedSkill = chatSkill(model, prompt, maxTokens);
    const denied = await evaluateSkill({
      skill: deniedSkill,
      catalog: deniedCatalog,
      inputs: { model, prompt, maxTokens },
      secrets: { BEARER_AUTH: token },
      proxy: client,
    });
    expect(denied.pass === false, 'denied evaluation unexpectedly passed');
    expect(denied.error === API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED, `denied error was ${String(denied.error)}`);
    expect(denied.trace.length === 1 && denied.trace[0].via === null && denied.trace[0].exchangeId === null,
      'denied trace did not fail closed before any exchange');
    const afterDenied = await rpc.metrics();
    expect(afterDenied.calls === afterAllowed.calls && afterDenied.attempts === afterAllowed.attempts,
      'denied call reached the transport instead of failing at the egress policy');
    expect(afterDenied.denied === afterAllowed.denied + 1, 'denied call did not increment the deny counter');

    const audit = await rpc.audit();
    const auditJsonl = await rpc.auditJsonl();
    const credentialAudit = await rpc.credentialAudit();
    expect(audit.length === 2, `expected 2 audit records, got ${audit.length}`);
    expect(audit[0].decision === 'allow' && audit[0].host === ALLOWED_HOST && audit[0].method === 'POST', 'allow audit record mismatch');
    expect(audit[1].decision === 'deny' && audit[1].host === DENIED_HOST && audit[1].via === null, 'deny audit record mismatch');
    expect(audit[1].code === API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED, 'deny audit code mismatch');
    expect(audit.filter((entry) => entry.decision === 'deny').length === 1, 'expected exactly one deny audit record');
    expect(JSON.stringify(audit).includes(token) === false && auditJsonl.includes(token) === false,
      'raw token leaked into the audit trail');
    expect(JSON.stringify(credentialAudit).includes(token) === false, 'raw token leaked into credential audit');
    expect(JSON.stringify(evaluation).includes(token) === false, 'raw token leaked into the evaluation');
    expect(JSON.stringify(denied).includes(token) === false, 'raw token leaked into the denied evaluation');

    const chat = evaluation.outputs.chat ?? {};
    const elapsedMs = Date.now() - started;
    const evidence = {
      schema: 'operon.staff-proxy-external-evidence/v1',
      at: new Date().toISOString(),
      transport: 'staff-proxy+rpc',
      architecture: 'separate-authority-process',
      allowedHost: ALLOWED_HOST,
      deniedHost: DENIED_HOST,
      model,
      request: { path: '/chat/completions', method: 'POST', maxTokens, promptBytes: Buffer.byteLength(prompt) },
      rpc: { host: ready.rpc.host, port: ready.rpc.port },
      open: { ok: true, fingerprint },
      allowed: {
        pass: evaluation.pass,
        error: evaluation.error,
        status: evaluation.trace[0].status,
        via: evaluation.trace[0].via,
        exchangeId: evaluation.trace[0].exchangeId,
        outputs: evaluation.outputs,
        digest: evaluation.digest,
        current: true,
      },
      denied: {
        pass: denied.pass,
        error: denied.error,
        status: denied.trace[0].status,
        via: denied.trace[0].via,
        exchangeId: denied.trace[0].exchangeId,
      },
      metrics: { before, afterAllowed, afterDenied },
      audit: {
        count: audit.length,
        decisions: audit.map((entry) => ({ decision: entry.decision, host: entry.host, method: entry.method, via: entry.via })),
        denyCount: 1,
      },
      usage: {
        promptTokens: chat.promptTokens ?? null,
        completionTokens: chat.completionTokens ?? null,
        totalTokens: chat.totalTokens ?? null,
        requests: 1,
      },
      secrets: {
        rawTokenInConfig: false,
        rawTokenInAudit: false,
        rawTokenInEvidence: false,
        credentialAuditRecords: credentialAudit.length,
      },
      elapsedMs,
    };
    expect(JSON.stringify(evidence).includes(token) === false, 'raw token leaked into the evidence');
    const text = `${JSON.stringify(evidence, null, 2)}\n`;
    if (outFile !== null) fs.writeFileSync(outFile, text);
    console.log(JSON.stringify({
      ok: true,
      schema: evidence.schema,
      model,
      allowedStatus: evidence.allowed.status,
      deniedError: evidence.denied.error,
      metrics: evidence.metrics.afterDenied,
      auditDecisions: evidence.audit.decisions,
      usage: evidence.usage,
      elapsedMs,
      out: outFile,
    }));
  } finally {
    rpc.close();
    child.kill('SIGTERM');
    await new Promise((resolve) => { child.once('exit', resolve); setTimeout(resolve, 2000); });
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
