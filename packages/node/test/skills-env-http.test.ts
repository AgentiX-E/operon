import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  NODE_ERRORS, NODE_SKILLS_PATHS, NodeError, createEnvironmentStore, createNodeServer,
  createNodeSkillsPlane, createNodeSkillsPlaneFromEnv, createNodeStorage,
} from '../dist/index.js';
import type { EnvironmentRunner, NodeHttpServer } from '../dist/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(HERE, '..', 'bin', 'operon-node');

const NPM_LOCK = JSON.stringify({
  name: 'fixture',
  lockfileVersion: 3,
  packages: {
    '': { name: 'fixture', version: '1.0.0' },
    'node_modules/left-pad': { version: '1.3.0', integrity: 'sha512-left' },
  },
});

const baseDir = (): string => join(process.cwd(), 'node_modules', '.operon-skills-env-tests');
const freshDir = (prefix: string): string => {
  mkdirSync(baseDir(), { recursive: true });
  return mkdtempSync(join(baseDir(), prefix));
};
const forceRemove = (target: string): void => {
  if (!existsSync(target)) return;
  const release = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      chmodSync(path, 0o755);
      for (const entry of readdirSync(path)) release(join(path, entry));
    }
  };
  release(target);
  rmSync(target, { recursive: true, force: true });
};
const skillFixture = (root: string, name: string, files: Record<string, string>): string => {
  const skillDir = join(root, name);
  const scriptsDir = join(skillDir, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    const target = join(scriptsDir, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, text);
  }
  return skillDir;
};
const npmFixture = (root: string, name: string): string => skillFixture(root, name, {
  'package.json': '{"name":"fixture","version":"1.0.0"}',
  'package-lock.json': NPM_LOCK,
});
const nodeRunner = (seen: string[][] = []): EnvironmentRunner => (command, options) => {
  seen.push([...command]);
  const dir = join(options.cwd, 'node_modules', 'left-pad');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'left-pad', version: '1.3.0' }));
  mkdirSync(join(options.cwd, 'node_modules', '.bin'), { recursive: true });
  return { exitCode: 0, stdout: '', stderr: '', ok: true };
};
const failingRunner: EnvironmentRunner = () => ({ exitCode: 1, stdout: '', stderr: 'install refused', ok: false });
const codeIs = (code: string) => (error: unknown): boolean =>
  error instanceof NodeError && error.code === code && error.message.length > 0;
const messageIncludes = (needle: string) => (error: unknown): boolean =>
  error instanceof NodeError && error.message.includes(needle);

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

test('skills plane environment methods materialize, verify and collect environments', () => {
  const root = freshDir('plane-');
  const envRoot = join(root, 'envs');
  const skillsRoot = realpathSync(root);
  try {
    const skillDir = npmFixture(root, 'petstore');
    const plainDir = skillFixture(root, 'plain', { 'notes.txt': 'just notes\n' });
    const seen: string[][] = [];
    const store = createEnvironmentStore({ root: envRoot, runner: nodeRunner(seen), platform: { os: 'linux', arch: 'x64' } });
    const wiki = new __skills.SkillWiki();
    const plane = createNodeSkillsPlane({ wiki, environment: store, skillsRoot });

    const first = plane.materializeEnvironment({ skillDir });
    assert.equal(first.ok, true);
    assert.match(String(first.key), /^[0-9a-f]{64}$/);
    const spawns = seen.length;
    assert.equal(spawns > 0, true);
    const again = plane.materializeEnvironment({ skillDir });
    assert.equal(again.key, first.key);
    assert.equal(seen.length, spawns);
    assert.deepEqual([...again.steps], []);

    const explicitDigest = plane.materializeEnvironment({ skillDir, skillDigest: 'pinned-digest' });
    assert.equal(explicitDigest.ok, true);
    assert.notEqual(explicitDigest.key, first.key);

    const empty = plane.materializeEnvironment({ skillDir: plainDir });
    assert.equal(empty.ok, true);
    assert.equal(empty.key, null);
    assert.equal(empty.layout, null);
    assert.equal(empty.code, null);

    const verified = plane.verifyEnvironment({ key: first.key });
    assert.equal(verified.ok, true);
    assert.equal(verified.key, first.key);
    assert.deepEqual([...verified.failures], []);

    const bogus = plane.verifyEnvironment({ key: 'b'.repeat(64) });
    assert.equal(bogus.ok, false);
    assert.equal(bogus.failures.length, 1);

    const failed = createNodeSkillsPlane({
      wiki,
      environment: createEnvironmentStore({ root: join(root, 'broken-envs'), runner: failingRunner }),
      skillsRoot,
    });
    assert.throws(
      () => failed.materializeEnvironment({ skillDir }),
      (error: unknown) => error instanceof NodeError && error.code === NODE_ERRORS.SKILLS_FAILED
        && error.message.includes(NODE_ERRORS.PACKAGE_RESOLVE),
    );

    const explicitKey = String(explicitDigest.key);
    const collected = plane.gcEnvironments({ keep: [explicitKey], graceMs: 0 });
    assert.deepEqual([...collected.kept], [explicitKey]);
    assert.equal(collected.removed.includes(String(first.key)), true);
    const remaining = plane.gcEnvironments({});
    assert.deepEqual([...remaining.removed], [explicitKey]);
    assert.deepEqual([...remaining.kept], []);
  } finally {
    forceRemove(root);
  }
});

