import test from 'node:test';
import assert from 'node:assert/strict';
import { HOST_ERRORS, createResourceIngestHost, RESOURCE_KINDS } from '../dist/index.js';
import type { ResourceSource } from '../dist/index.js';

const RESOURCES: Record<string, ResourceSource> = {
  'memory://handbook/refund-policy': {
    kind: 'doc',
    text: '## get\nReads the policy.\n\n## post\nWrites the decision.',
  },
  'memory://runbook/deploy': { kind: 'ops', title: 'Deploy', text: 'deploy : start\ndone : finish' },
  'memory://handbook/unsafe': { kind: 'doc', text: '## eval\nAnything.\n\n## post\nWrites.' },
};

const host = (over: Record<string, unknown> = {}) => createResourceIngestHost({
  resources: RESOURCES,
  registry: ['get', 'post', 'call', 'run'],
  holdout: { withSkill: 0.75, without: 0.5 },
  sandbox: { tier: 'S1', exitCode: 0, stdoutDigest: 'sha256:stdout' },
  ...over,
});

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectInput = (fn: () => unknown, message?: RegExp): void => {
  assert.throws(fn, (error: unknown) => {
    assert.equal(codeOf(error), HOST_ERRORS.INPUT);
    if (message) assert.match((error as Error).message, message);
    return true;
  });
};

const envelopeOf = (reply: { status: number; body: unknown }): {
  results: readonly Record<string, unknown>[];
  applied: number;
  degraded: boolean;
  checks: Record<string, unknown>;
  explain: Record<string, unknown>;
} => {
  assert.equal(reply.status, 200);
  const body = reply.body as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return body as never;
};

const ingest = (h: ReturnType<typeof host>, uri: string, kind: string) => envelopeOf(h.handle({
  method: 'POST', path: '/skills/resources:ingest', body: { uri, kind },
}));

test('import host options are validated once at construction', () => {
  assert.equal(RESOURCE_KINDS.length, 4);
  expectInput(() => createResourceIngestHost(null as never), /options/);
  expectInput(() => host({ resources: null }), /resources/);
  expectInput(() => host({ resources: { '': { kind: 'doc', text: 'x' } } }), /URI/);
  expectInput(() => host({ resources: { 'memory://a': null } }), /object/);
  expectInput(() => host({ resources: { 'memory://a': { kind: 'pdf', text: 'x' } } }), /closed kind/);
  expectInput(() => host({ resources: { 'memory://a': { kind: 'doc', text: 1 } } }), /text/);
  expectInput(() => host({ resources: { 'memory://a': { kind: 'doc', text: 'x', title: 2 } } }), /title/);
  expectInput(() => host({ holdout: null }), /holdout/);
  expectInput(() => host({ holdout: { withSkill: 1, without: Number.NaN } }), /finite/);
  expectInput(() => host({ sandbox: { tier: 'S9', exitCode: 0, stdoutDigest: 'd' } }), /tier/);
  expectInput(() => host({ sandbox: { tier: 'S1', exitCode: 1.5, stdoutDigest: 'd' } }), /exitCode/);
  expectInput(() => host({ sandbox: { tier: 'S1', exitCode: 0, stdoutDigest: '' } }), /stdoutDigest/);
  expectInput(() => host({ sandbox: { tier: 'S1', exitCode: 0, stdoutDigest: 5 } }), /stdoutDigest/);
  // Titles default to the URI and the default host constructs.
  const listed = envelopeOf(host().handle({ method: 'GET', path: '/skills/resources' }));
  const rows = listed.results[0]!.resources as { uri: string; title: string; kind: string }[];
  assert.equal(rows.find((row) => row.uri === 'memory://runbook/deploy')!.title, 'Deploy');
  assert.equal(rows.find((row) => row.uri === 'memory://handbook/refund-policy')!.title, 'memory://handbook/refund-policy');
  assert.deepEqual(rows.map((row) => row.kind).sort(), ['doc', 'doc', 'ops']);
});

test('an accepted resource reports extractor progress, all four gates, the sandbox record and a wiki node', () => {
  const h = host();
  const { results } = ingest(h, 'memory://handbook/refund-policy', 'doc');
  const result = results[0]!;
  assert.deepEqual(result.extractors, {
    doc: { status: 'done', produced: 2 },
    video: { status: 'pending', produced: 0 },
    code: { status: 'pending', produced: 0 },
    ops: { status: 'pending', produced: 0 },
  });
  const items = result.items as { path: string; gates: { gate: string; passed: boolean; code?: string }[]; sandbox: unknown }[];
  assert.equal(items.length, 1);
  assert.match(items[0]!.path, /^skills\/doc\/res-/);
  assert.deepEqual(items[0]!.gates, [
    { gate: 'safety', passed: true },
    { gate: 'executability', passed: true },
    { gate: 'completeness', passed: true },
    { gate: 'lift', passed: true },
  ]);
  assert.deepEqual(items[0]!.sandbox, { tier: 'S1', exitCode: 0, stdoutDigest: 'sha256:stdout' });

  const wiki = envelopeOf(h.handle({
    method: 'GET', path: '/skills/wiki', query: { path: 'skills' },
  }));
  const nodes = wiki.results[0]!.nodes as { path: string; digest: string; sources: string[]; aliases: string[] }[];
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0]!.path, items[0]!.path);
  assert.match(nodes[0]!.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(nodes[0]!.sources, ['memory://handbook/refund-policy']);
  assert.deepEqual(nodes[0]!.aliases, []);

  // A second import of the same resource records no duplicate node.
  ingest(h, 'memory://handbook/refund-policy', 'doc');
  const again = envelopeOf(h.handle({ method: 'GET', path: '/skills/wiki', query: { path: 'skills' } }));
  assert.equal((again.results[0]!.nodes as unknown[]).length, 1);

  // A prefix outside the tree lists nothing; the query is a literal prefix.
  const none = envelopeOf(h.handle({ method: 'GET', path: '/skills/wiki', query: { path: 'other' } }));
  assert.deepEqual(none.results[0]!.nodes, []);
});

