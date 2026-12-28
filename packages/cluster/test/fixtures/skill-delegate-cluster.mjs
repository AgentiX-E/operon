// Child process for the skill delegate E2E: a cluster control plane over
// mutual TLS whose agents.delegate port runs registered API skills on the
// server side through a real loopback HTTP API.
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createCluster, createClusterServer } from '@agentix-e/operon-cluster';
import { createNodeStorage, createNodeAgentDelegate } from '@agentix-e/operon-node';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { createSkillDelegateExecutor, ingestApiSkill, composeSkill } = __skills;

const dir = process.env.OPERON_E2E_DIR;
const tlsDir = process.env.OPERON_E2E_TLS_DIR;
const pem = (name) => readFileSync(join(tlsDir, name), 'utf8');

const ORDER_SPEC = {
  openapi: '3.0.3',
  info: { title: 'Orders API' },
  servers: [{ url: 'https://sandbox.api.example.com', description: 'sandbox' }],
  paths: {
    '/orders': {
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        requestBody: {
          content: {
            'application/json': {
              schema: { type: 'object', required: ['item'], properties: { item: { type: 'string' } } },
              example: { item: 'widget' },
            },
          },
        },
        responses: { 201: { description: 'created', content: { 'application/json': { example: { id: 'ord-9' } } } } },
      },
    },
    '/orders/{orderId}/pay': {
      post: {
        operationId: 'payOrder',
        summary: 'Pay an order',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { content: { 'application/json': { example: { amount: 5 } } } },
        responses: { 200: { description: 'paid', content: { 'application/json': { example: { id: 'pay-9' } } } } },
      },
    },
  },
};

const catalog = ingestApiSkill({ openapi: [ORDER_SPEC], overrides: { prod: 'https://api.example.com/' } });
const skill = composeSkill({
  catalog,
  task: 'create an order and then pay the order',
  inputs: { item: { type: 'string' }, amount: { type: 'string' } },
});

let hits = 0;
const orders = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    hits += 1;
    writeFileSync(join(dir, 'skill-hits.txt'), String(hits));
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'POST' && path === '/orders') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ord-9', item: JSON.parse(Buffer.concat(chunks).toString('utf8')).item }));
      return;
    }
    if (req.method === 'POST' && path === '/orders/ord-9/pay') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'pay-9' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
});
await new Promise((resolve) => orders.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${orders.address().port}`;

const transport = {
  invoke: async (request) => {
    const params = request.parameters?.path ?? {};
    const path = String(request.path).replace(/\{([^}]+)\}/g, (_, name) => encodeURIComponent(String(params[name])));
    const url = new URL(path, base);
    for (const [key, value] of Object.entries(request.parameters?.query ?? {})) {
      url.searchParams.set(key, String(value));
    }
    const body = request.body !== null && typeof request.body === 'object' && Object.keys(request.body).length > 0
      ? JSON.stringify(request.body) : null;
    const response = await fetch(url, {
      method: String(request.method),
      ...(body === null ? {} : { headers: { 'content-type': 'application/json' } }),
      ...(body === null ? {} : { body }),
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? null : JSON.parse(text) };
  },
};

const skillDelegate = createSkillDelegateExecutor({
  tools: [
    { tool: 'orders.create', skill, catalog, inputs: { item: 'widget' }, transport },
    { tool: 'orders.create', source: 'orders-api', skill, catalog, inputs: { item: 'widget' }, transport },
  ],
  authorize: (input) => {
    if (input.args.item === 'scoped') return { scope: ['orders:write'], resource: 'https://api.example.com' };
    if (input.args.item === 'approval') return { approval: true, reason: 'manual review' };
    return input.sessionId === 'sess-cluster' && input.args.item !== 'forbidden';
  },
});

const storage = createNodeStorage({ file: join(dir, 'journal.json') });
const nodeDelegate = createNodeAgentDelegate({
  storage,
  execute: (request, sessionId) => skillDelegate(request, sessionId),
});
let applied = 0;
const cluster = createCluster({
  verify: (token) => (token === 'svc-token' ? { sub: 'gateway', scopes: ['admin'] } : null),
  position: () => applied,
  ports: {
    agents: {
      delegate: async (context) => {
        applied += 1;
        return nodeDelegate.delegate(context.body, String(context.headers['x-operon-session'] ?? ''));
      },
    },
  },
});
const server = createClusterServer({
  cluster,
  tls: { key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') },
});
const address = await server.listen();
process.stdout.write(`${JSON.stringify({ url: address.url })}\n`);
process.on('SIGTERM', () => {
  orders.close();
  server.closeNow().then(() => process.exit(0));
});