test('skills plane environment methods validate options, inputs and the skills root', () => {
  const root = freshDir('inputs-');
  try {
    const wiki = new __skills.SkillWiki();
    for (const environment of [{}, { materialize: () => {} }, { materialize: () => {}, verify: () => {} }]) {
      assert.throws(
        () => createNodeSkillsPlane({ wiki, environment } as never),
        codeIs(NODE_ERRORS.SKILLS_INPUT),
      );
    }
    for (const skillsRoot of ['relative/path', '', 5]) {
      assert.throws(
        () => createNodeSkillsPlane({ wiki, skillsRoot } as never),
        codeIs(NODE_ERRORS.SKILLS_INPUT),
      );
    }
    const bare = createNodeSkillsPlane({ wiki });
    for (const call of [
      () => bare.materializeEnvironment({ skillDir: root }),
      () => bare.verifyEnvironment({ key: 'a'.repeat(64) }),
      () => bare.gcEnvironments({}),
    ]) {
      assert.throws(call, (error: unknown) => error instanceof NodeError
        && error.code === NODE_ERRORS.CONFIG
        && error.message === 'OPERON_ENV_ROOT is required for environment operations');
    }

    const store = createEnvironmentStore({ root: join(root, 'envs'), runner: nodeRunner() });
    const plane = createNodeSkillsPlane({ wiki, environment: store, skillsRoot: join(root, 'skills') });
    mkdirSync(join(root, 'skills'), { recursive: true });
    const outside = npmFixture(root, 'outside');
    for (const bad of [
      null,
      [],
      {},
      { skillDir: 5 },
      { skillDir: '' },
      { skillDir: outside, extra: true },
      { skillDir: outside, offline: 'yes' },
      { skillDir: outside, skillDigest: '' },
    ]) {
      assert.throws(() => plane.materializeEnvironment(bad), codeIs(NODE_ERRORS.SKILLS_INPUT), JSON.stringify(bad));
    }
    assert.throws(
      () => plane.materializeEnvironment({ skillDir: outside }),
      (error: unknown) => error instanceof NodeError && error.code === NODE_ERRORS.SKILLS_INPUT
        && error.message === 'skillDir is outside skillsRoot',
    );
    assert.throws(
      () => plane.materializeEnvironment({ skillDir: join(root, 'skills', 'missing') }),
      (error: unknown) => error instanceof NodeError && error.code === NODE_ERRORS.SKILLS_FAILED
        && error.message.includes(NODE_ERRORS.PACKAGE_PLANE_INVALID),
    );
    for (const bad of [null, [], {}, { key: 5 }, { key: '' }, { key: 'a'.repeat(64), extra: 1 }]) {
      assert.throws(() => plane.verifyEnvironment(bad), codeIs(NODE_ERRORS.SKILLS_INPUT), JSON.stringify(bad));
    }
    for (const bad of [
      null, [], { keep: 'key' }, { keep: [5] }, { graceMs: -1 }, { graceMs: 'soon' },
      { keep: [], extra: true },
    ]) {
      assert.throws(() => plane.gcEnvironments(bad), codeIs(NODE_ERRORS.SKILLS_INPUT), JSON.stringify(bad));
    }
    const inaccessible = createNodeSkillsPlane({ wiki, environment: store, skillsRoot: join(root, 'absent') });
    assert.throws(
      () => inaccessible.materializeEnvironment({ skillDir: outside }),
      (error: unknown) => error instanceof NodeError && error.code === NODE_ERRORS.SKILLS_INPUT
        && error.message === 'skillsRoot is not accessible',
    );
    const unrooted = createNodeSkillsPlane({ wiki, environment: store });
    const materialized = unrooted.materializeEnvironment({
      skillDir: skillFixture(root, 'free', { 'notes.txt': 'free\n' }),
    });
    assert.equal(materialized.ok, true);
    assert.equal(materialized.key, null);

    const captured: unknown[] = [];
    const stubEnvironment = {
      materialize: (request: unknown) => {
        captured.push(request);
        return {
          ok: true, code: null, key: null, root: null, layout: null,
          sbom: [], sbomDigest: null, steps: [], problems: [], digest: 'd',
        };
      },
      verify: () => { throw Object.assign(new Error('env offline'), { code: NODE_ERRORS.CONFIG }); },
      gc: () => { throw new NodeError(NODE_ERRORS.CONFIG, 'gc disabled'); },
    };
    const stubPlane = createNodeSkillsPlane({ wiki, environment: stubEnvironment });
    const pepDir = skillFixture(root, 'pep', {
      'run.py': '# /// script\n# dependencies = ["requests==2.31.0"]\n# ///\nprint(1)\n',
    });
    assert.equal(stubPlane.materializeEnvironment({ skillDir: pepDir }).ok, true);
    assert.deepEqual(
      (captured[0] as { pep723: unknown }).pep723,
      [{ script: 'run.py', dependencies: ['requests==2.31.0'] }],
    );
    assert.throws(
      () => stubPlane.verifyEnvironment({ key: 'a'.repeat(64) }),
      (error: unknown) => error instanceof NodeError && error.code === NODE_ERRORS.CONFIG
        && error.message === 'env offline',
    );
    assert.throws(
      () => stubPlane.gcEnvironments({}),
      (error: unknown) => error instanceof NodeError && error.code === NODE_ERRORS.CONFIG
        && error.message === 'gc disabled',
    );
  } finally {
    forceRemove(root);
  }
});

