import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  SKILL2SKILLS_IMPORT_STAGES, createSkill2Skills, createVmCodeCheck, NODE_ERRORS,
} from '../dist/index.js';
import { NodeError } from '../dist/errors.js';
import { SKILL_IMPORT_STAGES } from '../dist/assembly/skill-import.js';
import type { Skill2SkillsImportResult } from '../dist/index.js';

const SKILL_OK = [
  '---',
  'name: demo-skill',
  'description: Fetch orders and report them',
  '---',
  '',
  '# Demo',
  '',
  '1. Fetch the orders from the API',
  '2. Report the summary to the user',
  '',
  'Read [guide](docs/guide.md) and run `scripts/run.js`.',
  '',
].join('\n');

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
  '## Notes',
  '',
  'Read [the guide](docs/guide.md) and run `scripts/run.js`.',
  '',
  '```js',
  'function run(input) {',
  '  return input;',
  '}',
  '```',
  '',
].join('\n');

const CLEAN_FILES = [
  { path: 'docs/guide.md', content: '# Guide\n' },
  { path: 'scripts/run.js', content: 'function run(input) {\n  return input;\n}\n' },
];

const SKILL_FILES = [
  { path: 'docs/guide.md', content: '# Guide\n' },
  { path: 'scripts/run.js', content: 'function run(input) {\n  return input;\n}\n' },
];

const candidate = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  modelId: `${id}-model`,
  available: true,
  costTier: 0,
  qualityTier: 3,
  latencyMs: 100,
  capabilities: ['rewrite'],
  remote: false,
  ...overrides,
});

const residue = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith('operon-s2s-'));

const expectNodeError = (code: string) => (error: unknown): boolean => {
  assert.equal(error instanceof NodeError, true);
  assert.equal((error as NodeError).code, code);
  return true;
};

test('skill2skills exposes the validate stage plus the nine import stages', () => {
  assert.deepEqual([...SKILL2SKILLS_IMPORT_STAGES], ['validate', ...SKILL_IMPORT_STAGES]);
  assert.equal(SKILL2SKILLS_IMPORT_STAGES.length, 10);
});

test('createSkill2Skills validates options with a closed code', () => {
  const wiki = new __skills.SkillWiki();
  for (const bad of [
    null, {}, { wiki: {} }, { wiki, extra: 1 }, { wiki, rewriter: {} }, { wiki, codeCheck: {} },
    { wiki, author: '' }, { wiki, author: 5 }, { wiki, modelSelector: {} },
    { wiki, rewriteModels: [candidate('a')] },
    { wiki, modelSelector: { select: async () => ({}) }, rewriteModels: [] },
    { wiki, modelSelector: { select: async () => ({}) }, rewriteModels: 'nope' },
    { wiki, dispatcher: {} },
  ]) {
    assert.throws(() => createSkill2Skills(bad as never), expectNodeError(NODE_ERRORS.SKILL2SKILLS_INPUT));
  }
  const plain = createSkill2Skills({ wiki });
  assert.equal(typeof plain.validate, 'function');
  const disabled = createSkill2Skills({ wiki, codeCheck: null });
  const broken = '---\nname: demo\ndescription: demo\n---\n\n1. Run\n\n```js\nconst = ;\n```\n';
  assert.equal(disabled.validate({ text: broken }).syntax, 'unchecked');
  assert.equal(codesOf(plain.validate({ text: broken })).includes('E_SKILL_DOC_CODE_SYNTAX'), true);
  const custom = createSkill2Skills({
    wiki,
    codeCheck: { check: () => ({ syntax: 'valid' as const }) },
    dispatcher: __skills.createSkillDispatcher(wiki),
  });
  assert.equal(custom.validate({ text: broken }).syntax, 'checked');
});

const codesOf = (validation: { diagnostics: readonly { code: string }[] }): string[] =>
  validation.diagnostics.map((item) => item.code);

