#!/usr/bin/env node
// Coverage gate for the three Operon packages.
//
// Runs the node:test suite with NODE_V8_COVERAGE, then computes four
// dimensions per source file: byte coverage, branch (block-range) coverage,
// function coverage, and line coverage. Every dimension of every file must be
// at least 95%. Byte/line ranges come from V8's precise block ranges; nothing
// is mocked and nothing is excluded.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const threshold = Number(process.env.COVERAGE_THRESHOLD ?? 95);

const packages = readdirSync(join(root, 'packages')).sort();
const testFiles = [];
for (const pkg of packages) {
  const dir = join(root, 'packages', pkg, 'test');
  for (const file of readdirSync(dir, { recursive: true }).sort()) {
    if (typeof file !== 'string') continue;
    if (file.endsWith('.test.mjs') || file.endsWith('.test.ts')) testFiles.push(join(dir, file));
  }
}

const benchmarkRoots = readdirSync(join(root, 'benchmarks'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(root, 'benchmarks', entry.name, 'test')))
  .map((entry) => `benchmarks/${entry.name}/`)
  .sort();
for (const bench of benchmarkRoots) {
  for (const file of readdirSync(join(root, bench, 'test')).sort()) {
    if (file.endsWith('.test.ts')) testFiles.push(join(root, bench, 'test', file));
  }
}
for (const file of readdirSync(join(root, 'examples', 'host', 'test')).sort()) {
  if (file.endsWith('.test.ts')) testFiles.push(join(root, 'examples', 'host', 'test', file));
}

const rawDir = mkdtempSync(join(tmpdir(), 'operon-cov-'));
// The TAP stream from the full suite exceeds spawnSync's 1 MiB default buffer
// on CI, which kills the child with ENOBUFS and masks the real result. Keep a
// generous ceiling so a passing suite is never mistaken for a failing one.
const run = spawnSync(process.execPath, ['--test', ...testFiles], {
  cwd: root,
  env: { ...process.env, NODE_V8_COVERAGE: rawDir },
  encoding: 'utf8',
  maxBuffer: 256 * 1024 * 1024,
});
if (run.error) {
  rmSync(rawDir, { recursive: true, force: true });
  writeSync(2, `coverage test runner failed to spawn or buffer output: ${run.error.code ?? run.error.name}: ${run.error.message}\n`);
  process.exit(1);
}
if (run.status !== 0) {
  // process.exit drops buffered stream writes, which previously truncated a
  // failing CI runner's TAP output to its first ~1,800 lines and hid the
  // failing test. Write the diagnostic tail synchronously and report a signal
  // termination distinctly from a test assertion failure.
  const reason = run.signal ? `signal ${run.signal}` : `exit ${String(run.status)}`;
  const tapText = (run.stdout ?? '').trimEnd();
  const tapLines = tapText.length === 0 ? [] : tapText.split('\n');
  const kept = tapLines.slice(-400).join('\n');
  writeSync(1, `coverage gate: test runner failed (${reason}); ${tapLines.length} TAP lines, last ${Math.min(400, tapLines.length)} shown:\n${kept}${kept.length > 0 ? '\n' : ''}`);
  const stderrTail = (run.stderr ?? '').trimEnd();
  if (stderrTail.length > 0) {
    writeSync(2, `coverage gate: runner stderr (last 8000 chars):\n${stderrTail.slice(-8000)}\n`);
  }
  rmSync(rawDir, { recursive: true, force: true });
  writeSync(2, `tests failed; coverage gate aborted (${reason})\n`);
  process.exit(1);
}

