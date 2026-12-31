#!/usr/bin/env node
// Wiring mutation operator: delete a wire or flip a guard in a built assembly,
// run the suite that owns it, and require the suite to notice.
//
// The audit's S10.4 names the blind spot this covers: a test suite can stay
// green while an assembly stops connecting one port to another. Two operators
// are applied to the built JavaScript under `examples/host/dist` and
// `packages/runtime/dist/agent`:
//
//   drop-wire     delete a single-line statement that creates a value
//                 (`const x = createSomething(...);`)
//   flip-compare  turn one `===` into `!==` (or back) on a single line
//
// A mutant that fails to parse is discarded as invalid. A mutant the suite
// rejects is killed; one the suite still passes is survived. The gate fails
// when the kill rate on either group drops below 80%.
//
// Every mutant is written in place and restored in a `finally`, so the tree
// is unchanged when the run ends (pass or fail).
//
// Run: node scripts/mutation-wiring.mjs [--limit N] [--group host|agent]

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const limit = Number(option('--limit', '12'));
const onlyGroup = option('--group', null);
const testTimeoutMs = 180000;

const GROUPS = [
  {
    name: 'host',
    files: [
      'examples/host/dist/assemble.js',
      'examples/host/dist/agent-run.js',
      'examples/host/dist/egress.js',
      'examples/host/dist/host-ask.js',
      'examples/host/dist/runtime-host.js',
    ],
    tests: () => {
      const dir = join(root, 'examples/host/test');
      return readdirSync(dir).filter((name) => name.endsWith('.test.ts')).sort().map((name) => join(dir, name));
    },
  },
  {
    name: 'agent',
    files: [
      'packages/runtime/dist/agent/toolbox.js',
      'packages/runtime/dist/agent/askuser.js',
      'packages/runtime/dist/agent/ask-tool.js',
      'packages/runtime/dist/agent/tool-loop.js',
    ],
    tests: () => {
      const dir = join(root, 'packages/runtime/test/agent');
      const wanted = new Set([
        'askuser.test.ts', 'ask-tool.test.ts', 'toolbox.test.ts', 'tool-loop.test.ts',
      ]);
      return readdirSync(dir).filter((name) => wanted.has(name)).sort().map((name) => join(dir, name));
    },
  },
];

function candidatesFor(group) {
  const found = [];
  for (const relativeFile of group.files) {
    const file = join(root, relativeFile);
    const lines = readFileSync(file, 'utf8').split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const trimmed = line.trim();
      if (trimmed.startsWith('import ') || trimmed.startsWith('export ') || trimmed.startsWith('//')
        || trimmed.startsWith('*') || trimmed.length === 0) continue;
      if (/\bcreate[A-Z][A-Za-z0-9_]*\s*\(/.test(line) && trimmed.endsWith(';') && line.length < 220) {
        found.push({
          file, relativeFile, line: index + 1, operator: 'drop-wire', before: line, after: '/* dropped */',
        });
      }
      const eqCount = (line.match(/ === /g) ?? []).length + (line.match(/ !== /g) ?? []).length;
      if (eqCount === 1 && !trimmed.endsWith('{') && !trimmed.startsWith('if (')) {
        const flipped = line.replace(/ === | !== /, (token) => (token === ' === ' ? ' !== ' : ' === '));
        found.push({
          file, relativeFile, line: index + 1, operator: 'flip-compare', before: line, after: flipped,
        });
      }
    }
  }
  return found;
}

function sample(list, take) {
  if (list.length <= take) return list;
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < take; i += 1) {
    const index = Math.round((i * (list.length - 1)) / (take - 1));
    if (!seen.has(index)) { seen.add(index); picked.push(list[index]); }
  }
  return picked;
}

function runSuite(tests) {
  const result = spawnSync(process.execPath, ['--test', ...tests], {
    cwd: root, encoding: 'utf8', timeout: testTimeoutMs, stdio: 'pipe',
  });
  return result;
}

const report = [];
let failures = 0;

for (const group of GROUPS) {
  if (onlyGroup !== null && onlyGroup !== group.name) continue;
  const tests = group.tests();
  const baseline = runSuite(tests);
  if (baseline.status !== 0) {
    console.error(`baseline suite for ${group.name} is not green; refusing to measure mutants`);
    process.exit(2);
  }
  const pool = candidatesFor(group);
  const perOperator = Math.max(1, Math.ceil(limit / 2));
  const selected = [
    ...sample(pool.filter((c) => c.operator === 'drop-wire'), perOperator),
    ...sample(pool.filter((c) => c.operator === 'flip-compare'), limit - perOperator),
  ].sort((a, b) => a.relativeFile.localeCompare(b.relativeFile) || a.line - b.line);
  let killed = 0;
  let survived = 0;
  let invalid = 0;
  for (const mutant of selected) {
    const original = readFileSync(mutant.file, 'utf8');
    const lines = original.split('\n');
    let mutated;
    if (mutant.operator === 'drop-wire') {
      lines[mutant.line - 1] = mutant.after;
      mutated = lines.join('\n');
    } else {
      lines[mutant.line - 1] = mutant.after;
      mutated = lines.join('\n');
    }
    let status;
    try {
      writeFileSync(mutant.file, mutated);
      const syntax = spawnSync(process.execPath, ['--check', mutant.file], { encoding: 'utf8' });
      if (syntax.status !== 0) {
        status = 'invalid';
        invalid += 1;
      } else {
        const run = runSuite(tests);
        status = run.status === 0 ? 'survived' : 'killed';
        if (status === 'killed') killed += 1;
        else survived += 1;
      }
    } finally {
      writeFileSync(mutant.file, original);
    }
    report.push({
      group: group.name,
      file: mutant.relativeFile,
      line: mutant.line,
      operator: mutant.operator,
      before: mutant.before.trim(),
      after: mutant.after.trim(),
      status,
    });
    process.stdout.write(`${status.toUpperCase().padEnd(8)} ${group.name} ${mutant.relativeFile}:${mutant.line} `
      + `${mutant.operator} ${mutant.before.trim()}\n`);
  }
  const measured = killed + survived;
  const rate = measured === 0 ? 0 : killed / measured;
  console.log(`group ${group.name}: ${killed}/${measured} killed (${(rate * 100).toFixed(1)}%), `
    + `${invalid} invalid, pool ${pool.length}, selected ${selected.length}`);
  if (measured === 0 || rate < 0.8) failures += 1;
}

console.log(JSON.stringify({
  kind: 'operon.mutation-wiring/v1',
  limit,
  failures,
  mutants: report,
}));

for (const entry of report) {
  if (entry.status === 'survived') {
    console.error(`SURVIVED ${entry.group} ${entry.file}:${entry.line} ${entry.operator}: ${entry.before}`);
  }
}

if (failures > 0) {
  console.error('wiring mutation kill rate is below 80%');
  process.exit(1);
}
console.log(`wiring mutation gate ok: tree restored, kill rate >= 80%`);
