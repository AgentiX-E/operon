import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  NODE_ERRORS, NODE_SKILLS_PATHS, NodeError, createNodeServer, createNodeSkillsPlane,
  createNodeStorage,
} from '../dist/index.js';
import type { NodeHttpServer } from '../dist/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(HERE, '..', 'bin', 'operon-node');

const ARTICLE = {
  kind: 'article',
  source: 'https://example.test/orders',
  title: 'Order guide',
  text: [
    '# Order guide',
    '',
    'Fetch the orders from the API endpoint.',
    '',
    'Read the order fields carefully.',
    '',
    'Read the line items carefully.',
    '',
    'Report the summary to the user.',
    '',
    '```js',
    'const total = 1;',
    'console.log(total);',
    '```',
    '',
  ].join('\n'),
};

const CLEAN = [
  '---',
  'name: demo-skill',
  'description: Fetch orders and report a summary',
  '---',
  '',
  '# Demo',
  '',
  '1. Fetch the orders from the API',
  '2. Report the summary to the user',
  '',
  '## Notes',
  '',
  'Read [the guide](docs/guide.md) and run `scripts/run.js`.',
  '',
  '```js',
  'function run(input) {',
  '  return input;',
  '}',
  '```',
  '',
].join('\n');

const CLEAN_FILES = [
  { path: 'docs/guide.md', content: '# Guide\n' },
  { path: 'scripts/run.js', content: 'function run(input) {\n  return input;\n}\n' },
];

const candidate = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  modelId: `${id}-model`,
  available: true,
  costTier: 0,
  qualityTier: 3,
  latencyMs: 100,
  capabilities: ['caption'],
  remote: false,
  ...overrides,
});

const post = async (url: string, body: unknown, raw = false) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ? body as string : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() as Record<string, any> };
};

const get = async (url: string) => {
  const response = await fetch(url);
  return { status: response.status, json: await response.json() as Record<string, any> };
};

const withServer = async (
  options: Record<string, unknown>, run: (base: string) => Promise<void>,
): Promise<void> => {
  const server = createNodeServer({ storage: createNodeStorage(), ...options } as never) as NodeHttpServer;
  const address = await server.listen();
  try {
    await run(address.url);
  } finally {
    await server.close();
  }
};

