#!/usr/bin/env node
// SpreadsheetBench grading arm CLI (deterministic, zero LLM calls).
//
// Grades the pinned SpreadsheetBench Verified 400 archive with the strict
// workbook grader and writes one JSON report (schema
// `operon.competitor-suites.spreadsheetbench-arm/v1`) carrying the dataset
// digest, the selection, per-item records, both pass-rate denominators, the
// reason histogram and per-instruction-type rates. No API key is read: every
// candidate source is either the archive's own golden/initial workbook or a
// directory of `<id>.xlsx` files produced elsewhere.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const suites = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'competitor-suites', 'dist', 'index.js')).href);

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const datasetRoot = option('--dataset-root', process.env.SPREADSHEETBENCH_ROOT ?? '/tmp/spreadsheetbench-verified-400').trim();
const candidateSource = option(
  '--candidate-source',
  process.env.SPREADSHEETBENCH_CANDIDATE_SOURCE ?? 'golden',
).trim();
if (!suites.SPREADSHEETBENCH_CANDIDATE_SOURCES.includes(candidateSource)) {
  console.error(`--candidate-source must be one of ${suites.SPREADSHEETBENCH_CANDIDATE_SOURCES.join(', ')}`);
  process.exit(2);
}
const rawCandidatesDir = option('--candidates', process.env.SPREADSHEETBENCH_CANDIDATES ?? '').trim();
if (candidateSource === 'directory' && rawCandidatesDir === '') {
  console.error('--candidate-source directory needs --candidates <dir>');
  process.exit(2);
}
if (candidateSource !== 'directory' && rawCandidatesDir !== '') {
  console.error('--candidates only applies to --candidate-source directory');
  process.exit(2);
}
const rawLimit = option('--limit', process.env.SPREADSHEETBENCH_LIMIT ?? 'all').trim();
const limit = rawLimit === 'all' ? null : Number(rawLimit);
if (rawLimit !== 'all' && (!Number.isInteger(limit) || limit < 1)) {
  console.error('--limit must be a positive integer or all');
  process.exit(2);
}
const outFile = option('--out', null);

let report;
try {
  report = suites.runSpreadsheetBenchArm({
    datasetRoot,
    candidateSource,
    candidatesDir: candidateSource === 'directory' ? rawCandidatesDir : null,
    limit,
  });
} catch (error) {
  console.error(error?.message ?? String(error));
  process.exit(1);
}
const serialized = `${JSON.stringify(report, null, 2)}\n`;
if (outFile !== null) fs.writeFileSync(outFile, serialized);
process.stdout.write(serialized);
