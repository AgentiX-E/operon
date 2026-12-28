#!/usr/bin/env node
// Source-language gate for migrated TypeScript packages.
//
// Product packages migrate to TypeScript in dependency order. A migrated
// package must keep its runtime source as .ts under `src/` (no .mjs, .js or
// hand-written .d.ts) and its tests as .test.ts. The checker rejects explicit
// `any` annotations and unchecked suppression comments, so strictness cannot
// erode. Packages not yet migrated are an explicit ledger entry; the list only shrinks.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagesRoot = join(root, 'packages');
const MIGRATED = new Set(['specs', 'evolve', 'oak', 'workflow', 'sandbox', 'gateway', 'skills', 'agent', 'browser', 'node', 'cluster', 'federation', 'playground']);
const PENDING = new Set([]);
const SUPPRESSIONS = /@ts-(?:nocheck|ignore|expect-error)\b/;

const failures = [];
const packages = readdirSync(packagesRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

for (const pkg of packages) {
  if (!MIGRATED.has(pkg) && !PENDING.has(pkg)) {
    failures.push(`packages/${pkg}: package is missing from the TypeScript migration ledger`);
    continue;
  }
  const srcDir = join(packagesRoot, pkg, 'src');
  const testDir = join(packagesRoot, pkg, 'test');
  const sources = readdirSync(srcDir, { recursive: true }).filter((file) => typeof file === 'string');
  if (!MIGRATED.has(pkg)) {
    if (sources.some((file) => file.endsWith('.ts') && !file.endsWith('.d.ts'))) {
      failures.push(`packages/${pkg}: pending package must not mix TypeScript source into src`);
    }
    continue;
  }
  if (!sources.some((file) => file.endsWith('.ts'))) failures.push(`packages/${pkg}: migrated package has no TypeScript source`);
  for (const file of sources) {
    if (file.endsWith('.mjs') || file.endsWith('.js') || file.endsWith('.d.ts')) {
      failures.push(`packages/${pkg}/src/${file}: migrated package must not ship ${file.split('.').pop()} beside TypeScript sources`);
    }
  }
  const tests = readdirSync(testDir, { recursive: true }).filter((file) => typeof file === 'string');
  for (const file of tests) {
    if (file.endsWith('.test.mjs') || file.endsWith('.test.js')) {
      failures.push(`packages/${pkg}/test/${file}: migrated package tests must be TypeScript`);
    }
  }
  const checkFile = (relative) => {
    const source = readFileSync(join(packagesRoot, pkg, relative), 'utf8');
    if (SUPPRESSIONS.test(source)) failures.push(`packages/${pkg}/${relative}: unchecked suppression comment is forbidden`);
    const lines = source.split('\n');
    lines.forEach((line, index) => {
      const code = line.replace(/\/\/.*$/, '').replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '');
      if (/(?::|\bas\s+|\bany\s*\[|<\s*)any\b/.test(code)) {
        failures.push(`packages/${pkg}/${relative}:${index + 1}: explicit any is forbidden`);
      }
    });
  };
  for (const file of sources.filter((f) => f.endsWith('.ts'))) checkFile(`src/${file}`);
  for (const file of tests.filter((f) => f.endsWith('.test.ts'))) checkFile(`test/${file}`);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log(`source language OK: ${[...MIGRATED].sort().join(', ')} migrated to TypeScript; ${PENDING.size} pending`);