test('skills HTTP routes serve all eight operations over a wired plane', async () => {
  const wiki = new __skills.SkillWiki();
  const visionProvider = {
    id: 'stub-vision',
    contract: 'operon.vision.text/1',
    kind: 'custom',
    capabilities: ['caption'],
    annotate: async (_input: unknown, request: { tasks: string[] }) => ({
      schema: 'operon.vision.annotation/1',
      providerId: 'stub-vision',
      capabilities: request.tasks,
      caption: 'seen',
    }),
  };
  const skills = createNodeSkillsPlane({
    wiki,
    platform: 'p',
    category: 'c',
    author: 'alice',
    approve: true,
    lift: { withSkill: 1, without: 0 },
    visionProvider,
  });
  await withServer({ skills }, async (base) => {
    const imported = await post(`${base}${NODE_SKILLS_PATHS.importResource}`, {
      resource: ARTICLE, actor: 'bob',
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.json.ok, true);
    assert.equal(imported.json.result.ok, true);
    assert.equal(wiki.list().length, 1);

    const validated = await post(`${base}${NODE_SKILLS_PATHS.validate}`, {
      text: CLEAN, files: CLEAN_FILES,
    });
    assert.equal(validated.status, 200);
    assert.equal(validated.json.result.ok, true);

    const optimized = await post(`${base}${NODE_SKILLS_PATHS.optimize}`, { text: `${CLEAN}\n\n\n` });
    assert.equal(optimized.status, 200);
    assert.equal(optimized.json.result.changed, true);

    const extended = await post(`${base}${NODE_SKILLS_PATHS.extend}`, {
      text: CLEAN, instruction: 'add a step that verifies the response',
    });
    assert.equal(extended.status, 200);
    assert.equal(typeof extended.json.result.rewritten, 'boolean');

    const documentImport = await post(`${base}${NODE_SKILLS_PATHS.importDocument}`, {
      text: CLEAN,
      extras: { 'docs/guide.md': '# Guide\n', 'scripts/run.js': CLEAN_FILES[1]!.content },
      approve: true,
      lift: { withSkill: 1, without: 0 },
      actor: 'bob',
    });
    assert.equal(documentImport.status, 200);
    assert.equal(documentImport.json.result.ok, true, String(documentImport.json.result.detail));

    const wikiResponse = await get(`${base}${NODE_SKILLS_PATHS.wiki}?q=order+guide&topK=3`);
    assert.equal(wikiResponse.status, 200);
    assert.equal(wikiResponse.json.result.topK, 3);
    assert.equal(wikiResponse.json.result.hits.length >= 1, true);

    const defaultTop = await get(`${base}${NODE_SKILLS_PATHS.wiki}?q=order&topK=`);
    assert.equal(defaultTop.status, 200);
    assert.equal(defaultTop.json.result.topK, 5);

    const vision = await post(`${base}${NODE_SKILLS_PATHS.annotateVision}`, {
      image: { kind: 'image', source: { url: 'https://example.test/a.png' } },
      tasks: ['caption'],
    });
    assert.equal(vision.status, 200);
    assert.equal(vision.json.result.status, 'ready');
    assert.equal(vision.json.result.vision.caption, 'seen');

    const selected = await post(`${base}${NODE_SKILLS_PATHS.selectModel}`, {
      select: { kind: 'vision', candidates: [candidate('local')] },
    });
    assert.equal(selected.status, 200);
    assert.equal(selected.json.result.chosenId, 'local');
  });
});

test('skills routes refuse missing planes, wrong methods and unknown paths in a fixed order', async () => {
  await withServer({}, async (base) => {
    for (const [path, name, method] of [
      [NODE_SKILLS_PATHS.importResource, 'importResource', 'POST'],
      [NODE_SKILLS_PATHS.validate, 'validateSkill', 'POST'],
      [NODE_SKILLS_PATHS.optimize, 'optimizeSkill', 'POST'],
      [NODE_SKILLS_PATHS.extend, 'extendSkill', 'POST'],
      [NODE_SKILLS_PATHS.importDocument, 'importSkillDocument', 'POST'],
      [NODE_SKILLS_PATHS.wiki, 'searchWiki', 'GET'],
      [NODE_SKILLS_PATHS.annotateVision, 'annotateVision', 'POST'],
      [NODE_SKILLS_PATHS.selectModel, 'selectModel', 'POST'],
      [NODE_SKILLS_PATHS.envMaterialize, 'materializeEnvironment', 'POST'],
      [NODE_SKILLS_PATHS.envVerify, 'verifyEnvironment', 'POST'],
      [NODE_SKILLS_PATHS.envGc, 'gcEnvironments', 'POST'],
    ] as const) {
      assert.equal(typeof name, 'string');
      const response = method === 'GET'
        ? await get(`${base}${path}?q=x`)
        : await post(`${base}${path}`, { text: CLEAN });
      assert.equal(response.status, 501, path);
      assert.equal(response.json.code, NODE_ERRORS.SKILLS_UNWIRED);

      const wrong = method === 'GET'
        ? await post(`${base}${path}`, {})
        : await get(`${base}${path}?q=x`);
      assert.equal(wrong.status, 405, path);
      assert.equal(wrong.json.code, NODE_ERRORS.METHOD_NOT_ALLOWED);
    }
    const unknown = await post(`${base}/node/skills/nope`, {});
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.code, NODE_ERRORS.ROUTE_UNKNOWN);
    const unknownModel = await get(`${base}/node/models/not-a-sha`);
    assert.equal(unknownModel.status, 404);
  });
});

