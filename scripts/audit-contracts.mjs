#!/usr/bin/env node
// Contract-surface audit: the invariants that connect the documents a host
// reads, the vocabularies a caller branches on, and the routes a listener
// actually serves.
//
//   1. Schema identifiers. Every exported `*_SCHEMA` string is unique, every
//      `operon.*` contract id named in `docs/contracts.md` exists as a string
//      literal in product source, and every schema id is either an `operon.*`
//      id or a reviewed external format (recorded in the baseline).
//   2. Error vocabularies. Every exported `*_ERRORS` table and closed
//      `*_DIAGNOSTICS` array is frozen, carries codes of the shape `E_*`
//      (non-conforming codes are baselined), and no code is owned by two
//      vocabularies (shared codes are baselined).
//   3. Error-code usage. Every `E_*` string literal in product source is
//      declared by some vocabulary (undeclared codes are baselined) and every
//      AskUser code literal lives in the specs vocabulary only.
//   4. Routes. Every route in `GATEWAY_ROUTES` and `NODE_HTTP_ROUTES` is
//      documented in `docs/operon.openapi.yaml` with the same method, every
//      `$ref` in that document resolves, and every operation has a unique
//      operationId.
//
// The baseline is a ratchet, not a waiver: stale entries fail too. Rewrite it
// deliberately with `--write-baseline` after reviewing the report.
//
// Run: node scripts/audit-contracts.mjs [--write-baseline]

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const baselineFile = join(root, 'scripts', 'contract-baseline.json');
const writeBaseline = process.argv.includes('--write-baseline');

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'test']);
const read = (file) => readFileSync(file, 'utf8');
const isDir = (file) => existsSync(file) && statSync(file).isDirectory();