test('createSkill2Skills delegates validate, fix, optimizeSync, optimize and extend with parity', async () => {
  const wiki = new __skills.SkillWiki();
  const tools = createSkill2Skills({ wiki });
  const codeCheck = createVmCodeCheck();
  const messy = `${CLEAN}\n\n\n`;

  assert.deepEqual(tools.validate({ text: CLEAN, files: CLEAN_FILES }),
    __skills.validateSkillDocument({ text: CLEAN, files: CLEAN_FILES }, { codeCheck }));
  assert.deepEqual(tools.fix({ text: messy }), __skills.fixSkillDocumentSync({ text: messy }));

  const sync = tools.optimizeSync({ text: messy });
  assert.deepEqual(sync, __skills.optimizeSkillDocumentSync({ text: messy }, { codeCheck }));
  assert.equal(sync.rewritten, false);
  assert.equal(sync.validation.syntax, 'checked');

  const plain = await tools.optimize({ text: messy });
  assert.deepEqual(plain, await __skills.optimizeSkillDocument({ text: messy }, { codeCheck }));
  assert.equal('selection' in plain, false);

  const deterministic = __skills.createDeterministicSkillRewriter();
  const withDefault = createSkill2Skills({ wiki, rewriter: deterministic });
  const optimized = await withDefault.optimize({ text: messy });
  assert.equal(optimized.rewritten, true);
  assert.equal(optimized.text, CLEAN);
  assert.ok(optimized.applied.includes('rewrite'));
  assert.equal('selection' in optimized, false);
  assert.deepEqual(optimized, await __skills.optimizeSkillDocument(
    { text: messy, rewriter: deterministic }, { codeCheck },
  ));

  const custom = { id: 'custom', rewrite: () => ({ schema: 'operon.skill.rewrite/1', skillName: 'demo-skill', text: CLEAN.replace('Fetch the orders', 'Fetch all orders') }) };
  const overridden = await withDefault.optimize({ text: messy, rewriter: custom });
  assert.equal(overridden.text.includes('Fetch all orders'), true);

  const extended = await withDefault.extend({ text: CLEAN, instruction: 'Add script: parse logs' });
  assert.equal(extended.rewritten, true);
  assert.equal(extended.files.some((file) => file.path === 'scripts/parse-logs.js'), true);
  assert.equal(extended.plan.intent, 'code');

  const plainExtend = await tools.extend({
    text: '---\nname: demo-skill\ndescription: demo\n---\n\n# Demo\n\n1. Fetch orders\n',
    instruction: 'Add steps: second; third',
  });
  assert.equal(plainExtend.rewritten, false);
  assert.equal(plainExtend.text.includes('2. second'), true);
  assert.equal(plainExtend.validation.syntax, 'checked');
  const unchecked = createSkill2Skills({ wiki, codeCheck: null });
  assert.equal((await unchecked.extend({
    text: '---\nname: demo-skill\ndescription: demo\n---\n\n1. Run\n', instruction: 'Add steps: second',
  })).validation.syntax, 'unchecked');
  assert.equal(unchecked.optimizeSync({ text: '---\nname: demo-skill\ndescription: demo\n---\n\n1. Run\n' }).validation.syntax, 'unchecked');
});

test('createSkill2Skills records the rewrite model selection only when a rewrite ran', async () => {
  const wiki = new __skills.SkillWiki();
  const selector = __skills.createModelSelector({});
  const models = [candidate('fast-cheap', { qualityTier: 2 }), candidate('strong', { qualityTier: 5, costTier: 1 })];
  const tools = createSkill2Skills({
    wiki, rewriter: __skills.createDeterministicSkillRewriter(), modelSelector: selector, rewriteModels: models,
  });
  const optimized = await tools.optimize({ text: `${CLEAN}\n\n\n` });
  assert.equal(optimized.rewritten, true);
  const selection = optimized.selection;
  assert.ok(selection !== undefined);
  assert.equal(selection.slot, 'skill-rewrite');
  assert.equal(selection.chosenId, 'strong');
  assert.equal(selection.modelId, 'strong-model');
  assert.equal(selection.plan.kind, 'rewrite');
  assert.equal(selection.plan.source, 'heuristic');
  assert.equal(selector.stats().calls, 1);

  const extended = await tools.extend({ text: CLEAN, instruction: 'Add script: parse logs' });
  assert.equal(extended.rewritten, true);
  assert.equal(extended.selection?.chosenId, 'strong');
  assert.equal(selector.stats().calls, 2);

  const noRewrite = await tools.optimize({ text: `${CLEAN}\n\n\n`, rewriter: null });
  assert.equal(noRewrite.rewritten, false);
  assert.equal('selection' in noRewrite, false);
  const plainExtend = await tools.extend({
    text: '---\nname: demo-skill\ndescription: demo\n---\n\n1. Fetch orders\n',
    instruction: 'Add steps: second',
    rewriter: null,
  });
  assert.equal(plainExtend.rewritten, false);
  assert.equal('selection' in plainExtend, false);
  assert.equal(selector.stats().calls, 2);
  await assert.rejects(tools.optimize(null), (error: unknown) =>
    (error as { code?: string }).code === 'E_SKILL_REWRITE_INPUT');

  const invalidSelector = createSkill2Skills({
    wiki, modelSelector: { select: async () => ({ chosenId: 'missing' }) }, rewriteModels: models,
  });
  await assert.rejects(invalidSelector.optimize({
    text: `${CLEAN}\n\n\n`, rewriter: __skills.createDeterministicSkillRewriter(),
  }), (error: unknown) => (error as { code?: string }).code === 'E_MODEL_SELECT_REQUEST');
});

