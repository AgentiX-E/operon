import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_SUITE_ERRORS,
  RESOURCE2SKILL_PLAN_SYSTEM,
  RESOURCE2SKILL_SOURCE_SHA256,
  RESOURCE2SKILL_TASKS_SCHEMA,
  RESOURCE2SKILL_TASKS_SOURCE,
  bindResource2SkillCapabilityTasks,
  buildResource2SkillPlanMessages,
  runResource2SkillCapabilityArm,
  scoreResource2SkillPlan,
  selectResource2SkillTasks,
} from '../dist/index.js';

// Fixtures mirror the official microsoft/Resource2Skill files at pinned commit
// 1d562f932f65a7fe7ecfc40f946ad97b4b4dc866 (retrieved 2026-12-26):
//   examples/case_prompts.json            one official task prompt per domain
//   domains/<domain>/capabilities.json    declared verbs + tier_to_verbs
const CASE_PROMPTS = {
  blender: 'Build a moody product hero scene with stacked books and a lit candle on a tabletop. Save and STOP.',
  excel: 'Build a 4-sheet manufacturing defects workbook with Summary, Defect Log, Products, and Production Lines. Save and STOP.',
  ppt: 'Build an 8-slide strategy deck for a renewable energy startup called Dune Renewables. Save and STOP.',
  reaper: 'Compose a 24-bar psychedelic rock track in G minor at 150 BPM with drums and a rendered WAV. Save and STOP.',
  web: 'Build a one-page landing site for a neighborhood arts nonprofit called Quartz. Save and STOP.',
};

const CAPABILITIES = {
  blender: {
    domain: 'blender',
    verbs: ['apply_skill_via_legacy'],
    tier_to_verbs: {
      T1: [], T2: [], T3: ['apply_skill_via_legacy'], T4: ['apply_skill_via_legacy'], T5: ['apply_skill_via_legacy'],
    },
    reference_only_supported: true,
    notes: 'T1/T2 are reference-only; T3/T4/T5 invoke apply_skill_via_legacy.',
  },
  excel: {
    domain: 'excel',
    verbs: ['init_workbook', 'apply_component', 'add_sheet_from_shell', 'init_from_archetype'],
    tier_to_verbs: {
      T1: [], T2: [], T3: ['apply_component'], T4: ['add_sheet_from_shell'], T5: ['init_from_archetype'],
    },
    reference_only_supported: true,
    notes: 'T1/T2 are reference-only (tokens / formula snippets). T3 applies a component.',
  },
  ppt: {
    domain: 'ppt',
    verbs: ['apply_skill_via_legacy'],
    tier_to_verbs: {
      T1: [], T2: [], T3: ['apply_skill_via_legacy'], T4: ['apply_skill_via_legacy'], T5: ['apply_skill_via_legacy'],
    },
    reference_only_supported: true,
    notes: 'T1/T2 are reference-only; T3/T4/T5 invoke apply_skill_via_legacy.',
  },
  reaper: {
    domain: 'reaper',
    verbs: ['apply_skill_via_legacy'],
    tier_to_verbs: {
      T1: [], T2: [], T3: ['apply_skill_via_legacy'], T4: ['apply_skill_via_legacy'], T5: ['apply_skill_via_legacy'],
    },
    reference_only_supported: true,
    notes: 'T1/T2 are reference-only; T3/T4/T5 invoke apply_skill_via_legacy.',
  },
  web: {
    domain: 'web',
    verbs: ['init_workspace', 'write_project_file', 'apply_component_into_workspace', 'init_site_from_archetype'],
    tier_to_verbs: {
      T1: [], T2: [], T3: ['apply_component_into_workspace'], T4: ['apply_component_into_workspace'], T5: ['init_site_from_archetype'],
    },
    reference_only_supported: true,
    notes: 'T1/T2 are reference-only (design tokens / CSS snippets). T3/T4 write a component file.',
  },
};

const INPUT = COMPETITOR_SUITE_ERRORS.INPUT;

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return null;
};

