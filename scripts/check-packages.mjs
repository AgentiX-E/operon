#!/usr/bin/env node
// Release-readiness gate for every public Operon package (no publish step).
//
// Verifies that each packages/* manifest carries the metadata npm needs for a
// consumable release: a matching name/version (equal to the workspace root), MIT
// license, English README and LICENSE file, ESM type, files whitelist with
// dist, main/types pointing at the declared "." export, every export target
// present in dist, a public publishConfig, keywords and a repository directory
// that matches the package folder. It then asks npm for the exact tarball file
// list (`npm pack --dry-run --json`) and asserts the published artifact carries
// manifest/README/LICENSE and every declared entry point while carrying no
// source or test files. It never runs npm publish.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = path.join(ROOT, 'packages');
const failures = [];
let packedCount = 0;

function fail(pkg, message) {
  failures.push(`${pkg}: ${message}`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// The file list npm would put in the tarball, read from a dry run. Scripts are
// ignored so packing can never trigger a build or a lifecycle script.
function packedFiles(pkgDir) {
  const cwd = pkgDir;
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const raw = execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
  });
  const parsed = JSON.parse(raw);
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed ?? {})[0];
  const files = entry?.files;
  if (!Array.isArray(files)) throw new Error('npm pack --dry-run returned no file list');
  return files.map((file) => String(file.path));
}

const ALLOWED_PACK_PREFIXES = ['dist/', 'bin/'];
const ALLOWED_PACK_FILES = new Set(['package.json', 'README.md', 'LICENSE']);

const rootPkg = readJson(path.join(ROOT, 'package.json'));
const expectedVersion = rootPkg.version ?? null;
const dirs = fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

