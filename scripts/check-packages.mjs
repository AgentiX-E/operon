#!/usr/bin/env node
// Release-readiness gate for every public Operon package (no publish step).
//
// Verifies that each packages/* manifest carries the metadata npm needs for a
// consumable release: a matching name/version, MIT license, English README and
// LICENSE file, ESM type, files whitelist with dist, main/types pointing at the
// declared "." export and every export target present in dist. It never runs
// npm publish; it only reads package metadata and built output.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = path.join(ROOT, 'packages');
const failures = [];

function fail(pkg, message) {
  failures.push(`${pkg}: ${message}`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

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
    }
  }
}

if (failures.length > 0) {
  process.stderr.write(`${failures.join('\n')}\n`);
  process.exit(1);
}
process.stdout.write(`package metadata OK: ${dirs.length} public packages are release-ready (no publish performed)\n`);