const bind = (overrides?: { casePrompts?: unknown; capabilities?: unknown }) =>
  bindResource2SkillCapabilityTasks({
    casePrompts: overrides?.casePrompts ?? CASE_PROMPTS,
    capabilities: overrides?.capabilities ?? CAPABILITIES,
  });

function withoutNotes(caps: typeof CAPABILITIES, domain: keyof typeof CAPABILITIES) {
  const copy = { ...caps[domain] } as Record<string, unknown>;
  delete copy.notes;
  return { ...caps, [domain]: copy };
}

function requiredVerbFor(domain: string, tier: string): string {
  const tiers = (CAPABILITIES as unknown as Record<string, { tier_to_verbs: Record<string, string[]> }>)[domain]!
    .tier_to_verbs;
  return tiers[tier]![0]!;
}

interface Reply { content: string; tokens: number }

function makeChat(
  handler: (domain: string, tier: string, call: number) => Reply | Error | string,
) {
  const state = { calls: 0 };
  return {
    state,
    async chat(messages: readonly { role: string; content: string }[]) {
      state.calls += 1;
      const lines = messages[1]!.content.split('\n');
      const domain = lines[0]!.replace('Domain: ', '');
      const tier = lines[1]!.replace('Tier: ', '');
      const reply = handler(domain, tier, state.calls);
      if (reply instanceof Error) throw reply;
      if (typeof reply === 'string') throw reply;
      return { content: reply.content, usage: { totalTokens: reply.tokens } };
    },
  };
}

const passReply = (domain: string, tier: string): Reply => ({
  content: JSON.stringify({ steps: [{ verb: requiredVerbFor(domain, tier), purpose: 'apply the required capability' }] }),
  tokens: 12,
});

test('binds one capability task per executable tier and records reference-only tiers', () => {
  const binding = bind();
  assert.equal(binding.schema, RESOURCE2SKILL_TASKS_SCHEMA);
  assert.equal(binding.repository, 'microsoft/Resource2Skill');
  assert.equal(binding.commit, RESOURCE2SKILL_TASKS_SOURCE.commit);
  assert.equal(binding.commit, '1d562f932f65a7fe7ecfc40f946ad97b4b4dc866');
  assert.equal(RESOURCE2SKILL_SOURCE_SHA256.casePrompts.length, 64);
  assert.equal(RESOURCE2SKILL_SOURCE_SHA256.capabilities.web.length, 64);

  // Five domains x T3..T5 are executable; T1/T2 of every domain are reference-only.
  assert.equal(binding.tasks.length, 15);
  assert.equal(binding.referenceOnly.length, 10);
  assert.deepEqual(
    binding.referenceOnly.map((entry) => `${entry.domain}:${entry.tier}`),
    [
      'blender:T1', 'blender:T2', 'excel:T1', 'excel:T2', 'ppt:T1', 'ppt:T2',
      'reaper:T1', 'reaper:T2', 'web:T1', 'web:T2',
    ],
  );

  const webT3 = binding.tasks.find((task) => task.taskId === 'resource2skill:web:T3')!;
  assert.equal(webT3.domain, 'web');
  assert.equal(webT3.tier, 'T3');
  assert.equal(webT3.prompt, CASE_PROMPTS.web);
  assert.equal(webT3.notes, CAPABILITIES.web.notes);
  assert.deepEqual([...webT3.allowedVerbs], CAPABILITIES.web.verbs);
  assert.deepEqual([...webT3.requiredVerbs], ['apply_component_into_workspace']);
  assert.match(webT3.promptDigest, /^[0-9a-f]{64}$/);

  const excelT4 = binding.tasks.find((task) => task.taskId === 'resource2skill:excel:T4')!;
  assert.deepEqual([...excelT4.requiredVerbs], ['add_sheet_from_shell']);
  assert.equal(binding.tasks.filter((task) => task.domain === 'reaper').length, 3);
  assert.match(binding.digest, /^[0-9a-f]{64}$/);
  assert.match(binding.sourceDigest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(binding), true);
  assert.equal(Object.isFrozen(binding.tasks), true);
  assert.equal(Object.isFrozen(webT3), true);
  assert.equal(Object.isFrozen(webT3.allowedVerbs), true);
  assert.equal(Object.isFrozen(webT3.requiredVerbs), true);

  // Same inputs bind to the same digest.
  assert.equal(bind().digest, binding.digest);
});

