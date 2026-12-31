#!/usr/bin/env node
// Capability-surface audit: three invariants that a green unit suite cannot
// see on its own.
//
//   1. Entry reachability. Every source module in `packages/` must be reached
//      by an import path from a shipped entry (the ten bins, the example hosts
//      and shell, or a script). A module that only a test imports is a module
//      a user cannot reach.
//   2. Wired exports. Every exported function or arrow-const must have at
//      least one call site outside its own module, the barrel `index.ts` and
//      the test tree. The baseline file records the accepted exceptions so a
//      new unwired export fails the gate instead of silently joining the list.
//   3. Built-in tool catalog. The catalog the runtime offers to a model must
//      equal its declared name list, carry frozen descriptors, and name every
//      descriptor exactly once.
//
// The baseline is a ratchet, not a waiver: an entry that no longer appears is
// also a failure, so the debt list can only shrink. Rewrite it deliberately
// with `--write-baseline` after reviewing the report.
//
// Run: node scripts/audit-capabilities.mjs [--write-baseline]

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const baselineFile = join(root, 'scripts', 'capability-baseline.json');
const writeBaseline = process.argv.includes('--write-baseline');

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'test']);
const read = (file) => readFileSync(file, 'utf8');
const isDir = (file) => existsSync(file) && statSync(file).isDirectory();

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (isDir(full)) walk(full, out);
    else if (full.includes('/bin/')) out.push(full);
    else if (/\.(ts|mjs)$/.test(full) && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

// ── import graph ─────────────────────────────────────────────────────────
const packageIndex = new Map();
for (const pkg of readdirSync(join(root, 'packages'))) {
  const manifest = JSON.parse(read(join(root, 'packages', pkg, 'package.json')));
  packageIndex.set(manifest.name, `packages/${pkg}/src/index.ts`);
}

const packagesDir = join(root, 'packages');
const packageFiles = walk(packagesDir);
const exampleFiles = walk(join(root, 'examples'));
const scriptFiles = readdirSync(join(root, 'scripts'))
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => join(root, 'scripts', name));
const allFiles = [...new Set([...packageFiles, ...exampleFiles, ...scriptFiles])];

const importRe = /(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g;
const toSource = (candidate) => {
  const tries = [
    candidate.replace(/\/dist\//, '/src/').replace(/\.js$/, '.ts'),
    candidate.replace(/\.js$/, '.ts'),
    candidate,
  ];
  for (const file of tries) if (existsSync(file) && !file.includes('/dist/')) return file;
  return null;
};

function resolveSpecifier(from, specifier) {
  if (specifier.startsWith('.')) return toSource(resolve(dirname(from), specifier));
  if (specifier.endsWith('/browser')) return join(root, 'packages/runtime/src/browser.ts');
  if (specifier.endsWith('/sdk')) return join(root, 'packages/otel/src/sdk.ts');
  if (specifier.includes('page-control')) return join(root, 'packages/browser/src/page-control.ts');
  const base = specifier.split('/').slice(0, 2).join('/');
  if (packageIndex.has(base)) return join(root, packageIndex.get(base));
  return null;
}

const graph = new Map();
for (const file of allFiles) {
  const edges = new Set();
  for (const match of read(file).matchAll(importRe)) {
    const target = resolveSpecifier(file, match[1] ?? '');
    if (target !== null && existsSync(target)) edges.add(target);
  }
  graph.set(file, [...edges]);
}

const entries = allFiles.filter((file) => (
  file.includes('/bin/') || file.includes('/examples/') || file.includes('/scripts/')
));
const reachable = new Set();
const stack = [...entries];
while (stack.length > 0) {
  const file = stack.pop();
  if (reachable.has(file)) continue;
  reachable.add(file);
  for (const next of graph.get(file) ?? []) if (!reachable.has(next)) stack.push(next);
}

const unreachable = packageFiles
  .filter((file) => !reachable.has(file) && !file.includes('/test/'))
  .map((file) => relative(root, file))
  .sort();

// ── exported functions with no production call site ──────────────────────
// Comments are stripped before counting so a mention in prose cannot count as
// a call site.
const stripComments = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

// A file named `index.ts` is skipped as a call site only when it is a pure
// re-export barrel. A module named `index.ts` that carries its own code (the
// specs single-file contract, the learning engine) is an ordinary module: its
// calls count, or a real call site disappears into the filename.
const REEXPORT = /export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z0-9_$]+)?|\{[^}]*\})\s*from\s*['"][^'"]+['"]\s*;?/g;
const isBarrel = (source) => source.trim().length > 0 && source.replace(REEXPORT, '').trim().length === 0;

const selfPath = fileURLToPath(import.meta.url);
const productionFiles = [...packageFiles, ...exampleFiles, ...scriptFiles]
  .filter((file) => !file.includes('/test/') && resolve(file) !== resolve(selfPath));
const productionText = new Map(productionFiles.map((file) => [file, stripComments(read(file))]));
const barrels = new Set([...productionText].filter(([, source]) => isBarrel(source)).map(([file]) => file));