test('a refused candidate stops at the first failing gate and never enters the wiki', () => {
  const unsafe = host();
  const refused = ingest(unsafe, 'memory://handbook/unsafe', 'doc');
  const unsafeItem = (refused.results[0]!.items as { gates: unknown[] }[])[0]!;
  assert.deepEqual(unsafeItem.gates, [{ gate: 'safety', passed: false, code: 'E_SKILL_UNSAFE' }]);
  const wiki = envelopeOf(unsafe.handle({ method: 'GET', path: '/skills/wiki', query: { path: 'skills' } }));
  assert.deepEqual(wiki.results[0]!.nodes, []);

  // Without its op in the registry the ops extractor fails executability.
  const noRun = host({ registry: ['get', 'post'] });
  const unexecutable = ingest(noRun, 'memory://runbook/deploy', 'ops');
  const unexecutableItem = (unexecutable.results[0]!.items as { gates: unknown[] }[])[0]!;
  assert.deepEqual(unexecutableItem.gates, [
    { gate: 'safety', passed: true },
    { gate: 'executability', passed: false, code: 'E_SKILL_UNEXECUTABLE' },
  ]);

  // A holdout where the skill does not lift refuses at the last gate.
  const noLift = host({ holdout: { withSkill: 0.5, without: 0.75 } });
  const flat = ingest(noLift, 'memory://handbook/refund-policy', 'doc');
  const flatItem = (flat.results[0]!.items as { gates: { gate: string; passed: boolean; code?: string }[] }[])[0]!;
  assert.deepEqual(flatItem.gates.map((gate) => gate.gate), ['safety', 'executability', 'completeness', 'lift']);
  assert.equal(flatItem.gates[3]!.passed, false);
  assert.equal(flatItem.gates[3]!.code, 'E_SKILL_NO_LIFT');

  // No sandbox option means no sandbox record inside the item.
  const noSandbox = host({ sandbox: undefined });
  const bare = ingest(noSandbox, 'memory://handbook/refund-policy', 'doc');
  const bareItem = (bare.results[0]!.items as Record<string, unknown>[])[0]!;
  assert.equal(Object.prototype.hasOwnProperty.call(bareItem, 'sandbox'), false);
});

test('malformed requests and unknown routes are refused with the host input code', () => {
  const h = host();
  expectInput(() => h.handle({ method: 'POST', path: '/skills/resources:ingest', body: null }), /object/);
  expectInput(() => h.handle({ method: 'POST', path: '/skills/resources:ingest', body: { uri: '', kind: 'doc' } }), /URI/);
  expectInput(() => h.handle({ method: 'POST', path: '/skills/resources:ingest', body: { uri: 5, kind: 'doc' } }), /URI/);
  expectInput(() => h.handle({ method: 'POST', path: '/skills/resources:ingest', body: { uri: 'memory://handbook/unsafe', kind: 5 } }), /kind/);
  expectInput(() => h.handle({ method: 'POST', path: '/skills/resources:ingest', body: { uri: 'memory://x', kind: 'doc' } }), /unknown resource/);
  expectInput(() => h.handle({ method: 'POST', path: '/skills/resources:ingest', body: { uri: 'memory://handbook/unsafe', kind: 'pdf' } }), /kind/);
  expectInput(() => h.handle({
    method: 'POST', path: '/skills/resources:ingest', body: { uri: 'memory://handbook/unsafe', kind: 'video' },
  }), /kind does not match/);
  expectInput(() => h.handle({ method: 'GET', path: '/skills/wiki' }), /path/);
  // Omitted route fields fall back to a GET on the empty path, which is unknown.
  assert.equal(h.handle({}).status, 404);
  assert.equal(h.handle(undefined as never).status, 404);
  expectInput(() => h.handle({ method: 'GET', path: '/skills/wiki', query: undefined }), /path/);
  const missing = h.handle({ method: 'GET', path: '/skills/unknown' });
  assert.equal(missing.status, 404);
  assert.equal((missing.body as { code: string }).code, HOST_ERRORS.INPUT);
  const wrongMethod = h.handle({ method: 'POST', path: '/skills/resources', body: {} });
  assert.equal(wrongMethod.status, 404);
});