test('binds a capability set without notes as null notes and refuses non-string notes', () => {
  const binding = bind({ capabilities: withoutNotes(CAPABILITIES, 'web') });
  const webT3 = binding.tasks.find((task) => task.taskId === 'resource2skill:web:T3')!;
  assert.equal(webT3.notes, null);
  assert.equal(bind().tasks.find((task) => task.taskId === 'resource2skill:web:T3')!.notes, CAPABILITIES.web.notes);

  assert.equal(codeOf(() => bind({
    capabilities: { ...CAPABILITIES, web: { ...CAPABILITIES.web, notes: 7 } },
  })), INPUT);
});

test('refuses prompt or capability sets that do not cover exactly the five domains', () => {
  const { web: _web, ...promptsMissing } = CASE_PROMPTS;
  assert.equal(codeOf(() => bind({ casePrompts: promptsMissing })), INPUT);
  assert.equal(codeOf(() => bind({ casePrompts: { ...CASE_PROMPTS, web: '   ' } })), INPUT);
  assert.equal(codeOf(() => bind({ casePrompts: { ...CASE_PROMPTS, extra: 'x' } })), INPUT);
  assert.equal(codeOf(() => bind({ casePrompts: { ...CASE_PROMPTS, web: 42 } })), INPUT);

  const { reaper: _reaper, ...capsMissing } = CAPABILITIES;
  assert.equal(codeOf(() => bind({ capabilities: capsMissing })), INPUT);
  assert.equal(codeOf(() => bind({ capabilities: { ...CAPABILITIES, extra: CAPABILITIES.web } })), INPUT);
  assert.equal(codeOf(() => bind({ capabilities: { ...CAPABILITIES, ppt: 'not an object' } })), INPUT);

  assert.equal(codeOf(() => bindResource2SkillCapabilityTasks(null)), INPUT);
  assert.equal(codeOf(() => bindResource2SkillCapabilityTasks({ casePrompts: 'x', capabilities: CAPABILITIES })), INPUT);
});

test('refuses an empty-verb tier when the domain does not support reference-only skills', () => {
  const capabilities = {
    ...CAPABILITIES,
    blender: { ...CAPABILITIES.blender, reference_only_supported: false },
  };
  assert.throws(
    () => bind({ capabilities }),
    (error: { code?: string; message?: string }) =>
      error.code === INPUT && /reference-only/.test(error.message ?? ''),
  );
});

test('refuses capability payloads that drift through the shared normalizer', () => {
  const drift = {
    ...CAPABILITIES,
    excel: {
      ...CAPABILITIES.excel,
      tier_to_verbs: { ...CAPABILITIES.excel.tier_to_verbs, T5: ['undeclared_verb'] },
    },
  };
  assert.equal(codeOf(() => bind({ capabilities: drift })), INPUT);
  assert.equal(codeOf(() => bind({ capabilities: { ...CAPABILITIES, ppt: CAPABILITIES.web } })), INPUT);
});

