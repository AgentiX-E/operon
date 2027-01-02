import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

const diagnostic = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  code: 'E_SKILL_DOC_WHITESPACE',
  severity: 'warning',
  path: 'line:3',
  ...overrides,
});

const plan = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'operon.skill.rewrite/1',
  operation: 'optimize',
  skillName: 'demo-skill',
  diagnostics: [diagnostic()],
  instruction: 'Trim trailing whitespace',
  maxChars: 50000,
  maxSteps: 32,
  ...overrides,
});

const result = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'operon.skill.rewrite/1',
  skillName: 'demo-skill',
  text: '---\nname: demo-skill\ndescription: demo\n---\n\n1. Run\n',
  files: [{ path: 'scripts/run.js', content: 'function run() {}\n' }],
  ...overrides,
});

test('skill rewrite contract exposes frozen vocabularies and exactly twenty-four diagnostics', () => {
  assert.equal(specs.SKILL_REWRITE_SCHEMA, 'operon.skill.rewrite/1');
  assert.deepEqual([...specs.SKILL2SKILLS_OPERATIONS], ['validate', 'fix', 'optimize', 'extend', 'import']);
  assert.deepEqual([...specs.SKILL_REWRITE_OPERATIONS], ['optimize', 'extend']);
  assert.equal(specs.SKILL_DOC_DIAGNOSTICS.length, 24);
  assert.equal(new Set(specs.SKILL_DOC_DIAGNOSTICS).size, 24);
  assert.equal(specs.SKILL_DOC_DIAGNOSTICS.filter((code) => code.startsWith('E_SKILL_DOC_INJECTION_')).length, 5);
  for (const code of specs.SKILL_DOC_DIAGNOSTICS) assert.match(code, /^E_SKILL_DOC_[A-Z_]+$/);
  assert.deepEqual([...specs.SKILL_DOC_SEVERITIES], ['error', 'warning']);
  assert.equal(Object.isFrozen(specs.SKILL_DOC_DIAGNOSTICS), true);
  assert.equal(Object.isFrozen(specs.SKILL_REWRITE_ERRORS), true);
  assert.equal(specs.SKILL_REWRITE_ERRORS.NAME, 'E_SKILL_REWRITE_NAME');
  assert.equal(specs.SKILL_REWRITE_ERRORS.REWRITER, 'E_SKILL_REWRITER');
  assert.equal(specs.SKILL_REWRITE_LIMITS.nameChars, 64);
  assert.equal(specs.SKILL_REWRITE_LIMITS.textChars, 200000);
});

test('normalizeSkillRewritePlan normalizes and freezes a full plan', () => {
  const normalized = specs.normalizeSkillRewritePlan(plan());
  assert.equal(normalized.schema, 'operon.skill.rewrite/1');
  assert.equal(normalized.operation, 'optimize');
  assert.equal(normalized.skillName, 'demo-skill');
  assert.equal(normalized.instruction, 'Trim trailing whitespace');
  assert.equal(normalized.maxChars, 50000);
  assert.equal(normalized.maxSteps, 32);
  assert.equal(normalized.diagnostics.length, 1);
  assert.equal(normalized.diagnostics[0]!.path, 'line:3');
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.diagnostics), true);
  assert.equal(Object.isFrozen(normalized.diagnostics[0]!), true);
});

test('normalizeSkillRewritePlan applies defaults and accepts extend', () => {
  const normalized = specs.normalizeSkillRewritePlan({
    schema: 'operon.skill.rewrite/1', operation: 'extend', skillName: 'a-1', diagnostics: [],
  });
  assert.equal(normalized.operation, 'extend');
  assert.equal(normalized.maxChars, 200000);
  assert.equal(normalized.maxSteps, 64);
  assert.equal('instruction' in normalized, false);
  assert.equal(normalized.diagnostics.length, 0);
  const bare = specs.normalizeSkillRewritePlan({
    schema: 'operon.skill.rewrite/1', operation: 'optimize', skillName: 'a-1', diagnostics: [],
    instruction: '',
  });
  assert.equal(bare.instruction, '');
});

test('normalizeSkillRewritePlan rejects every malformed field with closed diagnostics', () => {
  assert.throws(() => specs.normalizeSkillRewritePlan(null), TypeError);
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({ extra: 1 })), /unknown field extra/);
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({ schema: 'operon.other/1' })), /schema/);
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({ operation: 'delete' })), /operation/);
  for (const skillName of [1, '', 'Demo', 'demo_skill', 'a--b', 'a'.repeat(65)]) {
    assert.throws(() => specs.normalizeSkillRewritePlan(plan({ skillName })), /skillName/);
  }
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({ diagnostics: 'none' })), /diagnostics must be an array/);
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({
    diagnostics: Array.from({ length: 65 }, () => diagnostic()),
  })), /too many/);
});