const definitions = [];
for (const file of packageFiles) {
  if (file.includes('/test/')) continue;
  const source = productionText.get(file) ?? stripComments(read(file));
  for (const match of source.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/g)) {
    definitions.push({ name: match[1], file, declaration: match[0] });
  }
  for (const match of source.matchAll(/export\s+const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?\(/g)) {
    definitions.push({ name: match[1], file, declaration: match[0] });
  }
}

const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

const unwired = [];
for (const { name, file, declaration } of definitions) {
  const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'g');
  let callSites = 0;
  for (const [other, source] of productionText) {
    if (barrels.has(other) || other === file) continue;
    if (pattern.test(source)) callSites += 1;
    pattern.lastIndex = 0;
  }
  if (callSites === 0 && file.length > 0) {
    // A mention inside the defining module (below its declaration) is still a
    // call site; strip the declaration itself and look again.
    const rest = (productionText.get(file) ?? '').replace(declaration, '');
    if (!new RegExp(`\\b${escapeRegExp(name)}\\b`).test(rest)) unwired.push(name);
  }
}
unwired.sort();

// ── built-in tool catalog ────────────────────────────────────────────────
const catalogProblems = [];
let catalogNames = [];
try {
  const agentEntry = join(root, 'packages/runtime/dist/agent/index.js');
  if (!existsSync(agentEntry)) throw new Error('run the build first: packages/runtime/dist/agent/index.js is missing');
  const agent = await import(pathToFileURL(agentEntry).href);
  const tools = agent.OPERON_BUILTIN_TOOLS;
  const names = agent.OPERON_BUILTIN_TOOL_NAMES;
  if (!Object.isFrozen(tools) || !Object.isFrozen(names)) catalogProblems.push('catalog and name list must be frozen');
  if (!Array.isArray(tools) || !Array.isArray(names)) catalogProblems.push('catalog and name list must be arrays');
  else {
    catalogNames = [...names];
    const offered = tools.map((tool) => tool?.function?.name);
    if (JSON.stringify(offered) !== JSON.stringify(catalogNames)) {
      catalogProblems.push(`descriptor names ${JSON.stringify(offered)} do not match the name list ${JSON.stringify(catalogNames)}`);
    }
    if (new Set(offered).size !== offered.length) catalogProblems.push('a descriptor name appears twice');
    for (const tool of tools) {
      if (!Object.isFrozen(tool) || !Object.isFrozen(tool.function)) catalogProblems.push('every descriptor must be frozen');
      if (typeof tool?.function?.description !== 'string' || tool.function.description.length === 0) {
        catalogProblems.push('every descriptor needs a description');
      }
    }
    if (typeof agent.createAskUserToolExecutor !== 'function' && catalogNames.includes('operon_ask_user')) {
      catalogProblems.push('operon_ask_user is listed without an executor (createAskUserToolExecutor is missing)');
    }
  }
} catch (error) {
  catalogProblems.push(`catalog could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
}

// ── baseline ratchet ─────────────────────────────────────────────────────
const computed = { unreachable, unwired, catalog: catalogNames };

if (writeBaseline) {
  writeFileSync(baselineFile, `${JSON.stringify(computed, null, 2)}\n`);
  console.log(`capability baseline written: ${relative(root, baselineFile)}`);
  console.log(`  unreachable modules: ${unreachable.length}`);
  console.log(`  unwired exports:     ${unwired.length}`);
  console.log(`  built-in tools:      ${catalogNames.join(', ') || '(none)'}`);
  process.exit(0);
}

if (!existsSync(baselineFile)) {
  console.error('capability baseline is missing: run `node scripts/audit-capabilities.mjs --write-baseline` and review the diff');
  process.exit(1);
}

const baseline = JSON.parse(read(baselineFile));
const failures = [];

for (const [label, current, accepted] of [
  ['unreachable module', computed.unreachable, baseline.unreachable ?? []],
  ['unwired export', computed.unwired, baseline.unwired ?? []],
]) {
  const acceptedSet = new Set(accepted);
  const currentSet = new Set(current);
  for (const item of current) if (!acceptedSet.has(item)) failures.push(`new ${label}: ${item}`);
  for (const item of accepted) if (!currentSet.has(item)) failures.push(`stale baseline ${label} (remove it): ${item}`);
}

if (JSON.stringify(computed.catalog) !== JSON.stringify(baseline.catalog ?? [])) {
  failures.push(`built-in catalog changed: ${JSON.stringify(baseline.catalog ?? [])} -> ${JSON.stringify(computed.catalog)}`);
}
for (const problem of catalogProblems) failures.push(`built-in catalog: ${problem}`);

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error('capability surface audit failed');
  process.exit(1);
}

console.log(`capability surface audit ok: ${computed.unreachable.length} unreachable modules, `
  + `${computed.unwired.length} unwired exports (all in the reviewed baseline), `
  + `built-in tools [${computed.catalog.join(', ')}]`);