const srcRoot = join(root, 'packages') + '/';
const benchDistRoots = benchmarkRoots.map((bench) => join(root, bench, 'dist') + '/');
const exampleDistRoot = join(root, 'examples', 'host', 'dist') + '/';
const files = new Map();
for (const file of readdirSync(rawDir).filter((f) => f.endsWith('.json'))) {
  const data = JSON.parse(readFileSync(join(rawDir, file), 'utf8'));
  for (const script of data.result ?? []) {
    if (!script.url || !script.url.startsWith('file://')) continue;
    const pathname = decodeURIComponent(new URL(script.url).pathname);
    const inPackages = pathname.startsWith(srcRoot);
    const inBenchmark = benchDistRoots.some((rootPath) => pathname.startsWith(rootPath));
    const inExample = pathname.startsWith(exampleDistRoot);
    if (!inPackages && !inBenchmark && !inExample) continue;
    const rel = pathname.slice(root.length + 1);
    const distMatch = /^(packages\/[^/]+)\/dist\/(.+)\.js$/.exec(rel);
    const benchMatch = /^benchmarks\/([^/]+)\/dist\/(.+)\.js$/.exec(rel);
    const exampleMatch = /^examples\/host\/dist\/(.+)\.js$/.exec(rel);
    const tsSource = distMatch
      ? join(root, distMatch[1], 'src', `${distMatch[2]}.ts`)
      : benchMatch ? join(root, 'benchmarks', benchMatch[1], 'src', `${benchMatch[2]}.ts`)
        : exampleMatch ? join(root, 'examples', 'host', 'src', `${exampleMatch[1]}.ts`) : null;
    const isTsModule = tsSource !== null && existsSync(tsSource);
    const sourceEntry = (inPackages && /^packages\/[^/]+\/src\/.+\.mjs$/.test(rel)) || isTsModule;
    if (!sourceEntry) continue;
    // Compiled TypeScript packages are measured on the exact artifacts Node
    // executes (dist/*.js); each row is labelled with its TypeScript source so
    // the source-file census stays one entry per module.
    const display = isTsModule
      ? (distMatch ? `${distMatch[1]}/src/${distMatch[2]}.ts`
        : benchMatch ? `benchmarks/${benchMatch[1]}/src/${benchMatch[2]}.ts`
          : `examples/host/src/${exampleMatch[1]}.ts`)
      : rel;
    if (!files.has(display)) files.set(display, { path: rel, spans: [], runs: [], functions: new Map(), blocks: new Map() });
    const executed = (script.functions ?? []).some((fn) => (fn.ranges ?? []).some((r) => r.count > 0));
    if (!executed) continue; // a process that merely parsed the module observes nothing
    const entry = files.get(display);
    const run = [];
    for (const fn of script.functions ?? []) {
      const ranges = [...(fn.ranges ?? [])].sort((a, b) => (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset));
      for (const r of ranges) {
        entry.spans.push({ start: r.startOffset, end: r.endOffset, count: r.count });
        run.push({ start: r.startOffset, end: r.endOffset, count: r.count });
      }
      if (ranges.length > 0) {
        const first = ranges[0];
        const key = `${fn.functionName}@${first.startOffset}`;
        const fnEntry = entry.functions.get(key) ?? { name: fn.functionName || '(anonymous)', covered: false };
        if (first.count > 0) fnEntry.covered = true;
        entry.functions.set(key, fnEntry);
        // nested block ranges carry branch/block counts; remember every block
        // start offset, then resolve the effective innermost count per process.
        for (const r of ranges.slice(1)) {
          const bkey = String(r.startOffset);
          const block = entry.blocks.get(bkey) ?? { offset: r.startOffset, name: fn.functionName || '(anonymous)' };
          entry.blocks.set(bkey, block);
        }
      }
    }
    entry.runs.push(run);
  }
}

// Covered if any process observed a positive count at that innermost range.
function uncoveredIntervals(spans, length) {
  const points = new Set([0, length]);
  for (const s of spans) {
    points.add(Math.max(0, Math.min(length, s.start)));
    points.add(Math.max(0, Math.min(length, s.end)));
  }
  const xs = [...points].sort((a, b) => a - b);
  const uncovered = [];
  for (let i = 0; i + 1 < xs.length; i += 1) {
    const a = xs[i];
    const b = xs[i + 1];
    if (b <= a) continue;
    let best = null;
    let anyCovered = false;
    for (const s of spans) {
      if (s.start <= a && s.end >= b) {
        const span = s.end - s.start;
        if (best === null || span < best.span) best = { span, count: s.count };
        if (s.count > 0) anyCovered = true;
      }
    }
    if (!anyCovered) uncovered.push([a, b]);
  }
  const merged = [];
  for (const [a, b] of uncovered) {
    if (merged.length && merged.at(-1)[1] >= a) merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], b);
    else merged.push([a, b]);
  }
  return merged;
}