test('selects capability tasks round-robin across domains and refuses bad limits', () => {
  const binding = bind();
  assert.deepEqual(selectResource2SkillTasks(binding.tasks, null), [...binding.tasks]);
  const all = selectResource2SkillTasks(binding.tasks, null);
  assert.equal(Object.isFrozen(all), true);

  const five = selectResource2SkillTasks(binding.tasks, 5);
  assert.deepEqual(
    five.map((task) => task.taskId),
    [
      'resource2skill:blender:T3', 'resource2skill:excel:T3', 'resource2skill:ppt:T3',
      'resource2skill:reaper:T3', 'resource2skill:web:T3',
    ],
  );
  const eight = selectResource2SkillTasks(binding.tasks, 8);
  assert.deepEqual(
    eight.slice(5).map((task) => task.taskId),
    ['resource2skill:blender:T4', 'resource2skill:excel:T4', 'resource2skill:ppt:T4'],
  );
  assert.equal(Object.isFrozen(eight), true);

  // Skewed task lists: a domain without tasks is skipped; the last tier fills up.
  const skewed = binding.tasks.filter((task) => task.domain !== 'web');
  assert.deepEqual(
    selectResource2SkillTasks(skewed, 5).map((task) => task.taskId),
    [
      'resource2skill:blender:T3', 'resource2skill:excel:T3', 'resource2skill:ppt:T3',
      'resource2skill:reaper:T3', 'resource2skill:blender:T4',
    ],
  );
  const fifteen = selectResource2SkillTasks(binding.tasks, 15);
  assert.equal(fifteen.length, 15);
  assert.equal(new Set(fifteen.map((task) => task.taskId)).size, 15);

  assert.equal(codeOf(() => selectResource2SkillTasks(binding.tasks, 16)), INPUT);
  assert.equal(codeOf(() => selectResource2SkillTasks(binding.tasks, 0)), INPUT);
  assert.equal(codeOf(() => selectResource2SkillTasks(binding.tasks, 2.5)), INPUT);
});

test('builds deterministic plan messages with the task, allowed verbs and notes', () => {
  const task = bind().tasks.find((entry) => entry.taskId === 'resource2skill:web:T3')!;
  const messages = buildResource2SkillPlanMessages(task);
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.role, 'system');
  assert.equal(messages[0]!.content, RESOURCE2SKILL_PLAN_SYSTEM);
  assert.match(RESOURCE2SKILL_PLAN_SYSTEM, /JSON/);
  assert.match(RESOURCE2SKILL_PLAN_SYSTEM, /never invent a verb/);
  assert.equal(messages[1]!.role, 'user');
  const user = messages[1]!.content;
  assert.deepEqual(user.split('\n'), [
    'Domain: web',
    'Tier: T3',
    `Capability notes: ${CAPABILITIES.web.notes}`,
    'Allowed verbs: init_workspace, write_project_file, apply_component_into_workspace, init_site_from_archetype',
    `Task: ${CASE_PROMPTS.web}`,
  ]);
  assert.equal(Object.isFrozen(messages), true);
  assert.equal(Object.isFrozen(messages[0]), true);

  // A task without notes omits the notes line.
  const noNotes = bind({ capabilities: withoutNotes(CAPABILITIES, 'blender') }).tasks[0]!;
  assert.deepEqual(buildResource2SkillPlanMessages(noNotes)[1]!.content.split('\n'), [
    'Domain: blender',
    'Tier: T3',
    'Allowed verbs: apply_skill_via_legacy',
    `Task: ${CASE_PROMPTS.blender}`,
  ]);
});

test('scores a plan that covers the required verbs and allows other declared verbs', () => {
  const task = bind().tasks.find((entry) => entry.taskId === 'resource2skill:web:T3')!;
  const verdict = scoreResource2SkillPlan(
    task,
    JSON.stringify({
      steps: [
        { verb: 'init_workspace', purpose: 'start the workspace' },
        { verb: 'apply_component_into_workspace' },
      ],
    }),
  );
  assert.equal(verdict.passed, true);
  assert.equal(verdict.reason, 'ok');
  assert.deepEqual([...verdict.missingVerbs], []);
  assert.deepEqual([...verdict.unknownVerbs], []);
  assert.equal(verdict.steps.length, 2);
  assert.equal(verdict.steps[0]!.verb, 'init_workspace');
  assert.equal(verdict.steps[0]!.purpose, 'start the workspace');
  assert.equal(verdict.steps[1]!.purpose, null);
  assert.equal(Object.isFrozen(verdict), true);
  assert.equal(Object.isFrozen(verdict.steps), true);
  assert.equal(Object.isFrozen(verdict.steps[0]), true);

  const fenced = scoreResource2SkillPlan(
    task,
    '```json\n{"steps":[{"verb":"apply_component_into_workspace","purpose":"x"}]}\n```',
  );
  assert.equal(fenced.passed, true);
  assert.equal(fenced.reason, 'ok');
  const plainFence = scoreResource2SkillPlan(
    task,
    '  ```\n{"steps":[{"verb":"apply_component_into_workspace"}]}\n```  ',
  );
  assert.equal(plainFence.passed, true);
});

