#!/usr/bin/env node
// Package release smoke gate.
//
// For every workspace package: verify license/repository metadata, that the
// declared main/types/exports and bin targets exist and bins are executable,
// that `npm pack` ships source, declarations, LICENSE and bin files without
// tests, then extract every tarball into an isolated node_modules tree and
// import the package by name. Runs offline: nothing is published or installed
// from a registry.

import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = join(root, 'packages');
const failures = [];
const fail = (message) => failures.push(message);
const failOn = (pkg, message) => fail(`packages/${pkg}: ${message}`);
const strip = (path) => String(path).replace(/^\.\//, '');
const REPOSITORY_URL = 'git+https://github.com/AgentiX-E/operon.git';

const names = readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const scratch = mkdtempSync(join(tmpdir(), 'operon-pack-'));
const modulesRoot = join(scratch, 'node_modules');
const packed = [];

try {
  for (const pkg of names) {
    const dir = join(packagesDir, pkg);
    const manifestPath = join(dir, 'package.json');
    if (!existsSync(manifestPath)) {
      failOn(pkg, 'missing package.json');
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      failOn(pkg, 'package.json is not valid JSON');
      continue;
    }
    if (typeof manifest.name !== 'string' || manifest.name === '') failOn(pkg, 'missing name');
    if (manifest.version !== '0.1.0') failOn(pkg, `unexpected version ${manifest.version}`);
    if (manifest.license !== 'MIT') failOn(pkg, 'license must be MIT');
    if (manifest.engines?.node !== '>=20') failOn(pkg, 'engines.node must be >=20');
    const repository = manifest.repository;
    if (repository?.type !== 'git' || repository?.url !== REPOSITORY_URL
      || repository?.directory !== `packages/${pkg}`) {
      failOn(pkg, 'repository must point at this package directory');
    }
    if (manifest.homepage !== 'https://github.com/AgentiX-E/operon#readme') failOn(pkg, 'unexpected homepage');
    if (manifest.bugs?.url !== 'https://github.com/AgentiX-E/operon/issues') failOn(pkg, 'unexpected bugs url');
    const entry = manifest.exports?.['.'];
    if (!entry || entry.default !== manifest.main || entry.types !== manifest.types) {
      failOn(pkg, 'exports["."] must match main and types');
    }
    for (const relative of [strip(manifest.main ?? ''), strip(manifest.types ?? '')]) {
      if (relative === '' || !existsSync(join(dir, relative))) failOn(pkg, `missing declared file ${relative}`);
    }
    const binPaths = [];
    for (const [name, target] of Object.entries(manifest.bin ?? {})) {
      const relative = strip(target);
      const absolute = join(dir, relative);
      binPaths.push(relative);
      if (!existsSync(absolute)) {
        failOn(pkg, `bin ${name} target ${relative} is missing`);
      } else if ((statSync(absolute).mode & 0o111) === 0) {
        failOn(pkg, `bin ${name} target ${relative} is not executable`);
      }
    }
    if (manifest.private !== true && binPaths.length === 0 && pkg !== 'playground' && pkg !== 'specs' && pkg !== 'evolve' && pkg !== 'oak') {
      failOn(pkg, 'public runtime package must declare a bin');
    }

    let packJson;
    try {
      packJson = execFileSync('npm', ['pack', '--json', '--pack-destination', scratch], {
        cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      failOn(pkg, `npm pack failed: ${String(error.stderr ?? error.message).slice(0, 200)}`);
      continue;
    }
    const result = Object.values(JSON.parse(packJson))[0];
    const shipped = new Map(result.files.map((file) => [file.path, file]));
    const expected = ['package.json', 'LICENSE', strip(manifest.main), strip(manifest.types), ...binPaths];
    for (const path of expected) {
      if (path === '' || !shipped.has(path)) failOn(pkg, `tarball is missing ${path}`);
    }
    for (const path of binPaths) {
      const file = shipped.get(path);
      if (file && (file.mode & 0o111) === 0) failOn(pkg, `tarball bin ${path} is not executable`);
    }
    for (const path of shipped.keys()) {
      if (/(^|\/)test(\/|$)|\.test\.mjs$/.test(path)) failOn(pkg, `tarball ships test file ${path}`);
    }
    const tarball = join(scratch, result.filename);
    if (!existsSync(tarball)) {
      failOn(pkg, `npm pack reported ${result.filename} but wrote nothing`);
      continue;
    }
    const extractDir = join(scratch, 'extract', pkg);
    mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', tarball, '-C', extractDir]);
    const target = join(modulesRoot, ...manifest.name.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    renameSync(join(extractDir, 'package'), target);
    packed.push({ pkg, name: manifest.name });
  }

  const packedNames = new Set(packed.map((entry) => entry.name));
  for (const { pkg, name } of packed) {
    const manifest = JSON.parse(readFileSync(join(packagesDir, pkg, 'package.json'), 'utf8'));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (packedNames.has(dependency)) continue;
      const target = join(modulesRoot, ...dependency.split('/'));
      if (existsSync(target)) continue;
      const source = join(root, 'node_modules', ...dependency.split('/'));
      if (!existsSync(source)) {
        failOn(pkg, `external dependency ${dependency} is not installed in node_modules`);
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(source, target, 'dir');
    }
  }

  for (const { pkg, name } of packed) {
    const probe = `const module = await import(${JSON.stringify(name)}); const keys = Object.keys(module); if (keys.length === 0) throw new Error('empty export surface'); console.log(keys.length);`;
    try {
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
        cwd: scratch, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (!/^\d+$/.test(out) || Number(out) < 1) failOn(pkg, `unexpected import probe output ${out}`);
    } catch (error) {
      failOn(pkg, `packed module failed to import: ${String(error.stderr ?? error.message).slice(0, 300)}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log(`package release smoke OK: ${packed.length} tarballs packed, extracted and imported`);
