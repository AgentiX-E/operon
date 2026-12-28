// Wiring audit: report how the product packages and the runtime engines are
// actually connected, and fail when an invariant breaks. The report is meant
// to be embedded in documentation verbatim; running it with no arguments is
// both the report and the gate (bin factories must resolve, engines must not
// cross-import, compose must consume the four engines, hosts must not import
// each other).
//
// Since Round 234 the six engines live inside packages/runtime as modules
// (src/<engine>/), so a package-level matrix would show every engine as
// "consumed by runtime" and hide whether anything inside runtime actually
// wires them. This script therefore reports two matrices:
//   1. package edges between the seven public packages
//   2. module edges between the six engines, the composition layer and the
//      two runtime entries
// plus the binary contracts (which product exports satisfy a factory a bin
// loads), specs port references and host composition facts.
//
// Run: node scripts/audit-wiring.mjs

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const packagesDir = join(root, 'packages');
const runtimeSrc = join(packagesDir, 'runtime', 'src');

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

const importRe = /(?:from\s+|import\s*\()\s*['"]([^'"]+)['"]/g;

// ── 1. Package-level edges ───────────────────────────────────────────────
function productFiles(pkg) {
  return [...walk(join(packagesDir, pkg, 'src')), ...walk(join(packagesDir, pkg, 'bin'))];
}

const packageEdges = new Map();
for (const pkg of packages) {
  const targets = new Set();
  for (const file of productFiles(pkg)) {
    for (const match of read(file).matchAll(importRe)) {
      const spec = match[1] ?? '';
      const owner = spec.startsWith('@agentix-e/operon-') ? spec.split('/').slice(0, 2).join('/') : null;
      if (owner !== null && packageName.has(owner) && packageName.get(owner) !== pkg) {
        targets.add(packageName.get(owner));
      }
    }
  }
  packageEdges.set(pkg, [...targets].sort());
}
const packageInbound = new Map(packages.map((pkg) => [pkg, []]));
for (const [from, targets] of packageEdges) for (const to of targets) packageInbound.get(to).push(from);

// ── 2. Runtime module-level edges ────────────────────────────────────────
const ENGINES = ['oak', 'agent', 'skills', 'workflow', 'sandbox', 'gateway'];
const moduleUnits = [...ENGINES, 'compose'];

function runtimeUnitOf(file) {
  const rel = file.slice(runtimeSrc.length + 1);
  const top = rel.split('/')[0];
  if (moduleUnits.includes(top)) return top;
  return rel; // index.ts, browser.ts, oak/server.ts? (oak/... is engine)
}

const moduleEdges = new Map(moduleUnits.map((unit) => [unit, new Set()]));
const moduleInbound = new Map(moduleUnits.map((unit) => [unit, new Set()]));
for (const unit of moduleUnits) {
  const dir = join(runtimeSrc, unit);
  if (!isDir(dir)) continue;
  for (const file of walk(dir).filter((f) => f.endsWith('.ts'))) {
    for (const match of read(file).matchAll(importRe)) {
      const spec = match[1] ?? '';
      if (!spec.startsWith('.')) continue;
      const base = join(file, '..', spec.replace(/\.js$/, '.ts'));
      if (!base.startsWith(runtimeSrc)) continue;
      const target = runtimeUnitOf(base);
      if (target !== unit && moduleUnits.includes(target)) {
        moduleEdges.get(unit).add(target);
        moduleInbound.get(target).add(unit);
      }
    }
  }
}

// External consumers of each engine: hosts that import the runtime namespace.
const hostNamespaceUse = new Map(moduleUnits.map((unit) => [unit, new Set()]));
for (const pkg of packages) {
  if (pkg === 'runtime' || pkg === 'specs') continue;
  for (const file of walk(join(packagesDir, pkg, 'src')).filter((f) => f.endsWith('.ts'))) {
    const text = read(file);
    for (const unit of ENGINES) {
      const imported = new RegExp(`import\\s*\\{[^}]*\\b${unit}\\b[^}]*\\}\\s*from\\s*['"]@agentix-e\\/operon-runtime[^'"]*['"]`);
      if (imported.test(text)) hostNamespaceUse.get(unit).add(pkg);
    }
  }
}

// ── 3. Binary contracts ──────────────────────────────────────────────────
function parseExports(file) {
  const names = new Set();
  if (!isFile(file)) return names;
  const text = read(file);
  for (const match of text.matchAll(/export\s+(?:async\s+)?(?:function|const|class|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  for (const block of text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const part of block[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.add(name);
    }
  }
  for (const match of text.matchAll(/export\s+\*\s+as\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  return names;
}

const ownersOf = new Map();
const registerExports = (label, names) => {
  for (const name of names) {
    if (!ownersOf.has(name)) ownersOf.set(name, []);
    ownersOf.get(name).push(label);
  }
};
registerExports('runtime (root)', parseExports(join(runtimeSrc, 'index.ts')));
for (const unit of moduleUnits) registerExports(`runtime:${unit}`, parseExports(join(runtimeSrc, unit, 'index.ts')));
for (const pkg of packages) {
  if (pkg === 'runtime') continue;
  registerExports(pkg, parseExports(join(packagesDir, pkg, 'src', 'index.ts')));
}

// ── Report ───────────────────────────────────────────────────────────────
const failures = [];
console.log('# Operon wiring audit (module level)');
console.log('');

console.log('## 1. Package import matrix (product source: src/ and bin/)');
console.log('');
console.log('| package | imports | inbound consumers |');
console.log('|---|---|---|');
for (const pkg of packages) {
  console.log(`| ${pkg} | ${packageEdges.get(pkg).join(', ') || '-'} | ${[...packageInbound.get(pkg)].sort().join(', ') || 'NONE'} |`);
}

console.log('');
console.log('## 2. Runtime module matrix (packages/runtime/src/<unit>)');
console.log('');
console.log('| unit | imports (runtime units) | runtime consumers | host namespace use |');
console.log('|---|---|---|---|');
for (const unit of moduleUnits) {
  console.log(`| ${unit} | ${[...moduleEdges.get(unit)].sort().join(', ') || '-'} | ${[...moduleInbound.get(unit)].sort().join(', ') || '-'} | ${[...hostNamespaceUse.get(unit)].sort().join(', ') || '-'} |`);
}

console.log('');
console.log('## 3. Binary contracts (factory names a bin expects from a loaded module)');
console.log('');
console.log('| bin | expected factory | exported by |');
console.log('|---|---|---|');
const factoryRe = /must export\s+`?([A-Za-z_$][\w$]*)\s*\(/g;
let factoryRows = 0;
for (const pkg of packages) {
  for (const file of walk(join(packagesDir, pkg, 'bin'))) {
    const expected = [...new Set([...read(file).matchAll(factoryRe)].map((match) => match[1]))];
    for (const factory of expected) {
      factoryRows += 1;
      const owners = ownersOf.get(factory) ?? [];
      if (owners.length === 0) failures.push(`bin ${file.slice(root.length)} expects unresolved factory ${factory}()`);
      console.log(`| ${file.slice(root.length)} | \`${factory}()\` | ${owners.join(', ') || 'NONE'} |`);
    }
  }
}
if (factoryRows === 0) console.log('| (none) | - | - |');

console.log('');
console.log('## 4. specs port references (product source)');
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
    if (count > 0) hits.push(pkg === 'runtime' ? `runtime:${count}` : `${pkg}:${count}`);
  }
  console.log(`- ${port}: ${hits.join(', ') || 'NO product reference'}`);
}