test('rejects unknown verbs, missing verbs and malformed plans with distinct reasons', () => {
  const task = bind().tasks.find((entry) => entry.taskId === 'resource2skill:web:T3')!;

  const unknown = scoreResource2SkillPlan(task, JSON.stringify({
    steps: [{ verb: 'apply_component_into_workspace' }, { verb: 'teleport' }],
  }));
  assert.equal(unknown.passed, false);
  assert.equal(unknown.reason, 'unknown-verb');
  assert.deepEqual([...unknown.unknownVerbs], ['teleport']);
  assert.deepEqual([...unknown.missingVerbs], []);

  // Unknown verbs win over missing required verbs, and unknown verbs dedupe.
  const both = scoreResource2SkillPlan(task, JSON.stringify({
    steps: [{ verb: 'teleport' }, { verb: 'teleport' }],
  }));
  assert.equal(both.reason, 'unknown-verb');
  assert.deepEqual([...both.unknownVerbs], ['teleport']);
  assert.deepEqual([...both.missingVerbs], ['apply_component_into_workspace']);

  const missing = scoreResource2SkillPlan(task, JSON.stringify({
    steps: [{ verb: 'write_project_file', purpose: 'x' }],
  }));
  assert.equal(missing.passed, false);
  assert.equal(missing.reason, 'missing-verb');
  assert.deepEqual([...missing.missingVerbs], ['apply_component_into_workspace']);

  // Non-string responses and unparsable text are invalid JSON.
  for (const content of [undefined, 42, '', 'not json', '```json\nno closing fence']) {
    const verdict = scoreResource2SkillPlan(task, content);
    assert.equal(verdict.passed, false);
    assert.equal(verdict.reason, 'invalid-json');
    assert.equal(verdict.steps.length, 0);
    assert.equal(verdict.unknownVerbs.length, 0);
    assert.equal(verdict.missingVerbs.length, 0);
  }

  // Parsed JSON that is not a non-empty step list is an invalid shape.
  for (const content of [
    '[]',
    '{}',
    '{"steps":[]}',
    '{"steps":"x"}',
    '{"steps":[null]}',
    '{"steps":[{"purpose":"x"}]}',
    '{"steps":[{"verb":"  "}]}',
    '{"steps":[{"verb":"apply_component_into_workspace","purpose":7}]}',
  ]) {
    const verdict = scoreResource2SkillPlan(task, content);
    assert.equal(verdict.passed, false);
    assert.equal(verdict.reason, 'invalid-shape');
  }
});

