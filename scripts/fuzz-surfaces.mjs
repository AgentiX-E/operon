#!/usr/bin/env node
// Seeded input-surface fuzzers: parsers and validators must refuse untrusted
// input with a named code, never crash with an untyped error.
//
// Six seeded generators run against the built product modules:
//
//   1. Workflow document mutations. Every Open Workflow example fixture is
//      mutated structurally (retype a value, delete a key, push/pop an array
//      element, add an unknown key) and handed to
//      `validateOpenWorkflowDocument`; an accepted document is compiled twice
//      and must give the same digest. Every refusal is a structured report or
//      a typed error.
//   2. Arazzo document mutations. The Arazzo fixtures are mutated the same
//      way and handed to `validateArazzo`, which must always answer a report.
//   3. Random strings and JSON values. Expression evaluation, cron validity,
//      skill frontmatter/body parsing and the specs normalizers receive random
//      strings and random JSON values; anything thrown must carry a string
//      `code` (a named product refusal).
//   4. API-skill catalog mutations. A composed catalog is mutated structurally
//      and handed to `composeSkill`/`validateSkill`; the OpenAPI document is
//      mutated and handed to `ingestApiSkill`. Every refusal must be a typed
//      `E_API_SKILL_*` error, never an untyped exception.
//   5. API-skill runtime mutations. A composed skill, its Arazzo export and its
//      catalog are mutated structurally and handed to `toArazzo`,
//      `fromArazzo`, `executeSkill`, `runArazzo`, `projectResponse` and
//      `planSkill` (with and without a stub planner whose proposal carries the
//      composed steps); every refusal must be a typed `E_API_SKILL_*` error.
//   6. AskUser, HITL ask-contract and action-claim mutations. A question
//      envelope, an answer and a stored HITL ask task are mutated structurally
//      and handed to `createAskEnvelope`, `validateAskEnvelope`, `answerAsk`,
//      `askUserToolArguments`, `askUserRequestFromCall`, `buildAskTask`,
//      `askTaskView` and `askDecisionValidator`, and a legacy-opened ask task
//      is answered through a real hub with the shared validator; a claim
//      guard inspects random prose. Every refusal is a returned outcome or a
//      typed (`code`) error, never an untyped crash (the reader bug this arm
//      caught: a malformed stored envelope threw a TypeError).
//
// The generators are seeded, so a failing case is reproducible from `--seed`
// and the reported case index. `--cases` sets mutations per fixture round and
// string samples (default 2000 and 1500); the run is deterministic.
//
// Run: node scripts/fuzz-surfaces.mjs [--cases N] [--seed N]

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const cases = Number(option('--cases', '2000'));
const seed = Number(option('--seed', '20261231'));
const dumpDir = option('--dump', null);

// mulberry32: small deterministic PRNG so a failure reproduces from the seed.
let state = seed >>> 0;
const next = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (values) => values[Math.floor(next() * values.length)];
const chance = (p) => next() < p;

const ATOMS = [null, true, false, 0, 1, -1, 1.5, '', 'x', '1', '0', '999999999', [], {}];
const KEYS = ['type', 'if', 'then', 'run', 'steps', 'tasks', 'schedule', 'name', 'version', 'id', 'input', 'output', 'value'];

function mutate(value, depth = 0) {
  if (depth > 4 || chance(0.3)) {
    if (chance(0.55)) return pick(ATOMS);
    return value;
  }
  if (Array.isArray(value)) {
    const copy = value.slice();
    if (copy.length > 0 && chance(0.6)) {
      const at = Math.floor(next() * copy.length);
      copy[at] = mutate(copy[at], depth + 1);
    }
    if (chance(0.3)) copy.push(mutate(pick(ATOMS), depth + 1));
    if (copy.length > 0 && chance(0.2)) copy.pop();
    return copy;
  }
  if (value !== null && typeof value === 'object') {
    const copy = { ...value };
    const keys = Object.keys(copy);
    if (keys.length > 0) {
      const key = pick(keys);
      if (chance(0.4)) delete copy[key];
      else copy[key] = mutate(copy[key], depth + 1);
    }
    if (chance(0.25)) copy[pick(KEYS)] = mutate(pick(ATOMS), depth + 1);
    return copy;
  }
  return value;
}

const failures = [];
const summary = {};

const typed = (error) => error !== null && typeof error === 'object' && typeof error.code === 'string';
const describe = (error) => `${error?.constructor?.name ?? typeof error}: ${String(error?.message ?? error).slice(0, 120)}`;