console.log('');
console.log('## 5. Host composition check');
console.log('');
for (const host of ['browser', 'node', 'cluster', 'federation']) {
  const imports = packageEdges.get(host) ?? [];
  const otherHosts = imports.filter((other) => ['browser', 'node', 'cluster', 'federation'].includes(other) && other !== host);
  if (otherHosts.length > 0) failures.push(`host ${host} imports another host: ${otherHosts.join(', ')}`);
  console.log(`- ${host}: imports ${imports.join(', ') || '-'}; other hosts: ${otherHosts.join(', ') || 'none'}`);
}
const composeConsumers = [...moduleEdges.get('compose')].sort();
const composeExpected = ['agent', 'sandbox', 'skills', 'workflow'];
for (const engine of composeExpected) {
  if (!composeConsumers.includes(engine)) failures.push(`compose does not consume the ${engine} engine`);
}
for (const consumer of composeConsumers) {
  if (!composeExpected.includes(consumer)) failures.push(`compose imports an unexpected unit: ${consumer}`);
}
const crossEdges = moduleUnits.filter((u) => u !== 'compose').flatMap((u) => [...moduleEdges.get(u)].filter((t) => ENGINES.includes(t) && t !== u).map((t) => `${u}->${t}`));
if (crossEdges.length > 0) failures.push(`engine cross-imports: ${crossEdges.join(', ')}`);
console.log(`- runtime compose consumers: ${composeConsumers.join(', ') || '-'}`);
console.log(`- engine cross-imports (must be empty): ${crossEdges.join(', ') || 'none'}`);

console.log('');
console.log('## 6. Invariants');
console.log('');
if (failures.length === 0) {
  console.log('- status: OK');
} else {
  for (const failure of failures) console.log(`- FAIL: ${failure}`);
  process.exitCode = 1;
}
