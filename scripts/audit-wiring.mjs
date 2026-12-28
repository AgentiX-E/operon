// Wiring audit: report how the product packages are actually connected.
//
// This is a read-only report, not a gate. It answers three questions that
// per-package coverage cannot answer:
//   1. which packages import which other packages from product source (src/, bin/)
//   2. which packages have no product-side consumer at all
//   3. which binary contracts (bin/*) expect an external module factory that
//      no package in this repository exports
//
// Run: node scripts/audit-wiring.mjs

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const packagesDir = join(root, 'packages');

const read = (file) => readFileSync(file, 'utf8');
const isDir = (file) => existsSync(file) && statSync(file).isDirectory();
const isFile = (file) => existsSync(file) && statSync(file).isFile();

const packages = readdirSync(packagesDir).filter((name) => isDir(join(packagesDir, name))).sort();
const packageName = new Map();
for (const name of packages) {
  const manifest = JSON.parse(read(join(packagesDir, name, 'package.json')));
  packageName.set(manifest.name, name);
}

function walk(dir, out = []) {
  if (!isDir(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (isDir(full)) walk(full, out);
    else if (isFile(full)) out.push(full);
  }
  return out;
}

const importRe = /from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;

function productFiles(pkg) {
  return [...walk(join(packagesDir, pkg, 'src')), ...walk(join(packagesDir, pkg, 'bin'))];
}

const edges = new Map();
for (const pkg of packages) {
  const targets = new Set();
  for (const file of productFiles(pkg)) {
    const text = read(file);
    for (const match of text.matchAll(importRe)) {
      const spec = match[1] ?? match[2] ?? match[3] ?? '';
      const owner = spec.startsWith('@agentix-e/operon-') ? spec.split('/').slice(0, 2).join('/') : null;
      if (owner !== null && packageName.has(owner) && packageName.get(owner) !== pkg) targets.add(packageName.get(owner));
    }
  }
  edges.set(pkg, [...targets].sort());
}

const inbound = new Map(packages.map((pkg) => [pkg, []]));
for (const [from, targets] of edges) for (const to of targets) inbound.get(to).push(from);

const exportsOf = new Map();
for (const pkg of packages) {
  const index = join(packagesDir, pkg, 'src', 'index.ts');
  if (!isFile(index)) {
    exportsOf.set(pkg, new Set());
    continue;
  }
  const text = read(index);
  const names = new Set();
  for (const match of text.matchAll(/export\s+(?:async\s+)?(?:function|const|class|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  for (const block of text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const part of block[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.add(name);
    }
  }
  exportsOf.set(pkg, names);
}

console.log('# Operon wiring audit');
console.log('');
console.log('## Package import edges (product source: src/ and bin/)');
console.log('');
console.log('| package | imports | inbound consumers |');
console.log('|---|---|---|');
for (const pkg of packages) {
  const consumers = inbound.get(pkg).sort();
  console.log(`| ${pkg} | ${edges.get(pkg).join(', ') || '-'} | ${consumers.join(', ') || 'NONE'} |`);
}

console.log('');
console.log('## Binary contracts (factory names a bin loads from an external module)');
console.log('');
console.log('| bin | expected factory | exported by any package |');
console.log('|---|---|---|');
const factoryRe = /must export\s+`?([A-Za-z_$][\w$]*)\s*\(/g;
for (const pkg of packages) {
  for (const file of walk(join(packagesDir, pkg, 'bin'))) {
    const text = read(file);
    const expected = [...new Set([...text.matchAll(factoryRe)].map((match) => match[1]))];
    for (const factory of expected) {
      const owners = packages.filter((owner) => exportsOf.get(owner).has(factory));
      const label = relativeLabel(file);
      console.log(`| ${label} | \`${factory}()\` | ${owners.join(', ') || 'NONE'} |`);
    }
  }
}

console.log('');
console.log('## specs port-like interfaces and their product references');
console.log('');
const specsText = read(join(packagesDir, 'specs', 'src', 'index.ts'));
const ports = [...specsText.matchAll(/export interface (\w+(?:Port|Provider|Client|Transport|Log|Index|Store|Decider|Sink|Source))\b/g)]
  .map((match) => match[1])
  .filter((value, i, all) => all.indexOf(value) === i)
  .sort();
for (const port of ports) {
  const re = new RegExp(`\\b${port}\\b`, 'g');
  const hits = [];
  for (const pkg of packages) {
    if (pkg === 'specs') continue;
    let count = 0;
    for (const file of productFiles(pkg)) count += (read(file).match(re) ?? []).length;
    if (count > 0) hits.push(`${pkg}:${count}`);
  }
  console.log(`- ${port}: ${hits.join(', ') || 'NO product reference'}`);
}

console.log('');
console.log('## Host composition check');
console.log('');
for (const host of ['node', 'cluster', 'federation']) {
  const composes = ['workflow', 'agent', 'skills', 'sandbox', 'gateway'].filter((domain) => edges.get(host).includes(domain));
  console.log(`- ${host}: imports ${composes.join(', ') || 'none of workflow/agent/skills/sandbox/gateway'}`);
}

function relativeLabel(file) {
  return `packages/${file.split('/packages/')[1]}`;
}