for (const dir of dirs) {
  const pkgDir = path.join(PACKAGES_DIR, dir);
  const manifestPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(manifestPath)) continue;
  const pkg = readJson(manifestPath);
  const name = pkg.name ?? dir;
  if (typeof pkg.name !== 'string' || !pkg.name.startsWith('@agentix-e/operon-')) {
    fail(name, 'name must be in the @agentix-e/operon-* scope');
  }
  if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(pkg.version)) {
    fail(name, 'version must be a semver string');
  }
  if (expectedVersion !== null && pkg.version !== expectedVersion) {
    fail(name, `version ${pkg.version} differs from root ${expectedVersion}`);
  }
  if (pkg.private === true) fail(name, 'public package must not be private');
  if (pkg.license !== 'MIT') fail(name, 'license must be MIT');
  if (pkg.type !== 'module') fail(name, 'type must be module');
  if (pkg.publishConfig?.access !== 'public') fail(name, 'publishConfig.access must be public');
  if (pkg.repository?.directory !== `packages/${dir}`) {
    fail(name, `repository.directory must be packages/${dir}`);
  }
  if (!Array.isArray(pkg.keywords) || pkg.keywords.length === 0
    || pkg.keywords.some((word) => typeof word !== 'string' || word.trim() === '')) {
    fail(name, 'keywords must be a non-empty list of strings');
  }
  if (typeof pkg.description !== 'string' || pkg.description.trim() === '') {
    fail(name, 'description is required');
  }
  if (typeof pkg.engines?.node !== 'string') fail(name, 'engines.node is required');
  for (const field of ['README.md', 'LICENSE']) {
    if (!fs.existsSync(path.join(pkgDir, field))) fail(name, `${field} is missing`);
  }
  if (!Array.isArray(pkg.files) || !pkg.files.includes('dist')) {
    fail(name, 'files must whitelist dist');
  }
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [dep, range] of Object.entries(pkg[field] ?? {})) {
      if (typeof range !== 'string') {
        fail(name, `${field}.${dep} must be a string`);
        continue;
      }
      if (/^(workspace|file|link|portal):/.test(range)) {
        fail(name, `${field}.${dep} uses a local protocol (${range}) that cannot publish`);
      }
      if (dep.startsWith('@agentix-e/operon-') && expectedVersion !== null && range !== expectedVersion) {
        fail(name, `${field}.${dep} must pin ${expectedVersion}`);
      }
    }
  }
  const exportsMap = pkg.exports;
  if (exportsMap === null || typeof exportsMap !== 'object') {
    fail(name, 'exports map is required');
    continue;
  }
  const dot = exportsMap['.'];
  if (dot === null || typeof dot !== 'object' || typeof dot.types !== 'string' || typeof dot.default !== 'string') {
    fail(name, 'exports["."] must declare types and default');
  } else {
    if (pkg.main !== dot.default) fail(name, 'main must match exports["."].default');
    if (pkg.types !== dot.types) fail(name, 'types must match exports["."].types');
  }
  for (const [subpath, target] of Object.entries(exportsMap)) {
    const record = typeof target === 'string' ? { default: target } : target;
    for (const key of ['types', 'default']) {
      const rel = record?.[key];
      if (typeof rel !== 'string') {
        fail(name, `exports["${subpath}"].${key} must be a string`);
        continue;
      }
      const targetPath = path.join(pkgDir, rel);
      if (!fs.existsSync(targetPath)) {
        fail(name, `exports["${subpath}"].${key} target ${rel} is not built`);
      }
    }
  }
  if (pkg.bin !== undefined) {
    for (const [binName, rel] of Object.entries(pkg.bin)) {
      const binPath = path.join(pkgDir, rel);
      if (!fs.existsSync(binPath)) {
        fail(name, `bin ${binName} target ${rel} is missing`);
        continue;
      }
      const mode = fs.statSync(binPath).mode;
      if ((mode & 0o111) === 0) fail(name, `bin ${binName} target ${rel} is not executable`);
      if (!fs.readFileSync(binPath, 'utf8').startsWith('#!/usr/bin/env node')) {
        fail(name, `bin ${binName} target ${rel} lacks a node shebang`);
      }
    }
  }
  let packed;
  try {
    packed = packedFiles(pkgDir);
  } catch (error) {
    fail(name, `npm pack --dry-run failed: ${error instanceof Error ? error.message.trim() : String(error)}`);
    continue;
  }
  const packedSet = new Set(packed);
  for (const required of ALLOWED_PACK_FILES) {
    if (!packedSet.has(required)) fail(name, `packed tarball is missing ${required}`);
  }
  for (const [subpath, target] of Object.entries(exportsMap)) {
    const record = typeof target === 'string' ? { default: target } : target;
    for (const key of ['types', 'default']) {
      const rel = typeof record?.[key] === 'string' ? record[key].replace(/^\.\//, '') : null;
      if (rel !== null && !packedSet.has(rel)) {
        fail(name, `packed tarball is missing exports["${subpath}"].${key} (${rel})`);
      }
    }
  }
  for (const [binName, rel] of Object.entries(pkg.bin ?? {})) {
    const packedBin = String(rel).replace(/^\.\//, '');
    if (!packedSet.has(packedBin)) fail(name, `packed tarball is missing bin ${binName} (${packedBin})`);
  }
  for (const file of packed) {
    if (path.posix.basename(file).startsWith('.')) {
      fail(name, `packed tarball carries hidden build metadata: ${file}`);
      continue;
    }
    const allowed = ALLOWED_PACK_FILES.has(file)
      || ALLOWED_PACK_PREFIXES.some((prefix) => file.startsWith(prefix));
    if (!allowed) fail(name, `packed tarball carries a file outside the whitelist: ${file}`);
  }
  packedCount += 1;
}

if (failures.length > 0) {
  process.stderr.write(`${failures.join('\n')}\n`);
  process.exit(1);
}
process.stdout.write(`package metadata OK: ${dirs.length} public packages are release-ready, ${packedCount} packed file lists audited (no publish performed)\n`);