test('normalizeSkillRewritePlan rejects malformed diagnostics', () => {
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({ diagnostics: [null] })), /must be an object/);
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({
    diagnostics: [diagnostic({ extra: 1 })],
  })), /unknown field extra/);
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({
    diagnostics: [diagnostic({ code: 'E_SKILL_DOC_NOPE' })],
  })), /SKILL_DOC_DIAGNOSTICS/);
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({
    diagnostics: [diagnostic({ severity: 'fatal' })],
  })), /severity/);
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({
    diagnostics: [diagnostic({ path: 7 })],
  })), /path must be a string/);
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({
    diagnostics: [diagnostic({ path: 'p'.repeat(257) })],
  })), /path is too long/);
});

test('normalizeSkillRewritePlan bounds instructions and budgets', () => {
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({ instruction: 9 })), /instruction/);
  assert.throws(() => specs.normalizeSkillRewritePlan(plan({ instruction: 'x'.repeat(2001) })), /instruction/);
  for (const maxChars of [0, -1, 1.5, 200001, 'x']) {
    assert.throws(() => specs.normalizeSkillRewritePlan(plan({ maxChars })), /maxChars/);
  }
  for (const maxSteps of [0, 65, 1.2, 'x']) {
    assert.throws(() => specs.normalizeSkillRewritePlan(plan({ maxSteps })), /maxSteps/);
  }
});

test('normalizeSkillRewriteResult accepts a full result and freezes it', () => {
  const normalized = specs.normalizeSkillRewriteResult(result(), { expectedName: 'demo-skill' });
  assert.equal(normalized.skillName, 'demo-skill');
  assert.equal(normalized.files!.length, 1);
  assert.equal(normalized.files![0]!.path, 'scripts/run.js');
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.files), true);
  assert.equal(Object.isFrozen(normalized.files![0]!), true);
  const bare = specs.normalizeSkillRewriteResult(result({ files: undefined }));
  assert.equal('files' in bare, false);
  assert.equal(specs.normalizeSkillRewriteResult(result()).files!.length, 1);
});

test('normalizeSkillRewriteResult refuses a renamed skill', () => {
  assert.throws(
    () => specs.normalizeSkillRewriteResult(result({ skillName: 'other-skill' }), { expectedName: 'demo-skill' }),
    /renamed the skill from demo-skill to other-skill/,
  );
  assert.throws(
    () => specs.normalizeSkillRewriteResult(result(), { expectedName: 'Bad Name' }),
    /expectedName/,
  );
  assert.throws(() => specs.normalizeSkillRewriteResult(result(), { extra: true } as never), /unknown field/);
  assert.throws(() => specs.normalizeSkillRewriteResult(result(), null as never), /options/);
});

test('normalizeSkillRewriteResult rejects malformed shapes and files', () => {
  assert.throws(() => specs.normalizeSkillRewriteResult(null), /must be an object/);
  assert.throws(() => specs.normalizeSkillRewriteResult(result({ extra: 1 })), /unknown field/);
  assert.throws(() => specs.normalizeSkillRewriteResult(result({ schema: 'x' })), /schema/);
  assert.throws(() => specs.normalizeSkillRewriteResult(result({ skillName: 'Bad' })), /skillName/);
  assert.throws(() => specs.normalizeSkillRewriteResult(result({ text: 5 })), /text must be a string/);
  assert.throws(() => specs.normalizeSkillRewriteResult(result({ text: '   ' })), /must not be empty/);
  assert.throws(() => specs.normalizeSkillRewriteResult(result({ text: 'x'.repeat(200001) })), /too long/);
  assert.throws(() => specs.normalizeSkillRewriteResult(result({ files: {} })), /files must be an array/);
  assert.throws(() => specs.normalizeSkillRewriteResult(result({
    files: Array.from({ length: 65 }, (_, i) => ({ path: `f${i}.js`, content: '' })),
  })), /too many entries/);
});

test('normalizeSkillRewriteResult rejects unsafe, duplicate and malformed files', () => {
  const badFiles = [
    [{ path: 1, content: 'x' }],
    [{ path: 'a.js', content: 'x', extra: 1 }],
    [{ path: '/abs.js', content: 'x' }],
    [{ path: '../escape.js', content: 'x' }],
    [{ path: 'a\\b.js', content: 'x' }],
    [{ path: 'a//b.js', content: 'x' }],
    [{ path: 'a/./b.js', content: 'x' }],
    [{ path: '', content: 'x' }],
    [{ path: `${'p'.repeat(300)}.js`, content: 'x' }],
    [{ path: 'a.js', content: 5 }],
    [{ path: 'a.js', content: 'x'.repeat(200001) }],
    [{ path: 'a.js', content: 'x' }, { path: 'a.js', content: 'y' }],
  ];
  for (const files of badFiles) {
    assert.throws(() => specs.normalizeSkillRewriteResult(result({ files })), TypeError);
  }
});
