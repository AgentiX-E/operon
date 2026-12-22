import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/operon-cluster', import.meta.url));

const runBin = (job: unknown) => {
  const result = spawnSync(process.execPath, [BIN], {
    input: typeof job === 'string' ? job : JSON.stringify(job),
    encoding: 'utf8',
  });
  return { status: result.status, json: result.stdout ? JSON.parse(result.stdout) : null, stderr: result.stderr };
};

test('the cluster process reports its route manifest and raw job refusals', () => {
  const manifest = runBin({ op: 'routes' });
  assert.equal(manifest.status, 0);
  assert.equal(manifest.json.ok, true);
  assert.equal(manifest.json.routes.length >= 90, true);
  assert.equal(manifest.json.routes[0].method.length > 0, true);

  const malformed = runBin('{oops');
  assert.equal(malformed.status, 2);
  assert.equal(malformed.json.code, 'E_CLUSTER_JOB_INVALID');
  const arrayJob = runBin([]);
  assert.equal(arrayJob.status, 2);
  const unknown = runBin({ op: 'nope' });
  assert.equal(unknown.status, 2);
  assert.equal(unknown.json.ok, false);
});

test('the cluster process resolves routes and builds problems and envelopes through one JSON job', () => {
  const matched = runBin({ op: 'route', method: 'post', path: '/workflows/ns/name/ref/runs' });
  assert.equal(matched.status, 0);
  assert.equal(matched.json.operation, 'workflows.createRun');
  assert.equal(matched.json.idempotent, true);
  assert.deepEqual(matched.json.params, { ns: 'ns', name: 'name', ref: 'ref' });

  const missing = runBin({ op: 'route', method: 'GET', path: '/does-not-exist' });
  assert.equal(missing.status, 1);
  assert.equal(missing.json.code, 'E_CLUSTER_ROUTE_UNKNOWN');

  const problem = runBin({ op: 'problem', code: 'E_CLUSTER_CAS_FORMAT' });
  assert.equal(problem.status, 0);
  assert.equal(problem.json.status, 400);

  const valid = runBin({
    op: 'envelope',
    input: { results: [], applied: 1, degraded: false, checks: {}, explain: {} },
  });
  assert.equal(valid.status, 0);
  assert.equal(valid.json.ok, true);
  const invalid = runBin({ op: 'envelope', input: { results: [] } });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.json.code, 'E_CLUSTER_ENVELOPE_INVALID');
});