test('createNodeSkillsPlaneFromEnv wires the environment store and validates package variables', () => {
  const root = freshDir('fromenv-');
  try {
    const envRoot = join(root, 'envs');
    const skillsRoot = join(root, 'skills');
    mkdirSync(skillsRoot, { recursive: true });
    const plainDir = skillFixture(skillsRoot, 'plain', { 'notes.txt': 'notes\n' });
    const plane = createNodeSkillsPlaneFromEnv({
      OPERON_ENV_ROOT: envRoot,
      OPERON_SKILLS_ROOT: skillsRoot,
      OPERON_PKG_POLICY: 'compat',
      OPERON_PKG_OFFLINE: '1',
      OPERON_PKG_WHEELHOUSE: join(root, 'wheels'),
      OPERON_PKG_CONDA_CHANNELS: 'conda-forge, bioconda',
      OPERON_PKG_CONDA_BACKEND: 'mamba',
      OPERON_PKG_TIMEOUT_MS: '1000',
    });
    const materialized = plane.materializeEnvironment({ skillDir: plainDir });
    assert.equal(materialized.ok, true);
    assert.equal(materialized.key, null);
    assert.throws(
      () => plane.materializeEnvironment({ skillDir: join(root, 'outside') }),
      messageIncludes('skillDir is outside skillsRoot'),
    );

    const cases: Array<Record<string, string>> = [
      { OPERON_ENV_ROOT: 'relative/envs' },
      { OPERON_SKILLS_ROOT: 'relative/skills' },
      { OPERON_PKG_POLICY: 'loose' },
      { OPERON_PKG_OFFLINE: 'maybe' },
      { OPERON_PKG_WHEELHOUSE: 'relative/wheels' },
      { OPERON_PKG_CONDA_CHANNELS: 'Bad Channel' },
      { OPERON_PKG_CONDA_CHANNELS: ' , ' },
      { OPERON_PKG_CONDA_BACKEND: 'pixi' },
      { OPERON_PKG_TIMEOUT_MS: '0' },
      { OPERON_PKG_TIMEOUT_MS: 'soon' },
    ];
    for (const env of cases) {
      assert.throws(
        () => createNodeSkillsPlaneFromEnv(env),
        codeIs(NODE_ERRORS.CONFIG),
        JSON.stringify(env),
      );
    }
    const injectedStore = createEnvironmentStore({ root: join(root, 'injected-envs') });
    const injected = createNodeSkillsPlaneFromEnv(
      { OPERON_ENV_ROOT: envRoot, OPERON_SKILLS_ROOT: skillsRoot },
      { environment: injectedStore },
    );
    assert.equal(injected.materializeEnvironment({ skillDir: plainDir }).ok, true);
  } finally {
    forceRemove(root);
  }
});

