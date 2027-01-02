#!/usr/bin/env node
// Model release protocol (benchmark side).
//
// Validates descriptor loading, cache verification and same-origin proxy
// behaviour against locally generated fixtures, and confirms the release
// workflow exists. Deterministic without network; `--llm` is not applicable
// and reports `skipped: needs-network` (exit 3) without DEEPSEEK_API_KEY.

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MODEL_PROXY_DEFAULTS, NODE_ERRORS, NodeError, createFileModelCache, createModelProxy,
  loadModelDescriptors, verifyModelCache,
} from '../../packages/node/dist/index.js';

const SCHEMA = 'operon.bench.protocol/1';
const SKIP_EXIT = 3;
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const encode = (text) => new TextEncoder().encode(text);

const CASES = [
  'descriptor.load', 'descriptor.dry-run', 'cache.verify-miss', 'cache.verify-hit',
  'cache.tamper-detected', 'proxy.serves-whitelisted', 'proxy.refuses-unknown', 'workflow.release-present',
];
const spec = {
  schema: SCHEMA,
  protocol: 'model-release-dry-run',
  needsNetwork: false,
  datasets: ['operon.model.descriptor/1 synthetic fixtures'],
  cases: CASES,
};

if (args.includes('--list')) {
  process.stdout.write(`${JSON.stringify(spec)}\n`);
} else if (args.includes('--llm')) {
  if (typeof process.env.DEEPSEEK_API_KEY !== 'string' || process.env.DEEPSEEK_API_KEY.trim() === '') {
    process.stdout.write(`${JSON.stringify({ schema: SCHEMA, protocol: spec.protocol, status: 'skipped', skipped: 'needs-network' })}\n`);
    process.exitCode = SKIP_EXIT;
  } else {
    process.stdout.write(`${JSON.stringify({ schema: SCHEMA, protocol: spec.protocol, status: 'skipped', skipped: 'llm-not-wired' })}\n`);
    process.exitCode = SKIP_EXIT;
  }
} else if (args.includes('--run')) {
  const base = join(process.cwd(), 'node_modules');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, '.operon-model-release-bench-'));
  try {
    const bytes = encode('ONNX-MODEL-BYTES');
    const digest = sha(bytes);
    const other = encode('UNRELATED-BYTES');
    const descriptor = {
      schema: 'operon.model.descriptor/1',
      modelId: 'bench-model',
      family: 'bench',
      license: 'MIT',
      source: { repo: 'example/bench-model', revision: 'd'.repeat(40) },
      files: [{ path: 'onnx/model.onnx', sha256: digest, bytes: bytes.byteLength }],
      runtime: { node: { executionProviders: ['cpu'] } },
      capabilities: ['caption'],
    };
    const modelsDir = join(root, 'models');
    mkdirSync(modelsDir, { recursive: true });
    writeFileSync(join(modelsDir, 'bench-model.descriptor.json'), JSON.stringify(descriptor));
    const loaded = await loadModelDescriptors(modelsDir);
    if (loaded.length !== 1 || loaded[0].modelId !== 'bench-model') throw new Error('descriptor load failed');
    const rows = [{ id: 'descriptor.load', files: loaded[0].files.length }];

    const proxy = createModelProxy({
      descriptors: loaded,
      fetchImpl: async () => new Response(bytes, { status: 200 }),
    });
    const serves = await proxy.handle(digest);
    if (serves.status !== 200 || serves.body === null || sha(serves.body) !== digest) {
      throw new Error('proxy did not serve the whitelisted asset');
    }
    const cached = await proxy.handle(digest, { ifNoneMatch: `"${digest}"` });
    if (cached.status !== 304) throw new Error('proxy did not answer 304 for matching ETag');
    rows.push({ id: 'proxy.serves-whitelisted', status: serves.status, cached: cached.status });
    const unknown = await proxy.handle(sha(other));
    if (unknown.status !== 404) throw new Error('proxy accepted an unknown asset');
    rows.push({ id: 'proxy.refuses-unknown', status: unknown.status });

    const cache = createFileModelCache(join(root, 'cache'));
    const miss = await verifyModelCache(cache, loaded[0]);
    if (miss.ok || miss.missing.length !== 1) throw new Error('empty cache was reported verified');
    rows.push({ id: 'cache.verify-miss', missing: miss.missing.length });
    await cache.put('onnx/model.onnx', bytes);
    const hit = await verifyModelCache(cache, loaded[0]);
    if (!hit.ok || hit.bytes !== bytes.byteLength) throw new Error('populated cache was not verified');
    rows.push({ id: 'cache.verify-hit', bytes: hit.bytes });
    await cache.put('onnx/model.onnx', other);
    const tampered = await verifyModelCache(cache, loaded[0]);
    if (tampered.ok || tampered.mismatched.length !== 1) throw new Error('tampered cache was not detected');
    rows.push({ id: 'cache.tamper-detected', mismatched: tampered.mismatched.length });

    let refused = false;
    try {
      createModelProxy({ descriptors: loaded, timeoutMs: 0 });
    } catch (error) {
      refused = error instanceof NodeError && error.code === NODE_ERRORS.CONFIG;
    }
    if (!refused) throw new Error('invalid proxy options were not refused with E_NODE_CONFIG');
    rows.push({ id: 'descriptor.dry-run', proxyDefaults: MODEL_PROXY_DEFAULTS.timeoutMs, refused });

    const workflow = join(REPO_ROOT, '.github', 'workflows', 'model-release.yml');
    if (!existsSync(workflow)) throw new Error('model-release workflow is missing');
    const text = readFileSync(workflow, 'utf8');
    if (!text.includes('publish-model-release.mjs') && !text.includes('models verify') && !text.includes('models setup')) {
      throw new Error('model-release workflow does not reference the model CLI or release script');
    }
    rows.push({ id: 'workflow.release-present', bytes: text.length });

    const report = {
      schema: SCHEMA,
      protocol: spec.protocol,
      status: 'passed',
      cases: rows.length,
      metrics: {
        descriptorFiles: loaded[0].files.length,
        proxyDefaults: MODEL_PROXY_DEFAULTS.baseUrl,
        cacheVerified: hit.ok,
        tamperDetected: !tampered.ok,
      },
      rows,
    };
    const out = option('--out');
    if (out !== null) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else {
  process.stderr.write('usage: node benchmarks/model-release/run.mjs --list | --run [--out FILE] | --llm\n');
  process.exitCode = 2;
}