test('runs the capability arm over every task and reports Wilson pass rate, tokens and cost', async () => {
  const binding = bind({ capabilities: withoutNotes(CAPABILITIES, 'web') });
  const chat = makeChat((domain, tier) => {
    if (domain === 'blender' && tier === 'T5') {
      return { content: JSON.stringify({ steps: [{ verb: 'teleport' }] }), tokens: 12 };
    }
    return passReply(domain, tier);
  });
  const arm = await runResource2SkillCapabilityArm({ tasks: binding.tasks, chat });
  assert.equal(arm.schema, 'operon.competitor-suites.resource2skill-arm/v1');
  assert.equal(arm.status, 'completed');
  assert.equal(arm.tasks, 15);
  assert.equal(arm.attempted, 15);
  assert.equal(arm.notRun, 0);
  assert.equal(arm.budgetError, null);
  assert.equal(chat.state.calls, 15);

  const failed = arm.outcomes.find((outcome) => outcome.taskId === 'resource2skill:blender:T5')!;
  assert.equal(failed.passed, false);
  assert.equal(failed.reason, 'unknown-verb');
  assert.deepEqual([...failed.unknownVerbs], ['teleport']);
  assert.deepEqual([...failed.verbs], ['teleport']);
  assert.equal(failed.stepCount, 1);
  assert.equal(failed.tokens, 12);
  assert.equal(failed.error, null);

  const passedOutcome = arm.outcomes.find((outcome) => outcome.taskId === 'resource2skill:web:T3')!;
  assert.equal(passedOutcome.passed, true);
  assert.equal(passedOutcome.reason, 'ok');
  assert.equal(passedOutcome.tokens, 12);
  // Default price: CNY 2 per million tokens.
  assert.equal(passedOutcome.costCny, 0.000024);
  assert.equal(Object.isFrozen(arm.outcomes), true);
  assert.equal(Object.isFrozen(passedOutcome), true);

  assert.equal(arm.outcomes.filter((outcome) => outcome.passed).length, 14);
  assert.equal(arm.report?.total, 15);
  assert.equal(arm.report?.passed, 14);
  assert.equal(arm.report?.suites.length, 1);
  const suite = arm.report!.suites[0]!;
  assert.equal(suite.suite, 'resource2skill-capabilities');
  assert.equal(suite.passRate, 14 / 15);
  assert.equal(suite.tokens, 180);
  assert.ok(Math.abs(suite.costCny - 0.00036) < 1e-12);
  assert.ok(suite.wilsonLower < suite.passRate && suite.passRate < suite.wilsonUpper);

  assert.deepEqual(arm.byDomain.web, { tasks: 3, attempted: 3, passed: 3, passRate: 1 });
  assert.deepEqual(arm.byDomain.blender, { tasks: 3, attempted: 3, passed: 2, passRate: 2 / 3 });
  assert.deepEqual(arm.byTier.T3, { tasks: 5, attempted: 5, passed: 5, passRate: 1 });
  assert.deepEqual(arm.byTier.T5, { tasks: 5, attempted: 5, passed: 4, passRate: 4 / 5 });
  assert.deepEqual(arm.byTier.T1, { tasks: 0, attempted: 0, passed: 0, passRate: null });
  assert.match(arm.digest, /^[0-9a-f]{64}$/);

  // Explicit price is billed into every outcome and the report.
  const priced = await runResource2SkillCapabilityArm({
    tasks: binding.tasks.slice(0, 1),
    chat: makeChat((domain, tier) => passReply(domain, tier)),
    pricePerMillionTokensCny: 4,
  });
  assert.equal(priced.outcomes[0]!.costCny, (12 * 4) / 1_000_000);
  assert.equal(priced.report?.suites[0]!.costCny, (12 * 4) / 1_000_000);
  assert.equal(priced.byDomain.blender.passed, 1);
});

test('stops the arm when the chat budget is exhausted and keeps unattempted tasks out of the report', async () => {
  const binding = bind();
  const chat = makeChat((domain, tier, call) => {
    if (call === 3) {
      const error = new Error('chat request budget of 2 is exhausted') as Error & { code?: string };
      error.code = 'E_APISKILL_BUDGET';
      return error;
    }
    return passReply(domain, tier);
  });
  const arm = await runResource2SkillCapabilityArm({ tasks: binding.tasks, chat });
  assert.equal(arm.status, 'budget-exhausted');
  assert.equal(arm.tasks, 15);
  assert.equal(arm.attempted, 2);
  assert.equal(arm.notRun, 13);
  assert.equal(arm.budgetError, 'chat request budget of 2 is exhausted');
  assert.equal(arm.outcomes.length, 2);
  assert.equal(arm.report?.total, 2);
  assert.equal(arm.report?.passed, 2);
  assert.deepEqual(arm.byDomain.blender, { tasks: 3, attempted: 2, passed: 2, passRate: 1 });
  assert.deepEqual(arm.byDomain.web, { tasks: 3, attempted: 0, passed: 0, passRate: null });

  // An exhausted budget on the first call leaves no report at all.
  const immediate = makeChat(() => {
    const error = new Error('chat token budget of 1 is exhausted') as Error & { code?: string };
    error.code = 'E_APISKILL_BUDGET';
    return error;
  });
  const empty = await runResource2SkillCapabilityArm({ tasks: binding.tasks, chat: immediate });
  assert.equal(empty.status, 'budget-exhausted');
  assert.equal(empty.attempted, 0);
  assert.equal(empty.notRun, 15);
  assert.equal(empty.report, null);
  assert.equal(empty.outcomes.length, 0);
  assert.equal(empty.byDomain.blender.passRate, null);
});