const rows = [];
let failed = false;
for (const rel of [...files.keys()].sort()) {
  const entry = files.get(rel);
  const filePath = join(root, entry.path);
  const source = readFileSync(filePath, 'utf8');
  const uncovered = uncoveredIntervals(entry.spans, source.length);
  const uncoveredBytes = uncovered.reduce((n, [a, b]) => n + (b - a), 0);
  const bytePct = source.length === 0 ? 100 : ((source.length - uncoveredBytes) / source.length) * 100;

  const lineCount = source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
  const linesCovered = new Set();
  for (let i = 0; i < source.length; i += 1) {
    if (!uncovered.some(([a, b]) => i >= a && i < b)) {
      const line = source.slice(0, i).split('\n').length;
      if (line <= lineCount) linesCovered.add(line);
    }
  }
  const linePct = (linesCovered.size / lineCount) * 100;

  const fns = [...entry.functions.values()];
  const fnCovered = fns.filter((f) => f.covered).length;
  const fnPct = fns.length === 0 ? 100 : (fnCovered / fns.length) * 100;

  const blocks = [...entry.blocks.values()];
  const effectiveCount = (offset) => {
    let best = 0;
    for (const run of entry.runs) {
      let innermost = null;
      for (const span of run) {
        if (span.start <= offset && offset < span.end) {
          if (innermost === null || (span.end - span.start) < (innermost.end - innermost.start)) innermost = span;
        }
      }
      if (innermost !== null && innermost.count > best) best = innermost.count;
    }
    return best;
  };
  for (const block of blocks) block.count = effectiveCount(block.offset);
  const blockCovered = blocks.filter((r) => r.count > 0).length;
  entry.uncoveredBranches = blocks.filter((r) => r.count === 0);
  const branchPct = blocks.length === 0 ? 100 : (blockCovered / blocks.length) * 100;

  if (bytePct < threshold || linePct < threshold || fnPct < threshold || branchPct < threshold) failed = true;
  rows.push({ rel, bytePct, linePct, fnPct, branchPct, fnCovered, fnTotal: fns.length, uncovered, uncoveredBranches: entry.uncoveredBranches });
}

console.log('| file | bytes | lines | branches | functions |');
console.log('|---|---|---|---|---|');
for (const r of rows) {
  const flag = (v) => (v >= threshold ? '' : ' **LOW**');
  console.log(`| \`${r.rel}\` | ${r.bytePct.toFixed(2)}%${flag(r.bytePct)} | ${r.linePct.toFixed(2)}%${flag(r.linePct)} | ${r.branchPct.toFixed(2)}%${flag(r.branchPct)} | ${r.fnPct.toFixed(2)}% (${r.fnCovered}/${r.fnTotal})${flag(r.fnPct)} |`);
}
console.log(`\nthreshold ${threshold}% per dimension; ${rows.length} source files`);

if (process.env.COVERAGE_SHOW_UNCOVERED === '1') {
  for (const r of rows) {
    for (const [a, b] of r.uncovered) {
      console.log(`UNCOVERED ${r.rel}:L${sourceLine(join(root, files.get(r.rel).path), a)} (${b - a}b)`);
    }
    for (const block of r.uncoveredBranches ?? []) {
      console.log(`UNCOVERED_BRANCH ${r.rel}:L${sourceLine(join(root, files.get(r.rel).path), block.offset)} (${block.offset} ${block.name})`);
    }
  }
}

rmSync(rawDir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);

function sourceLine(path, offset) {
  return readFileSync(path, 'utf8').slice(0, offset).split('\n').length;
}
