import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent as __agent, oak as __oak, skills as __skills } from '@agentix-e/operon-runtime';
import {
  createEnvironmentStore, createExternalSkillImport, deriveExternalSkillOntology,
  EXTERNAL_SKILL_IMPORT_STAGES, externalSkillMemoryNote, NODE_ERRORS,
} from '../dist/index.js';
import type { EnvironmentRunner, EnvironmentStore } from '../dist/index.js';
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

const freshEnvRoot = (): string => {
  const base = join(process.cwd(), 'node_modules', '.operon-env-tests');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'run-'));
};

const forceRemove = (target: string): void => {
  if (!existsSync(target)) return;
  const release = (path: string): void => {
    if (statSync(path).isDirectory()) {
      chmodSync(path, 0o755);
      for (const entry of readdirSync(path)) release(join(path, entry));
    }
  };
  release(target);
  rmSync(target, { recursive: true, force: true });
};

const nodeInstallRunner = (
  installed: ReadonlyArray<readonly [string, string]> = [['left-pad', '1.3.0']],
): EnvironmentRunner => (_command, options) => {
  for (const [name, version] of installed) {
    const dir = join(options.cwd, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
  }
  return { exitCode: 0, stdout: '', stderr: '', ok: true };
};

const pipInstallRunner = (
  packages: ReadonlyArray<{ name: string; version: string }>,
): EnvironmentRunner => (command, options) => {
  if (command[0] === 'python3' && command[1] === '-m' && command[2] === 'venv') {
    const venv = command[3] as string;
    mkdirSync(venv, { recursive: true });
    writeFileSync(join(venv, 'pyvenv.cfg'), 'home = /usr/bin\n');
    return { exitCode: 0, stdout: '', stderr: '', ok: true };
  }
  const reportIndex = command.indexOf('--report');
  if (reportIndex >= 0) {
    const reportPath = command[reportIndex + 1] as string;
    mkdirSync(join(reportPath, '..'), { recursive: true });
    writeFileSync(reportPath, JSON.stringify({
      install: packages.map((entry) => ({
        metadata: { name: entry.name, version: entry.version },
        download_info: { archive_info: { hashes: { sha256: 'b'.repeat(64) } } },
      })),
    }));
  }
  void options;
  return { exitCode: 0, stdout: '', stderr: '', ok: true };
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
  assert.throws(() => createExternalSkillImport({ wiki, environment: {} } as never),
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
    assert.deepEqual(result.packages, { sources: [], sbom: [], sbomDigest: null, environment: null });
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

test('declared requirements materialize into an immutable environment and land in the SBOM', async () => {
  const root = temp();
  const envRoot = freshEnvRoot();
  try {
    const dir = writeSkill(root, 'pip-skill', SKILL_OK, {
      'scripts/requirements.txt': 'requests==2.32.3\n',
    });
    const environment = createEnvironmentStore({
      root: envRoot, policy: { offline: true, timeoutMs: 30_000 },
      runner: pipInstallRunner([{ name: 'requests', version: '2.32.3' }]),
    });
    const wiki = new __skills.SkillWiki();
    const importer = createExternalSkillImport({ wiki, environment, memory: memoryRuntime() });
    const result = await importer.importSkill(input(dir, { offline: true }) as never);
    assert.equal(result.ok, true, String(result.detail));
    assert.deepEqual(result.packages?.sources, ['pip']);
    assert.equal(result.packages?.sbom.length, 1);
    assert.equal(result.packages?.sbom[0]!.name, 'requests');
    assert.equal(result.packages?.sbom[0]!.source, 'pip-report');
    assert.match(result.packages?.sbomDigest ?? '', /^[0-9a-f]{64}$/);
    assert.equal(result.packages?.environment?.layout, 'venv');
    assert.match(result.packages?.environment?.key ?? '', /^[0-9a-f]{64}$/);
    assert.equal(result.stages[9]!.detail, '2 step(s), 1 sbom entries');
    assert.equal(result.ontology?.records, 2);
  } finally {
    forceRemove(envRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('declared dependencies without an environment store refuse at install with a named code', async () => {
  const root = temp();
  const saved = process.env.OPERON_ENV_ROOT;
  try {
    delete process.env.OPERON_ENV_ROOT;
    const dir = writeSkill(root, 'pip-skill', SKILL_OK, {
      'scripts/requirements.txt': 'requests==2.32.3\n',
    });
    const importer = createExternalSkillImport({ wiki: new __skills.SkillWiki() });
    const result = await importer.importSkill(input(dir) as never);
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'install');
    assert.equal(result.code, NODE_ERRORS.CONFIG);
    assert.match(result.detail ?? '', /OPERON_ENV_ROOT/);
  } finally {
    if (saved === undefined) delete process.env.OPERON_ENV_ROOT;
    else process.env.OPERON_ENV_ROOT = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test('OPERON_ENV_ROOT supplies the environment store for declared dependencies', async () => {
  const root = temp();
  const envBase = freshEnvRoot();
  const saved = process.env.OPERON_ENV_ROOT;
  try {
    const dir = writeSkill(root, 'pip-skill', SKILL_OK, {
      'scripts/requirements.txt': 'requests==2.32.3\n',
    });
    const blocked = join(envBase, 'blocked');
    mkdirSync(blocked);
    writeFileSync(join(blocked, '.tmp'), 'not a directory\n');
    process.env.OPERON_ENV_ROOT = blocked;
    const blockedResult = await createExternalSkillImport({ wiki: new __skills.SkillWiki() })
      .importSkill(input(dir) as never);
    assert.equal(blockedResult.ok, false);
    assert.equal(blockedResult.stage, 'install');
    assert.equal(blockedResult.code, 'EEXIST');

    // An offline option is forwarded to the store created from OPERON_ENV_ROOT.
    process.env.OPERON_ENV_ROOT = join(tmpdir(), 'operon-env-root-inside-tmp');
    const offlineResult = await createExternalSkillImport({ wiki: new __skills.SkillWiki(), offline: true })
      .importSkill(input(dir) as never);
    assert.equal(offlineResult.ok, false);
    assert.equal(offlineResult.stage, 'install');
    assert.equal(offlineResult.code, NODE_ERRORS.PACKAGE_PLANE_INVALID);

    // An empty OPERON_ENV_ROOT counts as unset.
    process.env.OPERON_ENV_ROOT = '';
    const emptyResult = await createExternalSkillImport({ wiki: new __skills.SkillWiki() })
      .importSkill(input(dir) as never);
    assert.equal(emptyResult.ok, false);
    assert.equal(emptyResult.stage, 'install');
    assert.equal(emptyResult.code, NODE_ERRORS.CONFIG);
  } finally {
    if (saved === undefined) delete process.env.OPERON_ENV_ROOT;
    else process.env.OPERON_ENV_ROOT = saved;
    forceRemove(envBase);
    rmSync(root, { recursive: true, force: true });
  }
});

test('importer offline option forwards and resolutions without keys omit the environment', async () => {
  const root = temp();
  const envRoot = freshEnvRoot();
  try {
    const dir = writeSkill(root, 'pip-skill', SKILL_OK, {
      'scripts/requirements.txt': 'requests==2.32.3\n',
    });
    const commands: string[][] = [];
    const inner = pipInstallRunner([{ name: 'requests', version: '2.32.3' }]);
    const environment = createEnvironmentStore({
      root: envRoot,
      policy: { timeoutMs: 30_000 },
      runner: (command, options) => {
        commands.push([...command]);
        return inner(command, options);
      },
    });
    const importer = createExternalSkillImport({
      wiki: new __skills.SkillWiki(), environment, offline: true,
    });
    const result = await importer.importSkill(input(dir) as never);
    assert.equal(result.ok, true, String(result.detail));
    const install = commands.find((command) => command.includes('pip') && command.includes('install'));
    assert.equal(install?.includes('--no-index'), true);
    assert.equal(result.packages?.environment?.layout, 'venv');

    const keyless: EnvironmentStore = {
      ...createEnvironmentStore({ root: envRoot }),
      materialize: () => ({
        ok: true, code: null, key: null, root: null, layout: null, sbom: [], sbomDigest: 'sha256:keyless',
        steps: [], problems: [], digest: 'd',
      }),
    };
    const keylessResult = await createExternalSkillImport({ wiki: new __skills.SkillWiki(), environment: keyless })
      .importSkill(input(dir) as never);
    assert.equal(keylessResult.ok, true, String(keylessResult.detail));
    assert.deepEqual(keylessResult.packages, {
      sources: ['pip'], sbom: [], sbomDigest: 'sha256:keyless', environment: null,
    });

    const layoutless: EnvironmentStore = {
      ...createEnvironmentStore({ root: envRoot }),
      materialize: () => ({
        ok: true, code: null, key: 'k'.repeat(64), root: null, layout: null, sbom: [],
        sbomDigest: 'sha256:layoutless', steps: [], problems: [], digest: 'd',
      }),
    };
    const layoutlessResult = await createExternalSkillImport({ wiki: new __skills.SkillWiki(), environment: layoutless })
      .importSkill(input(dir) as never);
    assert.equal(layoutlessResult.ok, true, String(layoutlessResult.detail));
    assert.equal(layoutlessResult.packages?.environment, null);
  } finally {
    forceRemove(envRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('npm declarations contribute sbom entries to the packages record and memory note', async () => {
  const root = temp();
  const envRoot = freshEnvRoot();
  try {
    const dir = writeSkill(root, 'npm-skill', SKILL_OK, {
      'scripts/package.json': JSON.stringify({ name: 's', version: '1.0.0' }),
      'scripts/package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: { '': { name: 's' }, 'node_modules/left-pad': { version: '1.3.0' } },
      }),
    });
    const environment = createEnvironmentStore({
      root: envRoot, policy: { offline: true, timeoutMs: 30_000 }, runner: nodeInstallRunner(),
    });
    const notes: unknown[] = [];
    const wiki = new __skills.SkillWiki();
    const importer = createExternalSkillImport({
      wiki,
      environment,
      memory: { propose: (proposal: unknown) => { notes.push(proposal); return { ok: true, admitted: true, id: 'm-1' }; } },
    });
    const result = await importer.importSkill(input(dir) as never);
    assert.equal(result.ok, true, String(result.detail));
    assert.deepEqual(result.packages?.sources, ['npm']);
    assert.deepEqual(result.packages?.sbom.map((entry) => `${entry.name}@${entry.version}`), ['left-pad@1.3.0']);
    assert.equal(result.packages?.environment?.layout, 'node_modules');
    const proposal = notes[0] as { text: string; id: string; context: Record<string, unknown> };
    assert.equal(proposal.id, `external-skill:${result.digest!.slice(0, 16)}`);
    assert.equal(proposal.text.includes('left-pad@1.3.0'), true);
    assert.equal(proposal.text.includes('Fetch orders and report them'), true);
    assert.equal(proposal.context.digest, result.digest);
    assert.equal(proposal.context.manifest, result.manifestDigest);
  } finally {
    forceRemove(envRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('a package manager refusal stops at install and carries the projected digest', async () => {
  const root = temp();
  const envRoot = freshEnvRoot();
  try {
    const dir = writeSkill(root, 'npm-skill', SKILL_OK, {
      'scripts/package.json': JSON.stringify({ name: 's', version: '1.0.0' }),
      'scripts/package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: { '': { name: 's' }, 'node_modules/left-pad': { version: '1.3.0' } },
      }),
    });
    const failing = createEnvironmentStore({
      root: envRoot, policy: { offline: true, timeoutMs: 30_000 },
      runner: () => ({ exitCode: 5, stdout: '', stderr: 'npm refused', ok: false }),
    });
    const wiki = new __skills.SkillWiki();
    const importer = createExternalSkillImport({ wiki, environment: failing });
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

    // Retrying with a working store is safe because projection is content addressed.
    const good = createEnvironmentStore({
      root: envRoot, policy: { offline: true, timeoutMs: 30_000 }, runner: nodeInstallRunner(),
    });
    const retry = createExternalSkillImport({ wiki, environment: good });
    const second = await retry.importSkill(input(dir) as never);
    assert.equal(second.ok, true, String(second.detail));
    assert.equal(second.ok, true);
    assert.equal(wiki.list().length, 1);
  } finally {
    forceRemove(envRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('environment failures map their codes and string throws fall back to the plane input code', async () => {
  const root = temp();
  const envRoot = freshEnvRoot();
  try {
    const pipDir = writeSkill(root, 'pip-skill', SKILL_OK, { 'scripts/requirements.txt': 'requests==2.32.3\n' });
    const throwing = (error: unknown): EnvironmentStore => ({
      ...createEnvironmentStore({ root: envRoot }),
      materialize: () => { throw error; },
    });
    const coded = createExternalSkillImport({
      wiki: new __skills.SkillWiki(),
      environment: throwing(new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'bad environment')),
    });
    const codedResult = await coded.importSkill(input(pipDir) as never);
    assert.equal(codedResult.ok, false);
    assert.equal(codedResult.stage, 'install');
    assert.equal(codedResult.code, NODE_ERRORS.PACKAGE_PLANE_INVALID);
    assert.equal(codedResult.detail, 'bad environment');

    const raw = createExternalSkillImport({
      wiki: new __skills.SkillWiki(), environment: throwing('raw-environment-failure'),
    });
    const rawResult = await raw.importSkill(input(pipDir) as never);
    assert.equal(rawResult.stage, 'install');
    assert.equal(rawResult.code, NODE_ERRORS.PACKAGE_PLANE_INVALID);
    assert.equal(rawResult.detail, 'raw-environment-failure');

    const codeless: EnvironmentStore = {
      ...createEnvironmentStore({ root: envRoot }),
      materialize: () => ({
        ok: false, code: null, key: null, root: null, layout: null, sbom: [], sbomDigest: null,
        steps: [], problems: [], digest: 'd',
      }),
    };
    const codelessResult = await createExternalSkillImport({ wiki: new __skills.SkillWiki(), environment: codeless })
      .importSkill(input(pipDir) as never);
    assert.equal(codelessResult.stage, 'install');
    assert.equal(codelessResult.code, NODE_ERRORS.PACKAGE_RESOLVE);
    assert.equal(codelessResult.detail, 'package resolution failed');

    const silent: EnvironmentStore = {
      ...createEnvironmentStore({ root: envRoot }),
      materialize: () => ({
        ok: false, code: null, key: null, root: null, layout: null, sbom: [], sbomDigest: null,
        steps: [], problems: ['broken mirror'], digest: 'd',
      }),
    };
    const silentResult = await createExternalSkillImport({ wiki: new __skills.SkillWiki(), environment: silent })
      .importSkill(input(pipDir) as never);
    assert.equal(silentResult.stage, 'install');
    assert.equal(silentResult.code, NODE_ERRORS.PACKAGE_RESOLVE);
    assert.equal(silentResult.detail, 'broken mirror');
  } finally {
    forceRemove(envRoot);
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
      assert.deepEqual(result.packages, { sources: [], sbom: [], sbomDigest: null, environment: null });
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

test('PEP 723 scripts forward their inline dependencies to materialization', async () => {
  const root = temp();
  const envRoot = freshEnvRoot();
  try {
    const dir = writeSkill(root, 'pep-skill', SKILL_OK, {
      'scripts/tool.py': '# /// script\n# requires-python = ">=3.11"\n# dependencies = ["rich==13.7.0"]\n# ///\nprint(1)\n',
    });
    const captured: unknown[] = [];
    const environment: EnvironmentStore = {
      ...createEnvironmentStore({ root: envRoot }),
      materialize: (materializeInput) => {
        captured.push(materializeInput);
        return {
          ok: true, code: null, key: null, root: null, layout: null, sbom: [], sbomDigest: null,
          steps: [], problems: [], digest: 'd',
        };
      },
    };
    const result = await createExternalSkillImport({ wiki: new __skills.SkillWiki(), environment })
      .importSkill(input(dir) as never);
    assert.equal(result.ok, true, String(result.detail));
    assert.deepEqual((captured[0] as { pep723: unknown }).pep723, [
      { script: 'tool.py', dependencies: ['rich==13.7.0'] },
    ]);
    assert.equal(result.packages?.environment, null);
  } finally {
    forceRemove(envRoot);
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
    sources: ['npm'],
    sbom: Array.from({ length: 14 }, (_, index) => ({
      ecosystem: 'node' as const, name: `pkg-${String(index)}`, version: '1.0.0',
      source: 'lock' as const, digest: 'd',
    })),
    sbomDigest: 'x',
    environment: null,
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
    packages: { sources: [], sbom: [], sbomDigest: null, environment: null },
    digest: 'a'.repeat(64),
  });
  assert.equal(short.includes('more'), false);
  assert.equal(short.includes('Dependencies:'), false);
  assert.equal(short.includes('step 1 action'), true);
});