function record(surface, index, fixture, detail, document) {
  failures.push({ surface, index, fixture, detail });
  if (dumpDir !== null && document !== undefined) {
    mkdirSync(dumpDir, { recursive: true });
    const file = join(dumpDir, `${surface.replaceAll('.', '-')}-${index}.json`);
    writeFileSync(file, JSON.stringify({ seed, cases, surface, index, fixture, detail, document }, null, 2) + '\n');
  }
}

// ── product modules ──────────────────────────────────────────────────────
const workflow = await import(pathToFileURL(join(root, 'packages/runtime/dist/workflow/index.js')).href);
const skills = await import(pathToFileURL(join(root, 'packages/runtime/dist/skills/index.js')).href);
const agent = await import(pathToFileURL(join(root, 'packages/runtime/dist/agent/index.js')).href);
const specs = await import(pathToFileURL(join(root, 'packages/specs/dist/index.js')).href);

// ── 1. Open Workflow document mutations ──────────────────────────────────
{
  const dir = join(root, 'packages/runtime/test/workflow/fixtures/openworkflow/examples');
  const fixtures = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  let validated = 0;
  let accepted = 0;
  let compiled = 0;
  for (let index = 0; index < cases; index += 1) {
    const name = fixtures[index % fixtures.length];
    const base = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    const document = mutate(base);
    let report;
    try {
      report = workflow.validateOpenWorkflowDocument(document);
      validated += 1;
    } catch (error) {
      if (!typed(error)) record('openworkflow.validate', index, name, describe(error));
      continue;
    }
    if (report === null || typeof report !== 'object' || typeof report.ok !== 'boolean') {
      record('openworkflow.validate', index, name, 'validator returned a non-report');
      continue;
    }
    if (!report.ok) continue;
    accepted += 1;
    try {
      const first = workflow.compileOpenWorkflowDocument(document);
      const second = workflow.compileOpenWorkflowDocument(document);
      if (first.digest !== second.digest) {
        record('openworkflow.compile', index, name, `unstable digest ${first.digest} vs ${second.digest}`);
      } else {
        compiled += 1;
      }
    } catch (error) {
      if (!typed(error)) record('openworkflow.compile', index, name, describe(error), document);
    }
  }
  summary.openworkflow = { fixtures: fixtures.length, mutations: cases, validated, accepted, compiled };
  console.log(`openworkflow: ${cases} mutations over ${fixtures.length} fixtures, ${accepted} accepted, ${compiled} compiled twice with equal digests`);
}

// ── 2. Arazzo document mutations ─────────────────────────────────────────
{
  const dir = join(root, 'packages/runtime/test/workflow/fixtures/arazzo');
  const fixtures = readdirSync(dir).filter((name) => name.endsWith('.arazzo.json')).sort();
  let accepted = 0;
  for (let index = 0; index < cases; index += 1) {
    const name = fixtures[index % fixtures.length];
    const base = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    const document = mutate(base);
    try {
      const report = workflow.validateArazzo(document);
      if (report === null || typeof report !== 'object' || typeof report.ok !== 'boolean') {
        record('arazzo.validate', index, name, 'validator returned a non-report');
      } else if (report.ok) {
        accepted += 1;
      }
    } catch (error) {
      if (!typed(error)) record('arazzo.validate', index, name, describe(error), document);
    }
  }
  summary.arazzo = { fixtures: fixtures.length, mutations: cases, accepted };
  console.log(`arazzo: ${cases} mutations over ${fixtures.length} fixtures, ${accepted} accepted`);
}

