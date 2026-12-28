import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SKILL_OAK_ERRORS, SkillOakError, assertSkillOakPort, oakSkill, runOakSkillStep,
} from '../../dist/skills/index.js';
import type { OakKernelPort, OakKernelToolResult } from '@agentix-e/operon-specs';

const TOOLS = [
  Object.freeze({
    name: 'cheap_stays', accepts: 'Any', returns: 'RowSet',
    params: Object.freeze(['budget']), kernelId: 'k-1', generation: 3,
  }),
  Object.freeze({
    name: 'best_host', accepts: 'EntitySet', returns: 'RowSet',
    params: Object.freeze([]), kernelId: 'k-1', generation: 3,
  }),
];

function makePort(
  calls: Array<{ name: string; input: unknown; options: unknown }>,
  result: OakKernelToolResult = { ok: true, kind: 'rows', value: [] },
): OakKernelPort {
  return {
    contract: 'operon.oak.port/1',
    list: () => TOOLS,
    execute(name: string, input: unknown, options?: { readonly slots?: Record<string, unknown> }) {
      calls.push({ name, input, options });
      return result;
    },
  } as OakKernelPort;
}

const isOakSkillError = (code: string) => (error: unknown): boolean =>
  error instanceof SkillOakError && error.code === code;

test('assertSkillOakPort validates the port contract structurally', () => {
  const port = makePort([]);
  assert.equal(assertSkillOakPort(port), port);
  assert.throws(() => assertSkillOakPort(null), isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
  assert.throws(() => assertSkillOakPort({ contract: 'nope', list: () => [], execute: () => ({ ok: true }) }),
    isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
  assert.throws(() => assertSkillOakPort({ contract: 'operon.oak.port/1', list: () => [] }),
    isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
  assert.throws(() => assertSkillOakPort({ contract: 'operon.oak.port/1', execute: () => ({ ok: true }) }),
    isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
});

test('oakSkill binds every kernel function or a named subset as skill steps', () => {
  const port = makePort([]);
  const all = oakSkill(port);
  const anonymous = oakSkill(port, {});
  assert.equal(anonymous.name, 'oak-kernel');
  assert.equal(anonymous.steps.length, 2);
  assert.equal(all.name, 'oak-kernel');
  assert.deepEqual(all.steps, [
    {
      op: 'oak', tool: 'cheap_stays', accepts: 'Any', returns: 'RowSet',
      params: ['budget'], kernelId: 'k-1', generation: 3,
    },
    {
      op: 'oak', tool: 'best_host', accepts: 'EntitySet', returns: 'RowSet',
      params: [], kernelId: 'k-1', generation: 3,
    },
  ]);
  assert.match(String(all.digest), /^[0-9a-f]{64}$/);

  const subset = oakSkill(port, { name: 'stay-skill', tools: ['best_host'] });
  assert.equal(subset.name, 'stay-skill');
  assert.deepEqual(subset.steps.map((step) => step.tool), ['best_host']);
  assert.match(String(subset.digest), /^[0-9a-f]{64}$/);
  assert.notEqual(subset.digest, all.digest);
});

test('oakSkill refuses unknown tools and malformed options', () => {
  const port = makePort([]);
  assert.throws(() => oakSkill(port, { tools: ['missing'] }),
    (error: unknown) => error instanceof SkillOakError && error.code === SKILL_OAK_ERRORS.E_SKILL_OAK_TOOL
      && Array.isArray(error.details.available) && (error.details.available as string[]).includes('cheap_stays'));
  assert.throws(() => oakSkill(port, 'bad'), isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
  assert.throws(() => oakSkill(port, { name: ' ' }), isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
  assert.throws(() => oakSkill(port, { name: 5 }), isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
  assert.throws(() => oakSkill(port, { tools: 'x' }), isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
  assert.throws(() => oakSkill(port, { tools: ['ok', ''] }), isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
  assert.throws(() => oakSkill(port, { tools: [5] }), isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
  assert.throws(() => oakSkill({ contract: 'nope' }),
    isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
});

test('runOakSkillStep executes one oak step through the port and refuses other steps', () => {
  const calls: Array<{ name: string; input: unknown; options: unknown }> = [];
  const port = makePort(calls);
  const result = runOakSkillStep(port, { op: 'oak', tool: 'cheap_stays' }, { city: 'Shanghai' }, { slots: { budget: 300 } });
  assert.deepEqual(result, { ok: true, kind: 'rows', value: [] });
  assert.deepEqual(calls, [{ name: 'cheap_stays', input: { city: 'Shanghai' }, options: { slots: { budget: 300 } } }]);

  const defaults = runOakSkillStep(port, { op: 'oak', tool: 'best_host' }, null);
  assert.equal(defaults.ok, true);
  assert.deepEqual(calls[1], { name: 'best_host', input: null, options: undefined });

  assert.throws(() => runOakSkillStep(port, null, null), isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_TOOL));
  assert.throws(() => runOakSkillStep(port, { op: 'fetch', tool: 'cheap_stays' }, null),
    isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_TOOL));
  assert.throws(() => runOakSkillStep(port, { op: 'oak', tool: '' }, null),
    isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_TOOL));
  assert.throws(() => runOakSkillStep(port, { op: 'oak' }, null),
    isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_TOOL));
  assert.throws(() => runOakSkillStep({ contract: 'nope' }, { op: 'oak', tool: 'x' }, null),
    isOakSkillError(SKILL_OAK_ERRORS.E_SKILL_OAK_PORT));
});