test('environment HTTP routes materialize, verify and collect over a wired plane', async () => {
  const root = freshDir('http-');
  const envRoot = join(root, 'envs');
  const skillsRoot = realpathSync(root);
  try {
    const skillDir = npmFixture(root, 'petstore');
    const seen: string[][] = [];
    const store = createEnvironmentStore({ root: envRoot, runner: nodeRunner(seen), platform: { os: 'linux', arch: 'x64' } });
    const skills = createNodeSkillsPlane({ wiki: new __skills.SkillWiki(), environment: store, skillsRoot });
    await withServer({ skills }, async (base) => {
      const materialized = await post(`${base}${NODE_SKILLS_PATHS.envMaterialize}`, { skillDir });
      assert.equal(materialized.status, 200);
      assert.equal(materialized.json.ok, true);
      assert.equal(materialized.json.result.ok, true);
      const key = String(materialized.json.result.key);
      assert.match(key, /^[0-9a-f]{64}$/);

      const verified = await post(`${base}${NODE_SKILLS_PATHS.envVerify}`, { key });
      assert.equal(verified.status, 200);
      assert.equal(verified.json.result.ok, true);
      assert.equal(verified.json.result.key, key);
      assert.deepEqual(verified.json.result.failures, []);

      const collected = await post(`${base}${NODE_SKILLS_PATHS.envGc}`, { keep: [key], graceMs: 0 });
      assert.equal(collected.status, 200);
      assert.deepEqual(collected.json.result.kept, [key]);
      assert.deepEqual(collected.json.result.removed, []);
    });
  } finally {
    forceRemove(root);
  }
});

