import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent as __agent, oak as __oak, skills as __skills } from '@agentix-e/operon-runtime';
import {
  createExternalSkillImport, createPackagePlane, deriveExternalSkillOntology,
  EXTERNAL_SKILL_IMPORT_STAGES, externalSkillMemoryNote, NODE_ERRORS,
} from '../dist/index.js';
import type { PackagePlane } from '../dist/index.js';
import { NodeError } from '../dist/errors.js';

const temp = (): string => mkdtempSync(join(tmpdir(), 'operon-external-skill-'));

const SKILL_OK = [
  '---',
  'name: orders-skill',
  'description: Fetch orders and report them',
  '---',
  '',
  '# Orders',
  '',
  '1. Fetch the orders from the API',
  '2. Report the summary to the user',
  '',
].join('\n');

const writeSkill = (root: string, name: string, text: string, extras: Record<string, string> = {}): string => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
  for (const [rel, content] of Object.entries(extras)) {
    const target = join(dir, rel);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  return dir;
};

const makeBin = (root: string, label: string, scripts: Record<string, string>): string => {
  const dir = join(root, `bin-${label}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(scripts)) {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }
  return dir;
};

const memoryRuntime = () => __agent.createMemoryRuntime({
  provider: __agent.createReferenceMemoryProvider({}),
});

const input = (dir: string, overrides: Record<string, unknown> = {}) => ({
  dir,
  platform: 'claude-code',
  category: 'docs',
  approve: true,
  actor: 'bob',
  lift: { withSkill: 1, without: 0 },
  ...overrides,
});

const isNode = (code: string) => (error: unknown): boolean =>
  error instanceof NodeError && error.code === code;

test('external skill import validates its options and reports its stages', () => {
  assert.deepEqual([...EXTERNAL_SKILL_IMPORT_STAGES], [
    'ingest', 'declare', 'manifest', 'normalize', 'gates', 'review', 'project', 'index', 'evidence',
    'install', 'ontology', 'memory',
  ]);
  const wiki = new __skills.SkillWiki();
  assert.throws(() => createExternalSkillImport(null as never), isNode(NODE_ERRORS.SKILL_IMPORT_INPUT));
  assert.throws(() => createExternalSkillImport({} as never), isNode(NODE_ERRORS.SKILL_IMPORT_INPUT));
  assert.throws(() => createExternalSkillImport({ wiki: { put: () => undefined } } as never),
    isNode(NODE_ERRORS.SKILL_IMPORT_INPUT));
  assert.throws(() => createExternalSkillImport({ wiki, memory: {} } as never),
    isNode(NODE_ERRORS.SKILL_IMPORT_INPUT));
  assert.throws(() => createExternalSkillImport({ wiki, plane: {} } as never),
    isNode(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.throws(() => createExternalSkillImport({ wiki, offline: 'yes' } as never),
    isNode(NODE_ERRORS.SKILL_IMPORT_INPUT));
  const importer = createExternalSkillImport({ wiki });
  assert.deepEqual([...importer.stages], [...EXTERNAL_SKILL_IMPORT_STAGES]);
});

test('a skill without declared dependencies projects with a frozen step ontology', async () => {
  const root = temp();
  try {
    const dir = writeSkill(root, 'orders-skill', SKILL_OK);
    const wiki = new __skills.SkillWiki();
    const runtime = memoryRuntime();
    const importer = createExternalSkillImport({ wiki, memory: runtime });
    const result = await importer.importSkill(input(dir) as never);
    assert.equal(result.ok, true, String(result.detail));
    assert.equal(result.stage, 'memory');
    assert.deepEqual(result.stages.map((record) => record.stage), [...EXTERNAL_SKILL_IMPORT_STAGES]);
    assert.ok(result.stages.every((record) => record.ok));
    assert.equal(result.stages[9]!.detail, 'no declared dependencies');
    assert.deepEqual(result.packages, { sources: [], sbom: [], sbomDigest: null, mounts: [] });
    assert.equal(result.ontology?.id, `urn:operon:externalskill:${result.path![3]!}`);
    assert.equal(result.ontology?.fingerprint, `sha256:${result.manifestDigest!}`);
    assert.equal(result.ontology?.frozen, true);
    assert.equal(result.ontology?.records, 2);
    assert.equal(result.memory?.admitted, true);
    assert.equal(result.memory?.code, null);
    assert.equal(wiki.list().length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('declared requirements install through the host package manager and land in the SBOM', async () => {
  const root = temp();
  try {
    const dir = writeSkill(root, 'pip-skill', SKILL_OK, {
      'scripts/requirements.txt': 'requests==2.32.3\n',
    });
    const bin = makeBin(root, 'pip', { python3: 'exit 0' });
    const plane = createPackagePlane({ offline: true, timeoutMs: 30_000, env: { PATH: bin } });
    const wiki = new __skills.SkillWiki();
    const importer = createExternalSkillImport({ wiki, plane, memory: memoryRuntime() });
    const result = await importer.importSkill(input(dir, { offline: true }) as never);
    assert.equal(result.ok, true, String(result.detail));
    assert.deepEqual(result.packages?.sources, ['pip:requirements.txt']);
    assert.equal(result.packages?.sbom.length, 0);
    assert.match(result.packages?.sbomDigest ?? '', /^[0-9a-f]{64}$/);
    assert.equal(result.packages?.mounts.length, 1);
    assert.equal(result.packages?.mounts[0]!.mode, 'read-only-overlay');
    assert.equal(result.stages[9]!.detail, '1 step(s), 0 sbom entries');
    assert.equal(result.ontology?.records, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('npm declarations contribute sbom entries to the packages record and memory note', async () => {
  const root = temp();
  try {
    const dir = writeSkill(root, 'npm-skill', SKILL_OK, {
      'scripts/package.json': JSON.stringify({ name: 's', version: '1.0.0' }),
    });
    const bin = makeBin(root, 'npm', {
      npm: 'if [ "$1" = "install" ]; then exit 0; fi\nprintf \'%s\' \'{"dependencies":{"left-pad":{"version":"1.3.0"}}}\'',
    });
    const plane = createPackagePlane({ offline: true, timeoutMs: 30_000, env: { PATH: bin } });
    const notes: unknown[] = [];
    const wiki = new __skills.SkillWiki();
    const importer = createExternalSkillImport({
      wiki,
      plane,
      memory: { propose: (proposal: unknown) => { notes.push(proposal); return { ok: true, admitted: true, id: 'm-1' }; } },
    });
    const result = await importer.importSkill(input(dir) as never);
    assert.equal(result.ok, true, String(result.detail));
    assert.deepEqual(result.packages?.sources, ['npm:package.json']);
    assert.deepEqual(result.packages?.sbom.map((entry) => `${entry.name}@${entry.version}`), ['left-pad@1.3.0']);
    const proposal = notes[0] as { text: string; id: string; context: Record<string, unknown> };
    assert.equal(proposal.id, `external-skill:${result.digest!.slice(0, 16)}`);
    assert.equal(proposal.text.includes('left-pad@1.3.0'), true);
    assert.equal(proposal.text.includes('Fetch orders and report them'), true);
    assert.equal(proposal.context.digest, result.digest);
    assert.equal(proposal.context.manifest, result.manifestDigest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a package manager refusal stops at install and carries the projected digest', async () => {
  const root = temp();
  try {
    const dir = writeSkill(root, 'npm-skill', SKILL_OK, {
      'scripts/package.json': JSON.stringify({ name: 's', version: '1.0.0' }),
    });
    const bin = makeBin(root, 'failing', { npm: 'exit 5' });
    const plane = createPackagePlane({ offline: true, timeoutMs: 30_000, env: { PATH: bin } });
    const wiki = new __skills.SkillWiki();
    const importer = createExternalSkillImport({ wiki, plane });
    const result = await importer.importSkill(input(dir) as never);
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'install');
    assert.equal(result.code, NODE_ERRORS.PACKAGE_RESOLVE);
    assert.equal(result.detail?.includes('npm: exit 5'), true);
    assert.equal(result.stages.length, 10);
    assert.equal(result.stages[9]!.ok, false);
    assert.match(result.digest ?? '', /^[0-9a-f]{64}$/);
    assert.equal(result.packages, null);
    assert.equal(result.ontology, null);
    assert.equal(wiki.list().length, 1);

    // Retrying with a working plane is safe because projection is content addressed.
    const goodBin = makeBin(root, 'good', {
      npm: 'if [ "$1" = "install" ]; then exit 0; fi\nprintf \'%s\' \'{"dependencies":{"left-pad":{"version":"1.3.0"}}}\'',
    });
    const retry = createExternalSkillImport({
      wiki, plane: createPackagePlane({ offline: true, timeoutMs: 30_000, env: { PATH: goodBin } }),
    });
    const second = await retry.importSkill(input(dir) as never);
    assert.equal(second.ok, true, String(second.detail));
    assert.equal(second.digest, result.digest);
    assert.equal(wiki.list().length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plane failures map their codes and string throws fall back to the plane input code', async () => {
  const root = temp();
  try {
    const dir = writeSkill(root, 'orders-skill', SKILL_OK);
    const real = createPackagePlane({ offline: true });
    const throwing = (error: unknown): PackagePlane => ({
      detect: () => { throw error; },
      resolve: real.resolve,
      mount: real.mount,
    });
    // A detection failure is owned by the declare stage of the nine-stage importer.
    const coded = createExternalSkillImport({
      wiki: new __skills.SkillWiki(), plane: throwing(new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'bad plane')),
    });
    const codedResult = await coded.importSkill(input(dir) as never);
    assert.equal(codedResult.ok, false);
    assert.equal(codedResult.stage, 'declare');
    assert.equal(codedResult.code, NODE_ERRORS.PACKAGE_PLANE_INVALID);
    assert.equal(codedResult.detail, 'bad plane');

    const raw = createExternalSkillImport({
      wiki: new __skills.SkillWiki(), plane: throwing('raw-plane-failure'),
    });
    const rawResult = await raw.importSkill(input(dir) as never);
    assert.equal(rawResult.stage, 'declare');
    assert.equal(rawResult.code, NODE_ERRORS.SKILL_IMPORT_INPUT);
    assert.equal(rawResult.detail, 'raw-plane-failure');

    const resolveThrows: PackagePlane = { ...real, detect: real.detect, resolve: () => { throw new Error('resolve boom'); }, mount: real.mount };
    const resolving = createExternalSkillImport({
      wiki: new __skills.SkillWiki(), plane: resolveThrows,
    });
    const pipDir = writeSkill(root, 'pip-skill', SKILL_OK, { 'scripts/requirements.txt': 'x\n' });
    const resolved = await resolving.importSkill(input(pipDir) as never);
    assert.equal(resolved.stage, 'install');
    assert.equal(resolved.code, NODE_ERRORS.PACKAGE_PLANE_INVALID);
    assert.equal(resolved.detail, 'resolve boom');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refusals from the nine-stage importer pass through unchanged', async () => {
  const root = temp();
  try {
    const dir = writeSkill(root, 'orders-skill', SKILL_OK);
    const wiki = new __skills.SkillWiki();
    const importer = createExternalSkillImport({ wiki });
    const refused = await importer.importSkill(input(dir, { approve: false }) as never);
    assert.equal(refused.ok, false);
    assert.equal(refused.stage, 'review');
    assert.equal(refused.code, 'E_SKILL_REVIEW_REQUIRED');
    assert.equal(refused.stages.length, 6);
    assert.equal(refused.digest, null);
    assert.equal(refused.name, 'orders-skill');
    assert.equal(wiki.list().length, 0);

    const liftless = await importer.importSkill(input(dir, { lift: undefined }) as never);
    assert.equal(liftless.ok, false);
    assert.equal(liftless.stage, 'gates');
    assert.equal(liftless.stages.length, 5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('memory refusals surface codes and fail closed after projection', async () => {
  const root = temp();
  try {
    const dir = writeSkill(root, 'orders-skill', SKILL_OK);
    const cases: Array<[unknown, string, string]> = [
      [{ propose: () => ({ ok: false, degraded: true, code: 'E_MEMORY_DEGRADED', cause: 'offline' }) },
        'E_MEMORY_DEGRADED', 'offline'],
      [{ propose: () => ({ ok: false }) }, NODE_ERRORS.MEMORY_FAILED, 'memory propose degraded'],
      [{ propose: () => null }, NODE_ERRORS.MEMORY_FAILED, 'memory propose returned a non-object'],
      [{ propose: () => ({ ok: true }) }, NODE_ERRORS.MEMORY_FAILED, 'memory propose result needs a boolean admitted'],
      [{ propose: () => { throw new Error('boom'); } }, NODE_ERRORS.MEMORY_FAILED, 'boom'],
      [{ propose: () => { throw Object.assign(new Error('limit'), { code: 'E_MEMORY_LIMIT' }); } },
        'E_MEMORY_LIMIT', 'limit'],
      [{ propose: () => { throw 'raw-memory-failure'; } }, NODE_ERRORS.MEMORY_FAILED, 'raw-memory-failure'],
    ];
    for (const [memory, code, detail] of cases) {
      const wiki = new __skills.SkillWiki();
      const importer = createExternalSkillImport({ wiki, memory: memory as never });
      const result = await importer.importSkill(input(dir) as never);
      assert.equal(result.ok, false);
      assert.equal(result.stage, 'memory');
      assert.equal(result.code, code);
      assert.equal(result.detail, detail);
      assert.match(result.digest ?? '', /^[0-9a-f]{64}$/);
      assert.equal(result.ontology?.frozen, true);
      assert.deepEqual(result.packages, { sources: [], sbom: [], sbomDigest: null, mounts: [] });
      assert.equal(wiki.list().length, 1);
    }

    const asyncWiki = new __skills.SkillWiki();
    const asyncImporter = createExternalSkillImport({
      wiki: asyncWiki,
      memory: { propose: async () => ({ ok: true, admitted: false }) },
    });
    const asyncResult = await asyncImporter.importSkill(input(dir) as never);
    assert.equal(asyncResult.ok, true);
    assert.deepEqual(asyncResult.memory, { admitted: false, id: null, code: null });
    assert.equal(asyncResult.stages.find((record) => record.stage === 'memory')?.detail, 'memory note not admitted');

    const plainWiki = new __skills.SkillWiki();
    const plain = await createExternalSkillImport({ wiki: plainWiki }).importSkill(input(dir) as never);
    assert.equal(plain.ok, true);
    assert.equal(plain.memory, null);
    assert.equal(plain.stages.find((record) => record.stage === 'memory')?.detail, 'no memory port configured');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('custom author, dispatcher and misbehaving planes are handled deterministically', async () => {
  const root = temp();
  try {
    const dir = writeSkill(root, 'orders-skill', SKILL_OK);
    const wiki = new __skills.SkillWiki();
    const authored = createExternalSkillImport({ wiki, author: 'dana', dispatcher: { retrieve: () => [] } as never });
    const result = await authored.importSkill(input(dir) as never);
    assert.equal(result.ok, true, String(result.detail));
    assert.equal(result.retrievalRank, null);
    assert.equal(result.stages.find((record) => record.stage === 'index')?.ok, false);
    const node = wiki.get(result.digest as string) as unknown as { provenance: { author: string } };
    assert.equal(node.provenance.author, 'dana');

    const real = createPackagePlane({ offline: true });
    const npmDir = writeSkill(root, 'npm-skill', SKILL_OK, {
      'scripts/package.json': JSON.stringify({ name: 's', version: '1.0.0' }),
    });
    const codeless: PackagePlane = {
      detect: real.detect,
      resolve: () => ({ ok: false, code: null, skillDir: npmDir, scriptsDir: join(npmDir, 'scripts'), steps: [], sbom: [], problems: [], digest: 'd' }),
      mount: real.mount,
    };
    const codelessResult = await createExternalSkillImport({ wiki: new __skills.SkillWiki(), plane: codeless })
      .importSkill(input(npmDir) as never);
    assert.equal(codelessResult.stage, 'install');
    assert.equal(codelessResult.code, NODE_ERRORS.PACKAGE_RESOLVE);
    assert.equal(codelessResult.detail, 'package resolution failed');

    const silent: PackagePlane = {
      detect: real.detect,
      resolve: () => ({ ok: false, code: null, skillDir: npmDir, scriptsDir: join(npmDir, 'scripts'), steps: [], sbom: [], problems: ['broken mirror'], digest: 'd' }),
      mount: real.mount,
    };
    const silentResult = await createExternalSkillImport({ wiki: new __skills.SkillWiki(), plane: silent })
      .importSkill(input(npmDir) as never);
    assert.equal(silentResult.stage, 'install');
    assert.equal(silentResult.code, NODE_ERRORS.PACKAGE_RESOLVE);
    assert.equal(silentResult.detail, 'broken mirror');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ontology derivation and memory notes stay deterministic and bounded', () => {
  const steps = Array.from({ length: 15 }, (_, index) => ({
    op: index % 2 === 0 ? 'fetch' : 'write',
    description: `step ${String(index + 1)} action`,
  }));
  const derived = deriveExternalSkillOntology({ steps }, 'abcdef');
  assert.equal(derived.ontology.id, 'urn:operon:externalskill:abcdef');
  assert.equal((derived.records as unknown[]).length, 15);
  const firstRecord = derived.records[0] as unknown as Record<string, string>;
  assert.equal(firstRecord.step, '1');
  assert.equal(firstRecord.__type, 'SkillAction');
  assert.deepEqual(derived.records[1], {
    __type: 'SkillAction', step: '2', op: 'write', description: 'step 2 action',
  });
  const kernel = __oak.ontologyKernel({
    ontology: derived.ontology,
    records: derived.records,
    fingerprint: 'sha256:test',
  }) as { frozen?: boolean };
  assert.equal(kernel.frozen, true);

  const packages = {
    sources: ['npm:package.json'],
    sbom: Array.from({ length: 14 }, (_, index) => ({
      name: `pkg-${String(index)}`, version: '1.0.0', digest: 'd',
    })),
    sbomDigest: 'x',
    mounts: [],
  };
  const note = externalSkillMemoryNote({
    name: 'orders-skill',
    description: 'Fetch orders',
    steps,
    packages,
    digest: 'a'.repeat(64),
  });
  assert.equal(note.includes('and 3 more'), true);
  assert.equal(note.includes('and 2 more'), true);
  assert.equal(note.length <= 2000, true);
  const short = externalSkillMemoryNote({
    name: 'orders-skill',
    description: 'Fetch orders',
    steps: steps.slice(0, 2),
    packages: { sources: [], sbom: [], sbomDigest: null, mounts: [] },
    digest: 'a'.repeat(64),
  });
  assert.equal(short.includes('more'), false);
  assert.equal(short.includes('Dependencies:'), false);
  assert.equal(short.includes('step 1 action'), true);
});