test('skills routes reject malformed bodies, oversize bodies and invalid wiki queries', async () => {
  const skills = createNodeSkillsPlane({ wiki: new __skills.SkillWiki() });
  await withServer({ skills }, async (base) => {
    const badJson = await post(`${base}${NODE_SKILLS_PATHS.validate}`, '{nope', true);
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, NODE_ERRORS.SKILLS_INPUT);

    for (const raw of ['[]', '"text"', 'null', '5']) {
      const nonObject = await post(`${base}${NODE_SKILLS_PATHS.validate}`, raw, true);
      assert.equal(nonObject.status, 400, raw);
      assert.equal(nonObject.json.code, NODE_ERRORS.SKILLS_INPUT);
    }

    const badShape = await post(`${base}${NODE_SKILLS_PATHS.validate}`, { text: 5 });
    assert.equal(badShape.status, 400);
    assert.equal(badShape.json.code, NODE_ERRORS.SKILLS_INPUT);

    const badVision = await post(`${base}${NODE_SKILLS_PATHS.annotateVision}`, {
      image: { kind: 'image', source: { url: 'https://example.test/a.png' } }, tasks: ['nope'],
    });
    assert.equal(badVision.status, 400);
    assert.equal(badVision.json.code, NODE_ERRORS.SKILLS_INPUT);

    const badSelect = await post(`${base}${NODE_SKILLS_PATHS.selectModel}`, {
      select: { kind: 'vision', candidates: [] },
    });
    assert.equal(badSelect.status, 400);
    assert.equal(badSelect.json.code, NODE_ERRORS.SKILLS_INPUT);

    for (const query of ['', '?q=', '?q=x&topK=abc', '?q=x&topK=0', '?q=x&topK=99']) {
      const response = await get(`${base}${NODE_SKILLS_PATHS.wiki}${query}`);
      assert.equal(response.status, 400, query);
      assert.equal(response.json.code, NODE_ERRORS.SKILLS_INPUT);
    }
  });

  await withServer({ skills: createNodeSkillsPlane({ wiki: new __skills.SkillWiki() }), maxBodyBytes: 16 }, async (base) => {
    const oversize = await post(`${base}${NODE_SKILLS_PATHS.validate}`, { text: CLEAN });
    assert.equal(oversize.status, 400);
    assert.equal(oversize.json.code, NODE_ERRORS.REQUEST_INVALID);
  });
});

test('createNodeServer validates the skills plane shape and maps engine failures to 502', async () => {
  const storage = createNodeStorage();
  for (const bad of [{}, { importResource: 'no' }, { importResource: () => {} }]) {
    assert.throws(
      () => createNodeServer({ storage, skills: bad } as never),
      (error: unknown) => (error as { code?: string }).code === NODE_ERRORS.CONFIG,
    );
  }
  const basePlane = createNodeSkillsPlane({ wiki: new __skills.SkillWiki() });
  const failing = {
    ...basePlane,
    validateSkill: () => { throw new NodeError(NODE_ERRORS.SKILLS_FAILED, 'E_X: boom'); },
    selectModel: async () => { throw new NodeError(NODE_ERRORS.SKILLS_INPUT, 'bad select'); },
    searchWiki: () => { throw new Error('plain'); },
  };
  await withServer({ skills: failing }, async (base) => {
    const failed = await post(`${base}${NODE_SKILLS_PATHS.validate}`, { text: CLEAN });
    assert.equal(failed.status, 502);
    assert.equal(failed.json.code, NODE_ERRORS.SKILLS_FAILED);
    assert.equal(failed.json.message, 'E_X: boom');

    const input = await post(`${base}${NODE_SKILLS_PATHS.selectModel}`, { kind: 'vision', candidates: [] });
    assert.equal(input.status, 400);
    assert.equal(input.json.code, NODE_ERRORS.SKILLS_INPUT);
    assert.equal(input.json.message, 'bad select');

    const plain = await get(`${base}${NODE_SKILLS_PATHS.wiki}?q=x`);
    assert.equal(plain.status, 502);
    assert.equal(plain.json.code, NODE_ERRORS.SKILLS_FAILED);
    assert.equal(plain.json.message, 'E_NODE_INTERNAL: plain');
  });
});