test('environment HTTP routes map missing wiring, bounds, bad bodies and store failures', async () => {
  const root = freshDir('http-errors-');
  const envRoot = join(root, 'envs');
  try {
    const skillsRoot = join(root, 'skills');
    mkdirSync(skillsRoot, { recursive: true });
    const inside = npmFixture(skillsRoot, 'inside');
    const outside = npmFixture(root, 'outside');
    const store = createEnvironmentStore({ root: envRoot, runner: nodeRunner(), platform: { os: 'linux', arch: 'x64' } });
    const unwired = createNodeSkillsPlane({ wiki: new __skills.SkillWiki(), skillsRoot: realpathSync(root) });
    await withServer({ skills: unwired }, async (base) => {
      for (const [path, body] of [
        [NODE_SKILLS_PATHS.envMaterialize, { skillDir: inside }],
        [NODE_SKILLS_PATHS.envVerify, { key: 'a'.repeat(64) }],
        [NODE_SKILLS_PATHS.envGc, {}],
      ] as const) {
        const response = await post(`${base}${path}`, body);
        assert.equal(response.status, 501, path);
        assert.equal(response.json.code, NODE_ERRORS.CONFIG);
        assert.equal(response.json.message, 'OPERON_ENV_ROOT is required for environment operations');
        const wrong = await get(`${base}${path}?q=x`);
        assert.equal(wrong.status, 405, path);
        assert.equal(wrong.json.code, NODE_ERRORS.METHOD_NOT_ALLOWED);
      }
    });

    const skills = createNodeSkillsPlane({ wiki: new __skills.SkillWiki(), environment: store, skillsRoot: realpathSync(skillsRoot) });
    await withServer({ skills }, async (base) => {
      const outsideResponse = await post(`${base}${NODE_SKILLS_PATHS.envMaterialize}`, { skillDir: outside });
      assert.equal(outsideResponse.status, 400);
      assert.equal(outsideResponse.json.code, NODE_ERRORS.SKILLS_INPUT);
      assert.equal(outsideResponse.json.message, 'skillDir is outside skillsRoot');

      const badJson = await post(`${base}${NODE_SKILLS_PATHS.envMaterialize}`, '{nope', true);
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json.code, NODE_ERRORS.SKILLS_INPUT);

      const unknown = await post(`${base}${NODE_SKILLS_PATHS.envMaterialize}`, { skillDir: inside, extra: 1 });
      assert.equal(unknown.status, 400);
      assert.equal(unknown.json.code, NODE_ERRORS.SKILLS_INPUT);

      const badVerify = await post(`${base}${NODE_SKILLS_PATHS.envVerify}`, { key: 5 });
      assert.equal(badVerify.status, 400);
      assert.equal(badVerify.json.code, NODE_ERRORS.SKILLS_INPUT);

      const badGc = await post(`${base}${NODE_SKILLS_PATHS.envGc}`, { graceMs: -5 });
      assert.equal(badGc.status, 400);
      assert.equal(badGc.json.code, NODE_ERRORS.SKILLS_INPUT);

      const materialized = await post(`${base}${NODE_SKILLS_PATHS.envMaterialize}`, { skillDir: inside });
      assert.equal(materialized.status, 200);
      const key = String(materialized.json.result.key);
      const envDir = join(envRoot, key);
      chmodSync(envDir, 0o755);
      chmodSync(join(envDir, 'manifest.json'), 0o644);
      rmSync(join(envDir, 'manifest.json'), { force: true });
      const tampered = await post(`${base}${NODE_SKILLS_PATHS.envVerify}`, { key });
      assert.equal(tampered.status, 200);
      assert.equal(tampered.json.ok, true);
      assert.equal(tampered.json.result.ok, false);
      assert.equal(tampered.json.result.failures.length > 0, true);
    });

    const busy = {
      materialize: () => ({
        ok: false, code: NODE_ERRORS.ENV_BUSY, key: 'c'.repeat(64), root: null, layout: null,
        sbom: [], sbomDigest: null, steps: [], problems: ['environment is being materialized'], digest: 'd',
      }),
      verify: () => { throw new NodeError(NODE_ERRORS.ENV_TAMPERED, 'verify exploded'); },
      gc: () => ({ removed: [], kept: [] }),
    };
    const failing = createNodeSkillsPlane({
      wiki: new __skills.SkillWiki(), environment: busy, skillsRoot: realpathSync(skillsRoot),
    });
    await withServer({ skills: failing }, async (base) => {
      const busyResponse = await post(`${base}${NODE_SKILLS_PATHS.envMaterialize}`, { skillDir: inside });
      assert.equal(busyResponse.status, 502);
      assert.equal(busyResponse.json.code, NODE_ERRORS.SKILLS_FAILED);
      assert.equal(busyResponse.json.message, `${NODE_ERRORS.ENV_BUSY}: environment is being materialized`);

      const verifyResponse = await post(`${base}${NODE_SKILLS_PATHS.envVerify}`, { key: 'a'.repeat(64) });
      assert.equal(verifyResponse.status, 502);
      assert.equal(verifyResponse.json.code, NODE_ERRORS.SKILLS_FAILED);
      assert.equal(
        verifyResponse.json.message,
        `${NODE_ERRORS.ENV_TAMPERED}: verify exploded`,
      );
    });
  } finally {
    forceRemove(root);
  }
});