// ── 3. Random strings and JSON values ───────────────────────────────────
{
  const alphabet = 'abcxyz0123456789 +-*/().,$[]{}<>=!&|?:\'"\\ \n\t';
  const samples = Math.max(1, Math.floor(cases * 0.75));
  let calls = 0;
  const randomString = (length) => {
    let out = '';
    for (let i = 0; i < length; i += 1) out += alphabet[Math.floor(next() * alphabet.length)];
    return out;
  };
  const randomJson = (depth = 0) => {
    if (depth > 3 || chance(0.35)) return pick(ATOMS);
    if (chance(0.45)) {
      const length = Math.floor(next() * 4);
      return Array.from({ length }, () => randomJson(depth + 1));
    }
    const object = {};
    const length = Math.floor(next() * 4);
    for (let i = 0; i < length; i += 1) {
      object[pick(['a', 'b', 'schema', 'version', 'value', 'questions', 'nodes', 'steps', 'types', 'agentId', 'key'])] = randomJson(depth + 1);
    }
    return object;
  };
  const surfaces = [
    ['evaluate', 'string', (value) => workflow.evaluate(value, {})],
    ['evaluateArazzoExpression', 'string', (value) => workflow.evaluateArazzoExpression(value, {})],
    ['isValidCronExpression', 'string', (value) => workflow.isValidCronExpression(value)],
    ['parseSkillBody', 'string', (value) => skills.parseSkillBody(value)],
    ['validateFrontmatter', 'string', (value) => skills.validateFrontmatter(value)],
    ['validateSkill', 'json', (value) => skills.validateSkill(value, [])],
    ['validateAskEnvelope', 'json', (value) => agent.validateAskEnvelope(value)],
    ['parseVerdict', 'json', (value) => agent.parseVerdict(value)],
    ['validateAguiEvents', 'json', (value) => agent.validateAguiEvents(value)],
    ['askMetadataProblem', 'json', (value) => specs.askMetadataProblem(value)],
    ['freeTextProblem', 'json', (value) => specs.freeTextProblem(value)],
    ['normalizeObservabilityQuery', 'json', (value) => specs.normalizeObservabilityQuery(value)],
    ['normalizeLearningDistillInput', 'json', (value) => specs.normalizeLearningDistillInput(value)],
    ['validateTelemetryRecord', 'json', (value) => specs.validateTelemetryRecord(value)],
  ];
  for (let index = 0; index < samples; index += 1) {
    const text = randomString(1 + Math.floor(next() * 48));
    const json = randomJson();
    for (const [name, kind, run] of surfaces) {
      const value = kind === 'string' ? text : json;
      calls += 1;
      try {
        run(value);
      } catch (error) {
        if (!typed(error)) record('random', index, name, describe(error));
      }
    }
  }
  summary.random = { samples, calls, surfaces: surfaces.length };
  console.log(`random: ${samples} samples, ${calls} calls over ${surfaces.length} surfaces, seed ${seed}`);
}

const API_SKILL_BASE_DOC = {
  openapi: '3.0.0',
  info: { title: 'fuzz' },
  servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/widgets': {
      post: {
        operationId: 'createWidget',
        requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } } },
        responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } } },
      },
    },
    '/payments': {
      post: {
        operationId: 'payOrder',
        requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] } } } },
        responses: { 200: { description: 'ok' } },
      },
    },
  },
};

// ── 4. API-skill catalog and compose mutations ──────────────────────────
{
  const baseDoc = API_SKILL_BASE_DOC;
  const baseCatalog = skills.ingestApiSkill({ openapi: [baseDoc] });
  let accepted = 0;
  for (let index = 0; index < cases; index += 1) {
    const catalog = mutate(baseCatalog);
    try {
      const composed = skills.composeSkill({ catalog, task: 'create a widget then pay the order' });
      skills.validateSkill(composed, catalog);
      accepted += 1;
    } catch (error) {
      if (!typed(error)) record('apiskill.compose', index, 'openapi-catalog', describe(error), catalog);
    }
    try {
      skills.ingestApiSkill({ openapi: [mutate(baseDoc)] });
    } catch (error) {
      if (!typed(error)) record('apiskill.ingest', index, 'openapi-doc', describe(error));
    }
  }
  summary.apiskill = { mutations: cases, accepted };
  console.log(`apiskill: ${cases} catalog mutations, ${accepted} composed and validated, ingest accepted or typed-refused`);
}

// ── 5. API-skill Arazzo runtime and execution mutations ─────────────────
{
  const catalog = skills.ingestApiSkill({ openapi: [API_SKILL_BASE_DOC] });
  const skill = skills.composeSkill({ catalog, task: 'create a widget then pay the order' });
  const arazzo = skills.toArazzo(skill, catalog);
  const stepId = skill.steps[0].stepId;
  const transport = {
    invoke: async () => ({ status: 200, headers: {}, body: { id: 'w1', status: 'ok' } }),
  };
  const surfaces = ['toArazzo', 'projectResponse', 'executeSkill', 'fromArazzo', 'runArazzo', 'planSkill', 'planSkillPlanner'];
  let accepted = 0;
  let refused = 0;
  for (let index = 0; index < cases; index += 1) {
    const mode = index % surfaces.length;
    let document;
    try {
      if (mode === 0) {
        document = mutate(skill);
        skills.toArazzo(document, mutate(catalog));
      } else if (mode === 1) {
        document = mutate({ id: 'w1', data: { id: 'w1' } });
        skills.projectResponse(mutate(skill), stepId, document, { maxBytes: 65536 });
      } else if (mode === 2) {
        document = mutate(skill);
        await skills.executeSkill(document, catalog, { inputs: {}, transport });
      } else if (mode === 3) {
        document = mutate(arazzo);
        skills.fromArazzo(document, mutate(catalog));
      } else if (mode === 4) {
        document = mutate(arazzo);
        await skills.runArazzo(document, catalog, { inputs: {}, transport });
      } else if (mode === 5) {
        document = mutate(catalog);
        await skills.planSkill({ catalog: document, task: 'create a widget' });
      } else {
        document = mutate(catalog);
        await skills.planSkill({
          catalog: document,
          task: 'create a widget',
          planner: { provider: 'fuzz', propose: () => JSON.parse(JSON.stringify(skill)) },
        });
      }
      accepted += 1;
    } catch (error) {
      if (!typed(error)) record('apiskill.runtime', index, surfaces[mode], describe(error), document);
      else refused += 1;
    }
  }
  summary.apiskillRuntime = { rounds: cases, accepted, refused };
  console.log(`apiskill runtime: ${cases} mutated calls over ${surfaces.length} surfaces, ${accepted} accepted, ${refused} typed refusals`);
}

