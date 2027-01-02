#!/usr/bin/env node
// Resource2Skill protocol (benchmark side).
//
// Runs the product Resource2Skill importer over a closed fixture table and
// records the five gates (evidence, distill, accept, package, import) with
// downstream wiki retrieval. Deterministic without network; `--llm` requires
// DEEPSEEK_API_KEY and reports `skipped: needs-network` (exit 3) when absent.

import { skills as __skills } from '../../packages/runtime/dist/index.js';
import { createResource2SkillImport } from '../../packages/node/dist/index.js';

const SCHEMA = 'operon.bench.protocol/1';
const SKIP_EXIT = 3;
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const ARTICLE = {
  kind: 'article',
  source: 'https://example.test/orders',
  title: 'Order guide',
  text: [
    '# Order guide', '',
    'Fetch the orders from the API endpoint.', '',
    'Read the order fields carefully.', '',
    'Read the line items carefully.', '',
    'Report the summary to the user.', '',
    '```js', 'const total = 1;', 'console.log(total);', '```', '',
  ].join('\n'),
};
const REPOSITORY = {
  kind: 'repository',
  source: 'https://example.test/repo',
  title: 'Order repo',
  files: [
    { path: 'README.md', content: 'Fetch the orders from the API.\n\nReport the summary.\n' },
    { path: 'scripts/run.js', content: 'export function run(x) {\n  return x;\n}\n' },
  ],
};
const VIDEO = {
  kind: 'video',
  source: 'https://example.test/video',
  title: 'Order video',
  frames: ['Fetch the first frame details.', 'Report the second frame summary.'],
};

const CASES = [
  { id: 'article.import', resource: ARTICLE, platform: 'bench', category: 'orders', query: 'orders', expectOk: true },
  { id: 'repository.import', resource: REPOSITORY, platform: 'bench', category: 'repo', query: 'orders', expectOk: true },
  { id: 'video.import', resource: VIDEO, platform: 'bench', category: 'video', query: 'frame', expectOk: true },
  { id: 'article.empty-source', resource: { kind: 'article', source: 's', title: 't', text: '' }, platform: 'bench', category: 'orders', query: 'orders', expectOk: false },
  { id: 'article.unknown-kind', resource: { kind: 'podcast', source: 's', title: 't', text: 'x' }, platform: 'bench', category: 'orders', query: 'orders', expectOk: false },
];

const spec = {
  schema: SCHEMA,
  protocol: 'resource2skill-gates',
  needsNetwork: false,
  datasets: ['operon.resource2skill.wiki/1 synthetic fixtures'],
  cases: CASES.map((entry) => entry.id),
};

if (args.includes('--list')) {
  process.stdout.write(`${JSON.stringify(spec)}\n`);
} else if (args.includes('--llm')) {
  if (typeof process.env.DEEPSEEK_API_KEY !== 'string' || process.env.DEEPSEEK_API_KEY.trim() === '') {
    process.stdout.write(`${JSON.stringify({ schema: SCHEMA, protocol: spec.protocol, status: 'skipped', skipped: 'needs-network' })}\n`);
    process.exitCode = SKIP_EXIT;
  } else {
    process.stdout.write(`${JSON.stringify({ schema: SCHEMA, protocol: spec.protocol, status: 'skipped', skipped: 'llm-not-wired' })}\n`);
    process.exitCode = SKIP_EXIT;
  }
} else if (args.includes('--run')) {
  const wiki = new __skills.SkillWiki();
  const importer = createResource2SkillImport({
    wiki, author: 'bench-r2s', approve: true, lift: { withSkill: 1, without: 0 },
  });
  const rows = [];
  for (const entry of CASES) {
    const result = await importer.importResource({
      resource: entry.resource,
      platform: entry.platform,
      category: entry.category,
      query: entry.query,
      actor: 'bench',
    });
    if (result.ok !== entry.expectOk) {
      throw new Error(`${entry.id}: expected ok ${String(entry.expectOk)}, received ${String(result.ok)} (${result.code ?? ''} ${result.detail ?? ''})`);
    }
    if (result.ok) {
      const hits = wiki.retrieve(entry.query, { topK: 3 });
      if (hits.length === 0) throw new Error(`${entry.id}: imported skill was not retrievable`);
      const gates = result.stages.filter((stage) => stage.ok).length;
      rows.push({ id: entry.id, ok: true, gates, stages: result.stages.length, hits: hits.length });
    } else {
      rows.push({ id: entry.id, ok: false, refusedStage: result.stage ?? null, code: result.code ?? null });
    }
  }
  const passed = rows.filter((row) => row.ok).length;
  const report = {
    schema: SCHEMA,
    protocol: spec.protocol,
    status: 'passed',
    cases: rows.length,
    metrics: {
      imported: passed,
      refused: rows.length - passed,
      gatePassRate: passed / rows.length,
      wikiNodes: wiki.list().length,
    },
    rows,
  };
  const out = option('--out');
  if (out !== null) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
} else {
  process.stderr.write('usage: node benchmarks/resource2skill/run.mjs --list | --run [--out FILE] | --llm\n');
  process.exitCode = 2;
}
