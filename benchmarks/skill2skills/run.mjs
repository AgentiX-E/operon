#!/usr/bin/env node
// Skill2Skills protocol (benchmark side).
//
// Exercises the runtime skill document validator and deterministic optimizer /
// extender over a lint defect matrix and reports diagnostic and edit metrics.
// Deterministic without network; `--llm` requires DEEPSEEK_API_KEY and reports
// `skipped: needs-network` (exit 3) when absent.

import { skills as __skills } from '../../packages/runtime/dist/index.js';

const SCHEMA = 'operon.bench.protocol/1';
const SKIP_EXIT = 3;
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const CLEAN = [
  '---',
  'name: demo-skill',
  'description: Fetch orders and report a summary',
  '---',
  '',
  '# Demo',
  '',
  '1. Fetch the orders from the API',
  '2. Report the summary to the user',
  '',
  '```js',
  'function run(input) {',
  '  return input;',
  '}',
  '```',
  '',
].join('\n');
const NO_FRONTMATTER = 'Fetch orders and report a summary.';
const NO_STEPS = '---\nname: demo-skill\ndescription: Fetch orders and report a summary\n---\n\nJust prose.\n';
const TRAILING = `${CLEAN}\n\n\n`;

const CASES = [
  { id: 'validate.clean', kind: 'validate', text: CLEAN, expectOk: true, expectCodes: [] },
  { id: 'validate.missing-frontmatter', kind: 'validate', text: NO_FRONTMATTER, expectOk: false, expectCodes: ['E_SKILL_DOC_FRONTMATTER', 'E_SKILL_DOC_STEPS'] },
  { id: 'validate.missing-steps', kind: 'validate', text: NO_STEPS, expectOk: false, expectCodes: ['E_SKILL_DOC_STEPS'] },
  { id: 'optimize.trailing-blank-lines', kind: 'optimize', text: TRAILING, expectChanged: true },
  { id: 'optimize.clean-noop', kind: 'optimize', text: CLEAN, expectChanged: false },
  { id: 'extend.add-verification-step', kind: 'extend', text: CLEAN, instruction: 'add a step that verifies the response', expectRewritten: true },
];

const spec = {
  schema: SCHEMA,
  protocol: 'skill2skills-lint-and-edit',
  needsNetwork: false,
  datasets: ['operon.skill.document/1 synthetic lint defect matrix'],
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
  const rewriter = __skills.createDeterministicSkillRewriter();
  const rows = [];
  for (const entry of CASES) {
    if (entry.kind === 'validate') {
      const validation = __skills.validateSkillDocument({ text: entry.text });
      if (validation.ok !== entry.expectOk) {
        throw new Error(`${entry.id}: expected ok ${String(entry.expectOk)}, received ${String(validation.ok)}`);
      }
      const codes = validation.diagnostics.map((item) => item.code);
      for (const code of entry.expectCodes) {
        if (!codes.includes(code)) throw new Error(`${entry.id}: missing diagnostic ${code}`);
      }
      rows.push({ id: entry.id, ok: validation.ok, errors: validation.errors, warnings: validation.warnings });
    } else if (entry.kind === 'optimize') {
      const result = __skills.optimizeSkillDocumentSync({ text: entry.text });
      if (result.changed !== entry.expectChanged) {
        throw new Error(`${entry.id}: expected changed ${String(entry.expectChanged)}, received ${String(result.changed)}`);
      }
      rows.push({ id: entry.id, changed: result.changed, applied: result.applied.length, valid: result.validation.ok });
    } else {
      const result = await __skills.extendSkillDocument({
        text: entry.text, instruction: entry.instruction, rewriter,
      });
      if (result.ok === false) throw new Error(`${entry.id}: extension returned ok false`);
      if (entry.expectRewritten !== undefined && result.rewritten !== entry.expectRewritten) {
        throw new Error(`${entry.id}: expected rewritten ${String(entry.expectRewritten)}, received ${String(result.rewritten)}`);
      }
      rows.push({ id: entry.id, rewritten: result.rewritten, changed: result.changed });
    }
  }
  const report = {
    schema: SCHEMA,
    protocol: spec.protocol,
    status: 'passed',
    cases: rows.length,
    metrics: {
      diagnosticsCovered: CASES.filter((entry) => entry.kind === 'validate').length,
      editsApplied: rows.filter((row) => row.changed === true).length,
      editAcceptRate: rows.filter((row) => row.changed === true).length / rows.length,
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
  process.stderr.write('usage: node benchmarks/skill2skills/run.mjs --list | --run [--out FILE] | --llm\n');
  process.exitCode = 2;
}