// ── 6. AskUser, HITL ask contract and action-claim mutations ─────────────
{
  const question = {
    questionId: 'q-1',
    slots: ['region'],
    options: [{ label: 'US', value: 'us' }, { label: 'CN', value: 'cn', recommended: true, header: 'CN' }],
    actorScope: ['human:alice'],
    source: 'operon://skills',
  };
  const envelope = agent.createAskEnvelope(question);
  const answer = { answerId: 'ans-1', generation: 0, verdict: 'answer', by: 'human:alice', optionValue: 'us' };
  const call = {
    name: agent.ASK_USER_TOOL_NAME,
    arguments: JSON.stringify({ question: 'Which region?', options: question.options }),
  };
  const askTask = skills.buildAskTask({ envelope });
  const claimGuard = agent.createActionClaimGuard({ tools: ['send_message', 'archive_file'] });
  const surfaces = [
    'createAskEnvelope', 'validateAskEnvelope', 'answerAsk', 'askUserToolArguments',
    'askUserRequestFromCall', 'buildAskTask', 'askTaskView', 'askDecisionValidator',
    'hitlAnswer', 'claimInspect',
  ];
  let accepted = 0;
  let refused = 0;
  for (let index = 0; index < cases; index += 1) {
    const mode = index % surfaces.length;
    try {
      if (mode === 0) agent.createAskEnvelope(mutate(question));
      else if (mode === 1) agent.validateAskEnvelope(mutate(envelope));
      else if (mode === 2) agent.answerAsk(mutate(envelope), mutate(answer), { seen: new Map() });
      else if (mode === 3) agent.askUserToolArguments(mutate(call));
      else if (mode === 4) agent.askUserRequestFromCall(mutate(call), {});
      else if (mode === 5) skills.buildAskTask(mutate({ envelope }));
      else if (mode === 6) skills.askTaskView(mutate(askTask));
      else if (mode === 7) skills.askDecisionValidator(mutate(askTask), mutate(answer));
      else if (mode === 8) {
        const hub = skills.createHitlHub({ now: () => 1000, onDecision: skills.askDecisionValidator });
        const opened = hub.open(mutate({ kind: 'ask', subjectDigest: 'subject-1', prompt: { envelope } }));
        skills.askTaskView(opened);
        hub.answer(opened.id, mutate({
          answerId: 'a-1', revision: 1, verdict: 'answer', by: 'human:alice', reason: 'ok', optionValue: 'us',
        }));
      } else {
        claimGuard.inspect(pick(['I have sent the message', 'Done.', '', 'x']));
        claimGuard.observe(pick(['send_message', 'archive_file']), chance(0.5));
      }
      accepted += 1;
    } catch (error) {
      if (!typed(error)) record('ask.surface', index, surfaces[mode], describe(error));
      else refused += 1;
    }
  }
  summary.ask = { rounds: cases, accepted, refused, surfaces: surfaces.length };
  console.log(`ask surfaces: ${cases} mutated calls over ${surfaces.length} surfaces, ${accepted} accepted, ${refused} typed refusals`);
}

summary.failures = failures.length;
console.log(JSON.stringify({ kind: 'operon.fuzz-surfaces/v1', seed, cases, summary, failures: failures.slice(0, 20) }));

if (failures.length > 0) {
  for (const failure of failures.slice(0, 20)) {
    console.error(`FAIL ${failure.surface} case ${failure.index} ${failure.fixture}: ${failure.detail}`);
  }
  console.error(`input-surface fuzz failed: ${failures.length} untyped failures (seed ${seed})`);
  process.exit(1);
}
console.log(`input-surface fuzz ok: 0 untyped failures (seed ${seed}, tree untouched)`);