test('records request errors per outcome without aborting the arm', async () => {
  const binding = bind();
  const chat = makeChat((domain, tier, call) => {
    if (call === 2) return new Error('socket hang up');
    if (call === 4) return 'raw provider failure';
    return passReply(domain, tier);
  });
  const arm = await runResource2SkillCapabilityArm({ tasks: binding.tasks, chat });
  assert.equal(arm.status, 'completed');
  assert.equal(arm.attempted, 15);
  const first = arm.outcomes.find((outcome) => outcome.taskId === 'resource2skill:blender:T4')!;
  assert.equal(first.passed, false);
  assert.equal(first.reason, 'request-error');
  assert.equal(first.error, 'socket hang up');
  assert.equal(first.tokens, 0);
  assert.equal(first.costCny, 0);
  assert.equal(first.stepCount, 0);
  const second = arm.outcomes.find((outcome) => outcome.taskId === 'resource2skill:excel:T3')!;
  assert.equal(second.reason, 'request-error');
  assert.equal(second.error, 'raw provider failure');
  assert.equal(arm.report?.passed, 13);
  assert.equal(arm.report?.total, 15);
});

test('refuses malformed arm options and drifted task entries', async () => {
  const binding = bind();
  const chat = makeChat((domain, tier) => passReply(domain, tier));
  const rejects = (options: unknown) =>
    assert.rejects(
      async () => runResource2SkillCapabilityArm(options),
      (error: { code?: string }) => error.code === INPUT,
    );

  await rejects(null);
  await rejects({ tasks: [], chat });
  await rejects({ tasks: 'x', chat });
  await rejects({ tasks: binding.tasks, chat: null });
  await rejects({ tasks: binding.tasks, chat: { chat: 'no' } });
  await rejects({ tasks: binding.tasks, chat, pricePerMillionTokensCny: -1 });
  await rejects({ tasks: binding.tasks, chat, pricePerMillionTokensCny: '2' });

  const valid = binding.tasks[0]!;
  const mutate = (patch: Record<string, unknown>) => [{ ...valid, ...patch }];
  await rejects({ tasks: [null], chat });
  await rejects({ tasks: mutate({ taskId: '' }), chat });
  await rejects({ tasks: mutate({ taskId: 'resource2skill:blender:T9' }), chat });
  await rejects({ tasks: mutate({ domain: 'cad' }), chat });
  await rejects({ tasks: mutate({ tier: 'T6' }), chat });
  await rejects({ tasks: mutate({ tier: 6 }), chat });
  await rejects({ tasks: mutate({ taskId: 'resource2skill:excel:T3' }), chat });
  await rejects({ tasks: mutate({ prompt: '   ' }), chat });
  await rejects({ tasks: mutate({ promptDigest: 'deadbeef' }), chat });
  await rejects({ tasks: mutate({ notes: 5 }), chat });
  await rejects({ tasks: mutate({ allowedVerbs: 'x' }), chat });
  await rejects({ tasks: mutate({ allowedVerbs: [] }), chat });
  await rejects({ tasks: mutate({ requiredVerbs: [] }), chat });
  await rejects({ tasks: mutate({ requiredVerbs: ['init_site_from_archetype'], allowedVerbs: ['init_workspace'] }), chat });
});