test('operon-node job mode executes all eight skills operations and named refusals', () => {
  const run = (input: unknown, env?: Record<string, string>) => {
    const result = spawnSync(process.execPath, [BIN], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: env === undefined ? process.env : { ...process.env, ...env },
    });
    const text = result.stdout.trim();
    return {
      status: result.status,
      json: text.length > 0 ? JSON.parse(text) as Record<string, any> : null,
    };
  };
  const validate = run({ op: 'skills-validate', text: CLEAN, files: CLEAN_FILES });
  assert.equal(validate.status, 0);
  assert.equal(validate.json!.ok, true);
  assert.equal(validate.json!.result.ok, true);

  const optimize = run({ op: 'skills-optimize', text: `${CLEAN}\n\n\n` });
  assert.equal(optimize.status, 0);
  assert.equal(optimize.json!.result.changed, true);

  const extend = run({ op: 'skills-extend', text: CLEAN, instruction: 'add a step that verifies the response' });
  assert.equal(extend.status, 0);
  assert.equal(extend.json!.ok, true);

  const search = run({ op: 'skills-search', q: 'petstore', topK: 5 });
  assert.equal(search.status, 0);
  assert.deepEqual(search.json!.result.hits, []);

  const vision = run({
    op: 'vision-annotate',
    image: { kind: 'image', source: { url: 'https://example.test/a.png' } },
  });
  assert.equal(vision.status, 0);
  assert.equal(vision.json!.result.status, 'absent');
  assert.equal(vision.json!.result.vision, null);

  const select = run({
    op: 'model-select',
    select: { kind: 'vision', candidates: [candidate('local')] },
  });
  assert.equal(select.status, 0);
  assert.equal(select.json!.result.chosenId, 'local');

  const imported = run({
    op: 'skills-import',
    resource: ARTICLE,
    platform: 'p',
    category: 'c',
    approve: true,
    lift: { withSkill: 1, without: 0 },
    actor: 'bob',
  });
  assert.equal(imported.status, 0);
  assert.equal(imported.json!.result.ok, true);

  const importedDocument = run({
    op: 'skills-import-document',
    text: CLEAN,
    extras: { 'docs/guide.md': '# Guide\n', 'scripts/run.js': CLEAN_FILES[1]!.content },
    platform: 'p',
    category: 'c',
    approve: true,
    lift: { withSkill: 1, without: 0 },
    actor: 'bob',
  });
  assert.equal(importedDocument.status, 0);
  assert.equal(importedDocument.json!.result.ok, true, String(importedDocument.json!.result.detail));

  const invalid = run({ op: 'skills-validate', text: 5 });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.json!.ok, false);
  assert.equal(invalid.json!.code, NODE_ERRORS.SKILLS_INPUT);

  const half = run({ op: 'model-select', select: { kind: 'vision', candidates: [candidate('local')] } }, {
    OPERON_MODEL_BASE_URL: 'https://llm.example.test/v1/',
    OPERON_MODEL_API_KEY: '',
    OPERON_SKILLS_OFFLINE: '',
  });
  assert.equal(half.status, 1);
  assert.equal(half.json!.code, NODE_ERRORS.CONFIG);
});

test('operon-node --serve mounts the skills plane and exits 2 on a half model configuration', async () => {
  const baseEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('OPERON_')) baseEnv[key] = value;
  }
  const half = spawnSync(process.execPath, [BIN, '--serve', '--port', '0'], {
    encoding: 'utf8',
    env: { ...baseEnv, OPERON_MODEL_BASE_URL: 'https://llm.example.test/v1/' },
  });
  assert.equal(half.status, 2);
  const halfJson = JSON.parse(half.stdout.trim()) as Record<string, any>;
  assert.equal(halfJson.ok, false);
  assert.equal(halfJson.code, NODE_ERRORS.CONFIG);
  assert.equal(halfJson.message, 'OPERON_MODEL_BASE_URL and OPERON_MODEL_API_KEY must be set together');

  const child = spawn(process.execPath, [BIN, '--serve', '--port', '0', '--host', '127.0.0.1'], {
    env: { ...baseEnv, OPERON_SKILLS_OFFLINE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buffer = '';
  const address = await new Promise<string>((resolveAddress, rejectAddress) => {
    const timer = setTimeout(() => rejectAddress(new Error('serve did not announce listening')), 15000);
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().length === 0) continue;
        const event = JSON.parse(line) as Record<string, any>;
        if (event.event === 'listening') {
          clearTimeout(timer);
          resolveAddress(String(event.url));
        }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectAddress(new Error(`serve exited early with ${String(code)}: ${buffer}`));
    });
  });
  try {
    const wiki = await get(`${address}${NODE_SKILLS_PATHS.wiki}?q=petstore`);
    assert.equal(wiki.status, 200);
    assert.deepEqual(wiki.json.result.hits, []);

    const vision = await post(`${address}${NODE_SKILLS_PATHS.annotateVision}`, {
      image: { kind: 'image', source: { url: 'https://example.test/a.png' } },
    });
    assert.equal(vision.status, 200);
    assert.equal(vision.json.result.status, 'absent');
    assert.equal(vision.json.result.vision, null);

    const validated = await post(`${address}${NODE_SKILLS_PATHS.validate}`, { text: CLEAN });
    assert.equal(validated.status, 200);
    assert.equal(validated.json.result.ok, true);
  } finally {
    child.kill('SIGTERM');
    const code = await new Promise<number | null>((resolveCode) => {
      if (child.exitCode !== null) {
        resolveCode(child.exitCode);
        return;
      }
      child.once('exit', (exitCode) => resolveCode(exitCode));
    });
    assert.equal(code, 0);
  }
});