test('operon-node job mode executes the three environment operations', () => {
  const root = freshDir('jobs-');
  try {
    const envRoot = join(root, 'envs');
    const skillsRoot = join(root, 'skills');
    mkdirSync(skillsRoot, { recursive: true });
    const plainDir = skillFixture(skillsRoot, 'plain', { 'notes.txt': 'notes\n' });
    const outside = skillFixture(root, 'outside', { 'notes.txt': 'outside\n' });
    const baseEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith('OPERON_')) baseEnv[key] = value;
    }
    const run = (input: unknown, env: Record<string, string>) => {
      const result = spawnSync(process.execPath, [BIN], {
        input: JSON.stringify(input),
        encoding: 'utf8',
        env: { ...baseEnv, ...env },
      });
      const text = result.stdout.trim();
      return {
        status: result.status,
        json: text.length > 0 ? JSON.parse(text) as Record<string, any> : null,
      };
    };
    const wired = {
      OPERON_ENV_ROOT: envRoot,
      OPERON_SKILLS_ROOT: realpathSync(skillsRoot),
      OPERON_SKILLS_OFFLINE: '1',
      OPERON_PKG_OFFLINE: '1',
    };
    const materialized = run({ op: 'skills-env-materialize', skillDir: plainDir }, wired);
    assert.equal(materialized.status, 0);
    assert.equal(materialized.json!.ok, true);
    assert.equal(materialized.json!.result.ok, true);

    const verified = run({ op: 'skills-env-verify', key: 'b'.repeat(64) }, wired);
    assert.equal(verified.status, 0);
    assert.equal(verified.json!.result.ok, false);

    const collected = run({ op: 'skills-env-gc', keep: [] }, wired);
    assert.equal(collected.status, 0);
    assert.deepEqual(collected.json!.result.removed, []);
    assert.deepEqual(collected.json!.result.kept, []);

    const refused = run({ op: 'skills-env-materialize', skillDir: outside }, wired);
    assert.equal(refused.status, 1);
    assert.equal(refused.json!.code, NODE_ERRORS.SKILLS_INPUT);
    assert.equal(refused.json!.message, 'skillDir is outside skillsRoot');

    const missingRoot = run({ op: 'skills-env-materialize', skillDir: plainDir }, { OPERON_SKILLS_OFFLINE: '1' });
    assert.equal(missingRoot.status, 1);
    assert.equal(missingRoot.json!.code, NODE_ERRORS.CONFIG);
    assert.equal(missingRoot.json!.message, 'OPERON_ENV_ROOT is required for environment operations');
  } finally {
    forceRemove(root);
  }
});

test('operon-node --serve wires the environment routes and exits 2 on invalid package configuration', async () => {
  const root = freshDir('serve-');
  try {
    const envRoot = join(root, 'envs');
    const skillsRoot = join(root, 'skills');
    mkdirSync(skillsRoot, { recursive: true });
    const plainDir = skillFixture(skillsRoot, 'plain', { 'notes.txt': 'notes\n' });
    const baseEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith('OPERON_')) baseEnv[key] = value;
    }
    const invalid = spawnSync(process.execPath, [BIN, '--serve', '--port', '0'], {
      encoding: 'utf8',
      env: { ...baseEnv, OPERON_SKILLS_ROOT: 'relative/skills' },
    });
    assert.equal(invalid.status, 2);
    const invalidJson = JSON.parse(invalid.stdout.trim()) as Record<string, any>;
    assert.equal(invalidJson.code, NODE_ERRORS.CONFIG);

    const child = spawn(process.execPath, [BIN, '--serve', '--port', '0', '--host', '127.0.0.1'], {
      env: {
        ...baseEnv,
        OPERON_SKILLS_OFFLINE: '1',
        OPERON_ENV_ROOT: envRoot,
        OPERON_SKILLS_ROOT: realpathSync(root),
      },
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
      const materialized = await post(`${address}${NODE_SKILLS_PATHS.envMaterialize}`, { skillDir: plainDir });
      assert.equal(materialized.status, 200);
      assert.equal(materialized.json.result.ok, true);

      const collected = await post(`${address}${NODE_SKILLS_PATHS.envGc}`, {});
      assert.equal(collected.status, 200);
      assert.deepEqual(collected.json.result.removed, []);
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
  } finally {
    forceRemove(root);
  }
});