test('importDocument validates, materializes extras, runs nine stages and cleans up', () => {
  const before = residue();
  const wiki = new __skills.SkillWiki();
  const tools = createSkill2Skills({ wiki, author: 'alice' });
  const result = tools.importDocument({
    text: SKILL_OK,
    files: SKILL_FILES,
    platform: 'claude-code',
    category: 'docs',
    origin: 'resource:job-1',
    approve: true,
    actor: 'bob',
    lift: { withSkill: 1, without: 0 },
    query: 'fetch orders report',
  });
  assert.equal(result.ok, true, String(result.detail));
  assert.equal(result.stage, 'evidence');
  assert.equal(result.code, null);
  assert.equal(result.validation?.ok, true);
  assert.equal(result.validation?.syntax, 'checked');
  assert.deepEqual(result.stages.map((stage) => stage.stage), [...SKILL2SKILLS_IMPORT_STAGES]);
  assert.ok(result.stages.every((stage) => stage.ok));
  assert.match(result.digest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(result.frontmatterOk, true);
  assert.equal(result.name, 'demo-skill');
  assert.equal(result.retrievalRank, 1);
  assert.deepEqual(result.securityFlags, []);
  assert.equal(result.normalization?.rules.length, 5);
  const manifest = __skills.buildSkillManifest([
    { path: 'SKILL.md', content: SKILL_OK },
    ...SKILL_FILES,
  ]);
  assert.equal(result.manifestDigest, manifest.digest);
  assert.equal(wiki.get(result.digest ?? '') !== null, true);
  const withExtras = tools.importDocument({
    text: SKILL_OK,
    files: SKILL_FILES,
    platform: 'p',
    category: 'c',
    id: 'abcdef1234567890',
    origin: 'job:2',
    approve: true,
    actor: 'bob',
    note: 'reviewed with extras',
    lift: { withSkill: 1, without: 0 },
    query: 'fetch orders',
  });
  assert.equal(withExtras.ok, true, String(withExtras.detail));
  assert.equal(withExtras.path?.[3], 'abcdef1234567890');
  const simple = '---\nname: simple-skill\ndescription: Fetch orders\n---\n\n1. Fetch the orders\n2. Report the summary\n';
  const noFiles = tools.importDocument({
    text: simple, platform: 'p', category: 'c', approve: true, actor: 'bob', lift: { withSkill: 1, without: 0 },
  });
  assert.equal(noFiles.ok, true, String(noFiles.detail));
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('importDocument refuses invalid documents before touching the wiki or leaving temp dirs', () => {
  const before = residue();
  const wiki = new __skills.SkillWiki();
  const tools = createSkill2Skills({ wiki });
  const base = { platform: 'p', category: 'c', approve: true, actor: 'bob', lift: { withSkill: 1, without: 0 } };

  for (const bad of [
    null, 5, [], {}, { text: 5 }, { text: SKILL_OK, files: {}, ...base },
    { text: SKILL_OK, extra: 1 },
  ]) {
    const refused = tools.importDocument(bad as never);
    assert.equal(refused.ok, false);
    assert.equal(refused.stage, 'validate');
    assert.equal(refused.code, NODE_ERRORS.SKILL2SKILLS_INPUT);
    assert.deepEqual(refused.stages.map((stage) => stage.stage), ['validate']);
    assert.equal(refused.stages[0]?.ok, false);
  }

  const empty = tools.importDocument({ text: '', platform: 'p', category: 'c' });
  assert.equal(empty.ok, false);
  assert.equal(empty.stage, 'validate');
  assert.equal(empty.validation?.ok, false);
  assert.ok((empty.validation?.errors ?? 0) >= 2);
  assert.notEqual(empty.code, null);

  const traversal = tools.importDocument({ text: SKILL_OK, files: [{ path: '../escape.js', content: 'x' }], ...base });
  assert.equal(traversal.ok, false);
  assert.equal(traversal.code, 'E_SKILL_DOC_FILE_PATH');
  assert.equal(traversal.validation?.diagnostics.some((item) => item.code === 'E_SKILL_DOC_FILE_PATH'), true);

  const absolute = tools.importDocument({ text: SKILL_OK, files: [{ path: '/abs.js', content: 'x' }], ...base });
  assert.equal(absolute.ok, false);
  assert.equal(absolute.code, 'E_SKILL_DOC_FILE_PATH');

  const duplicate = tools.importDocument({
    text: SKILL_OK,
    files: [{ path: 'docs/guide.md', content: 'x' }, { path: 'docs/guide.md', content: 'y' }],
    ...base,
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, 'E_SKILL_REWRITE_INPUT');
  assert.equal(duplicate.validation, null);

  const throwingFiles = [{
    path: 'docs/guide.md',
    get content(): string { throw 'raw document failure'; },
  }];
  const thrown = tools.importDocument({
    text: SKILL_OK, files: throwingFiles, platform: 'p', category: 'c',
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.stage, 'validate');
  assert.equal(thrown.code, NODE_ERRORS.SKILL2SKILLS_INPUT);
  assert.equal(thrown.detail?.includes('raw document failure'), true);

  const reserved = tools.importDocument({
    text: SKILL_OK, files: [...SKILL_FILES, { path: 'SKILL.md', content: 'x' }], ...base,
  });
  assert.equal(reserved.ok, false);
  assert.equal(reserved.code, NODE_ERRORS.SKILL2SKILLS_INPUT);
  assert.equal(reserved.validation?.ok, true);

  const simple = '---\nname: demo-skill\ndescription: Fetch orders\n---\n\n1. Fetch the orders\n2. Report the summary\n';
  const failure = tools.importDocument({
    text: simple,
    files: [{ path: 'data', content: 'x' }, { path: 'data/child.js', content: 'y' }],
    ...base,
  });
  assert.equal(failure.ok, false);
  assert.equal(failure.stage, 'validate');
  assert.equal(wiki.list().length, 0);
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('importDocument keeps the nine-stage review refusals for unapproved and self-reviewed skills', () => {
  const before = residue();
  const wiki = new __skills.SkillWiki();
  const tools = createSkill2Skills({ wiki, author: 'alice' });
  const base = { text: SKILL_OK, files: SKILL_FILES, platform: 'p', category: 'c', lift: { withSkill: 1, without: 0 } };

  const notApproved = tools.importDocument(base);
  assert.equal(notApproved.ok, false);
  assert.equal(notApproved.stage, 'review');
  assert.equal(notApproved.code, 'E_SKILL_REVIEW_REQUIRED');
  assert.equal(notApproved.reviewId !== null, true);
  assert.equal(notApproved.stages.find((stage) => stage.stage === 'review')?.ok, false);

  const selfReview = tools.importDocument({ ...base, approve: true, actor: 'alice' });
  assert.equal(selfReview.ok, false);
  assert.equal(selfReview.stage, 'review');
  assert.equal(selfReview.code, 'E_REVIEW_SELF_REVIEW');
  assert.equal(wiki.list().length, 0);
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('createSkill2Skills delegates the validation-gated trace optimizer', async () => {
  const before = residue();
  const wiki = new __skills.SkillWiki();
  const tools = createSkill2Skills({ wiki });
  const base = '---\nname: demo\ndescription: demo\n---\n\n1. Plan\n2. Apply\n';
  const traces = [
    { steps: ['Plan', 'Apply', 'Verify'], score: 0.9 },
    { steps: ['Plan', 'Guess'], score: 0.1 },
  ];
  const result = await tools.optimizeFromTraces({
    text: base,
    traces,
    heldOut: ['case'],
    evaluator: ({ text }: { text: string }) => (text.includes('Verify') ? 0.8 : 0.3),
  });
  assert.equal(result.improved, true);
  assert.equal(result.text.includes('Verify'), true);
  assert.ok(result.accepted.length >= 1);
  await assert.rejects(tools.optimizeFromTraces(null), (error: unknown) =>
    ['E_SKILL_REWRITE_TRACE', 'E_SKILL_REWRITE_INPUT'].includes((error as { code?: string }).code ?? ''));
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('importDocument refuses a document with dangling link or script references', () => {
  const wiki = new __skills.SkillWiki();
  const tools = createSkill2Skills({ wiki });
  const result: Skill2SkillsImportResult = tools.importDocument({
    text: SKILL_OK,
    files: [],
    platform: 'p',
    category: 'c',
    approve: true,
    actor: 'bob',
    lift: { withSkill: 1, without: 0 },
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'validate');
  assert.equal(result.validation?.diagnostics.some((item) => item.code === 'E_SKILL_DOC_SCRIPT_MISSING'), true);
});