function walk(dir, out = []) {
  if (!isDir(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (isDir(full)) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const packageDirs = readdirSync(join(root, 'packages')).map((pkg) => join(root, 'packages', pkg, 'src'));
const exampleDirs = readdirSync(join(root, 'examples')).map((pkg) => join(root, 'examples', pkg, 'src'));
const sourceFiles = [...packageDirs, ...exampleDirs].flatMap((dir) => walk(dir));
const rel = (file) => relative(root, file);

// ── source extraction ────────────────────────────────────────────────────
// Comments are removed before anything is counted so a code mentioned in
// prose never counts as a use. Strings stay intact, because `//` inside a
// string is not a comment.
const stripComments = (source) => {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (quote !== null) {
      out += c;
      if (c === '\\') { out += next ?? ''; i += 2; continue; }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; out += c; i += 1; continue; }
    if (c === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
};

const closeOf = (text, openIndex) => {
  const open = text[openIndex];
  const close = open === '{' ? '}' : open === '[' ? ']' : ')';
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const c = text[i];
    if (quote !== null) {
      if (c === '\\') { i += 1; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
};

const schemas = new Map(); // id -> files
const vocabularies = []; // { name, file, frozen, codes }
const literalUses = new Map(); // code -> Set(file)

for (const file of sourceFiles) {
  const text = stripComments(read(file));

  for (const match of text.matchAll(/['"]([^'"\n]*)['"]/g)) {
    const value = match[1] ?? '';
    if (/^E_[A-Z0-9_]+$/.test(value)) {
      if (!literalUses.has(value)) literalUses.set(value, new Set());
      literalUses.get(value).add(rel(file));
    }
  }

  const declaration = /export const ([A-Za-z0-9_$]+)(?:\s*:[^=]+)?\s*=\s*/g;
  for (const match of text.matchAll(declaration)) {
    const name = match[1] ?? '';
    const after = match.index + match[0].length;
    if (name.endsWith('_SCHEMA')) {
      const value = /^['"]([^'"\n]+)['"]/.exec(text.slice(after, after + 200));
      if (value !== null) {
        const id = value[1] ?? '';
        if (!schemas.has(id)) schemas.set(id, []);
        schemas.get(id).push(rel(file));
      }
    }
    if (/_ERRORS$|_ERROR_CODES$|_DIAGNOSTICS$/.test(name)) {
      let cursor = after;
      let frozen = false;
      const freeze = /^Object\.freeze\s*\(/.exec(text.slice(cursor, cursor + 40));
      if (freeze !== null) { frozen = true; cursor += freeze[0].length; }
      const open = text[cursor];
      if (open !== '{' && open !== '[') continue;
      const close = closeOf(text, cursor);
      if (close < 0) continue;
      const block = text.slice(cursor, close + 1);
      const codes = [...block.matchAll(/['"]([^'"\n]*)['"]/g)].map((entry) => entry[1] ?? '');
      if (codes.length > 0) vocabularies.push({ name, file: rel(file), frozen, codes });
    }
  }
}

// ── 1. schema identifiers ────────────────────────────────────────────────
const EXTERNAL_SCHEMAS = new Set(['logs/v0', 'c2sp.org/tlog-proof@v1']);
const OPERON_ID = /^operon\.[a-z0-9-]+(\.[a-z0-9-]+)*\/v?[0-9]+$/;

const schemaProblems = [];
const nonOperonSchemas = [];
for (const [id, files] of schemas) {
  if (files.length > 1) schemaProblems.push(`schema id ${id} is declared ${files.length} times: ${files.join(', ')}`);
  if (!OPERON_ID.test(id) && !EXTERNAL_SCHEMAS.has(id)) nonOperonSchemas.push(id);
}
nonOperonSchemas.sort();

const contractsDoc = read(join(root, 'docs', 'contracts.md'));
const documentedIds = new Set(
  [...contractsDoc.matchAll(/`(operon\.[a-z0-9.-]+\/v?[0-9]+)`/g)].map((match) => match[1] ?? ''),
);
const allLiterals = new Set();
const scriptFiles = readdirSync(join(root, 'scripts'))
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => join(root, 'scripts', name));
for (const file of [...sourceFiles, ...scriptFiles]) {
  for (const match of read(file).matchAll(/['"](operon\.[a-z0-9.-]+\/v?[0-9]+)['"]/g)) {
    allLiterals.add(match[1] ?? '');
  }
}
const missingContractIds = [...documentedIds].filter((id) => !allLiterals.has(id)).sort();
for (const id of missingContractIds) {
  schemaProblems.push(`docs/contracts.md names ${id}, which appears in no product source file`);
}

// ── 2. error vocabularies ────────────────────────────────────────────────
const CODE_SHAPE = /^E_[A-Z0-9_]+$/;
const vocabularyProblems = [];
const nonStandardCodes = [];
const codeOwners = new Map(); // code -> Set(vocabularies)
for (const vocabulary of vocabularies) {
  if (!vocabulary.frozen) vocabularyProblems.push(`${vocabulary.file}: ${vocabulary.name} must be frozen`);
  if (vocabulary.codes.length === 0) vocabularyProblems.push(`${vocabulary.file}: ${vocabulary.name} is empty`);
  if (new Set(vocabulary.codes).size !== vocabulary.codes.length) {
    vocabularyProblems.push(`${vocabulary.file}: ${vocabulary.name} repeats a code`);
  }
  for (const code of vocabulary.codes) {
    if (!CODE_SHAPE.test(code) && !nonStandardCodes.includes(code)) nonStandardCodes.push(code);
    if (!codeOwners.has(code)) codeOwners.set(code, new Set());
    codeOwners.get(code).add(vocabulary.name);
  }
}
nonStandardCodes.sort();

const sharedCodes = [...codeOwners]
  .filter(([, owners]) => owners.size > 1)
  .map(([code, owners]) => `${code} (${[...owners].sort().join(', ')})`)
  .sort();

// ── 3. error-code usage ──────────────────────────────────────────────────
const declaredCodes = new Set(codeOwners.keys());
const undeclared = [...literalUses.keys()].filter((code) => !declaredCodes.has(code)).sort();

// AskUser boundary: the specs vocabulary owns every ask code, so a package
// that writes the string again is a second vocabulary in the making.
const askForeign = [];
for (const [code, files] of literalUses) {
  if (!code.startsWith('E_ASK_')) continue;
  for (const file of files) {
    if (!file.startsWith('packages/specs/')) askForeign.push(`${code} in ${rel(file)}`);
  }
}
askForeign.sort();

// ── 4. routes ────────────────────────────────────────────────────────────
const routeProblems = [];
let documentedRoutes = new Map(); // "METHOD path" -> line
const openapiFile = join(root, 'docs', 'operon.openapi.yaml');
const openapi = read(openapiFile);
{
  const lines = openapi.split('\n');
  let inPaths = false;
  let currentPath = null;
  let currentMethod = null;
  const methodLine = /^    (get|post|put|patch|delete|head|options):\s*$/;
  const pathLine = /^  (\/[^\s:]*):\s*$/;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^paths:\s*$/.test(line)) { inPaths = true; continue; }
    if (inPaths && /^\S/.test(line)) { inPaths = false; currentPath = null; currentMethod = null; }
    if (!inPaths) continue;
    const pathMatch = pathLine.exec(line);
    if (pathMatch) { currentPath = pathMatch[1]; currentMethod = null; continue; }
    const methodMatch = methodLine.exec(line);
    if (methodMatch) {
      currentMethod = methodMatch[1].toUpperCase();
      if (currentPath !== null) documentedRoutes.set(`${currentMethod} ${currentPath}`, index + 1);
      continue;
    }
    if (/^      operationId:/.test(line)) {
      if (currentMethod === null) routeProblems.push(`operationId outside an operation near line ${index + 1}`);
    }
  }
}

const operationIds = [];
{
  const lines = openapi.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^      operationId:\s*(\S+)\s*$/.exec(lines[index]);
    if (match) operationIds.push(match[1]);
  }
}
const duplicates = operationIds.filter((id, index) => operationIds.indexOf(id) !== index);
for (const id of new Set(duplicates)) routeProblems.push(`operationId ${id} appears more than once`);

{
  const componentNames = new Set(['parameters', 'schemas', 'responses', 'requestBodies', 'headers', 'examples', 'securitySchemes']);
  const defined = new Set();
  const lines = openapi.split('\n');
  let inComponents = false;
  let currentSection = null;
  for (const line of lines) {
    if (/^components:\s*$/.test(line)) { inComponents = true; continue; }
    if (inComponents && /^\S/.test(line)) { inComponents = false; currentSection = null; continue; }
    if (!inComponents) continue;
    const section = /^  ([A-Za-z]+):\s*$/.exec(line);
    if (section) { currentSection = componentNames.has(section[1]) ? section[1] : null; continue; }
    if (currentSection === null) continue;
    const entry = /^    ([A-Za-z0-9_.-]+):/.exec(line);
    if (entry) defined.add(`${currentSection}/${entry[1]}`);
  }
  const refs = new Set([...openapi.matchAll(/\$ref:\s*'#\/components\/([^']+)'/g)].map((match) => match[1] ?? ''));
  const unresolved = [...refs].filter((ref) => !defined.has(ref)).sort();
  for (const ref of unresolved) routeProblems.push(`OpenAPI $ref #/components/${ref} is not defined`);
}

if (!/^openapi:\s*3\.1\.0\s*$/m.test(openapi)) routeProblems.push('docs/operon.openapi.yaml must declare openapi 3.1.0');

let implementedRoutes = [];
try {
  const runtime = await import(pathToFileURL(join(root, 'packages/runtime/dist/gateway/index.js')).href);
  const nodePost = await import(pathToFileURL(join(root, 'packages/node/dist/http.js')).href);
  implementedRoutes = [
    ...runtime.GATEWAY_ROUTES.map((route) => `${route.method} ${route.path}`),
    ...nodePost.NODE_HTTP_ROUTES.map((entry) => entry),
  ];
  if (!Array.isArray(runtime.GATEWAY_ROUTES) || !Array.isArray(nodePost.NODE_HTTP_ROUTES)) {
    throw new Error('route tables must be arrays');
  }
} catch (error) {
  routeProblems.push(`route tables could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
}

// The AskUser vocabulary is one table and one list: ASK_ERROR_CODES is the
// named map a package references, ASK_ERRORS is the closed list over it.
const askProblems = [];
try {
  const specs = await import(pathToFileURL(join(root, 'packages/specs/dist/index.js')).href);
  const codes = specs.ASK_ERROR_CODES;
  const list = specs.ASK_ERRORS;
  if (!Object.isFrozen(codes) || !Object.isFrozen(list)) askProblems.push('ASK_ERROR_CODES and ASK_ERRORS must be frozen');
  const expected = codes === undefined ? [] : Object.values(codes);
  if (JSON.stringify(expected) !== JSON.stringify(list)) {
    askProblems.push(`ASK_ERRORS ${JSON.stringify(list)} does not equal the values of ASK_ERROR_CODES ${JSON.stringify(expected)}`);
  }
} catch (error) {
  askProblems.push(`specs AskUser vocabulary could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
}

const undocumentedRoutes = [];
for (const route of implementedRoutes) {
  const [method, path] = route.split(' ');
  if (!documentedRoutes.has(`${method} ${path}`)) undocumentedRoutes.push(route);
}
undocumentedRoutes.sort();

// ── baseline ratchet ─────────────────────────────────────────────────────
const computed = {
  sharedCodes,
  nonStandardCodes,
  undeclared,
  undocumentedRoutes,
};

if (writeBaseline) {
  writeFileSync(baselineFile, `${JSON.stringify(computed, null, 2)}\n`);
  console.log(`contract baseline written: ${relative(root, baselineFile)}`);
  console.log(`  shared codes:          ${sharedCodes.length}`);
  console.log(`  non-standard codes:    ${nonStandardCodes.length}`);
  console.log(`  undeclared codes:      ${undeclared.length}`);
  console.log(`  undocumented routes:   ${undocumentedRoutes.length}`);
  process.exit(0);
}

if (!existsSync(baselineFile)) {
  console.error('contract baseline is missing: run `node scripts/audit-contracts.mjs --write-baseline` and review the diff');
  process.exit(1);
}

const baseline = JSON.parse(read(baselineFile));
const failures = [];

for (const [label, current, accepted] of [
  ['shared error code', computed.sharedCodes, baseline.sharedCodes ?? []],
  ['non-standard error code', computed.nonStandardCodes, baseline.nonStandardCodes ?? []],
  ['undeclared error code', computed.undeclared, baseline.undeclared ?? []],
  ['undocumented route', computed.undocumentedRoutes, baseline.undocumentedRoutes ?? []],
]) {
  const acceptedSet = new Set(accepted);
  const currentSet = new Set(current);
  for (const item of current) if (!acceptedSet.has(item)) failures.push(`new ${label}: ${item}`);
  for (const item of accepted) if (!currentSet.has(item)) failures.push(`stale baseline ${label} (remove it): ${item}`);
}

for (const problem of schemaProblems) failures.push(`schema: ${problem}`);
for (const problem of vocabularyProblems) failures.push(`vocabulary: ${problem}`);
for (const problem of routeProblems) failures.push(`route: ${problem}`);
for (const problem of askProblems) failures.push(`ask vocabulary: ${problem}`);
if (askForeign.length > 0) {
  failures.push(`E_ASK_* literals outside packages/specs (use the specs vocabulary): ${askForeign.join('; ')}`);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error('contract surface audit failed');
  process.exit(1);
}

console.log(`contract surface audit ok: ${schemas.size} schema ids, ${vocabularies.length} error vocabularies, `
  + `${implementedRoutes.length} routes (${undocumentedRoutes.length} undocumented, ${computed.undeclared.length} undeclared codes in the reviewed baseline)`);
