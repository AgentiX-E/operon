#!/usr/bin/env node
// Model-selection scenario protocol (benchmark side).
//
// Drives the product model selector API (`createModelSelector`,
// `selectModelBinding`, `selectModelHeuristically`, `MODEL_SELECTOR_DEFAULTS`)
// over 30 deterministic scenarios spanning local/remote preference, latency
// budgets, capability requirements, cost tiers and fault injection. `--list`
// prints the closed scenario table; `--run` executes deterministically without
// network and verifies selection correctness, constraint safety, replay
// consistency and fallback labelling.

import { skills as __skills } from '../../packages/runtime/dist/index.js';

const {
  MODEL_CANDIDATE_MODES, MODEL_SELECTOR_DEFAULTS, ModelSelectError,
  createModelSelector, selectModelBinding, selectModelHeuristically,
} = __skills;

const SCHEMA = 'operon.bench.protocol/1';
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const candidate = (id, modelId, overrides = {}) => ({
  id,
  modelId,
  available: true,
  costTier: 0,
  qualityTier: 2,
  latencyMs: 100,
  capabilities: ['caption', 'ocr'],
  remote: false,
  ...overrides,
});

// Shared deterministic candidate pool. Scores follow the product heuristic:
// qualityTier * 100 - costTier * 15 - latencyMs / 1000 + capabilities * 2
// - (remote ? 1 : 0), ties broken by lexicographic id.
const L1 = candidate('local-florence-base', 'florence-2-base-ft');
const L2 = candidate('local-florence-large', 'florence-2-large-ft', {
  costTier: 1, qualityTier: 4, latencyMs: 220, capabilities: ['caption', 'ocr', 'grounding'],
});
const L3 = candidate('local-qwen3b', 'qwen2.5-vl-3b', {
  costTier: 1, qualityTier: 3, latencyMs: 800,
  capabilities: ['caption', 'ocr', 'grounding', 'vision'],
});
const L4 = candidate('local-qwen7b', 'qwen2.5-vl-7b', {
  costTier: 2, qualityTier: 5, latencyMs: 1500,
  capabilities: ['caption', 'ocr', 'grounding', 'vision'],
});
const L0 = candidate('local-tiny', 'florence-2-tiny', {
  qualityTier: 1, latencyMs: 40, capabilities: ['caption'],
});
const R1 = candidate('remote-vl-max', 'deepseek-vl-max', {
  costTier: 3, qualityTier: 5, latencyMs: 900, remote: true,
  capabilities: ['caption', 'ocr', 'grounding', 'vision', 'reasoning'],
});
const R2 = candidate('remote-vl-lite', 'deepseek-vl-lite', {
  costTier: 1, qualityTier: 2, latencyMs: 300, remote: true,
});
const R3 = candidate('remote-gpt-mini', 'gpt-vision-mini', {
  costTier: 2, qualityTier: 3, latencyMs: 400, remote: true,
  capabilities: ['caption', 'ocr', 'grounding'],
});
const R4 = candidate('remote-fast', 'remote-fast-vl', {
  latencyMs: 50, remote: true,
});
const CLOW = candidate('cost-low', 'cost-low-v1', {
  qualityTier: 3, latencyMs: 500, capabilities: ['caption'],
});
const CMID = candidate('cost-mid', 'cost-mid-v1', {
  costTier: 1, qualityTier: 4, latencyMs: 500,
});
const CHIGH = candidate('cost-high', 'cost-high-v1', {
  costTier: 3, qualityTier: 5, latencyMs: 500,
  capabilities: ['caption', 'ocr', 'grounding'],
});
const UNAV = candidate('disabled-strong', 'disabled-model', {
  available: false, qualityTier: 9, latencyMs: 10,
  capabilities: ['caption', 'ocr', 'grounding', 'vision', 'reasoning'],
});

const VISION = (candidates, constraints) => ({
  kind: 'vision',
  candidates,
  ...(constraints === undefined ? {} : { constraints }),
});

const SCENARIOS = [
  // --- local / remote preference -------------------------------------------
  {
    id: 'local.default-over-remote-lite',
    input: VISION([L1, R2]),
    expectedChosenId: 'local-florence-base',
  },
  {
    id: 'remote.higher-quality-allowed',
    input: VISION([L1, R1]),
    expectedChosenId: 'remote-vl-max',
  },
  {
    id: 'offline.remote-excluded',
    input: VISION([L1, R1, L2], { offline: true }),
    expectedChosenId: 'local-florence-large',
  },
  {
    id: 'local.beats-remote-fast-by-tiebreak-score',
    input: VISION([L1, R4]),
    expectedChosenId: 'local-florence-base',
  },
  {
    id: 'remote.fast-wins-between-remotes',
    input: VISION([R2, R4]),
    expectedChosenId: 'remote-fast',
  },
  {
    id: 'remote.satisfies-caption-requirement',
    input: VISION([L0, R1], { needCaption: true }),
    expectedChosenId: 'remote-vl-max',
  },

  // --- latency window budgets ----------------------------------------------
  {
    id: 'budget.150ms-excludes-large',
    input: VISION([L1, L2, R1], { maxLatencyMs: 150 }),
    expectedChosenId: 'local-florence-base',
  },
  {
    id: 'budget.850ms-allows-qwen3b',
    input: VISION([L1, L3], { maxLatencyMs: 850 }),
    expectedChosenId: 'local-qwen3b',
  },
  {
    id: 'budget.60ms-only-tiny',
    input: VISION([L0, L1, L2], { maxLatencyMs: 60 }),
    expectedChosenId: 'local-tiny',
  },
  {
    id: 'budget.900ms-allows-remote-max',
    input: VISION([L3, R1, R2], { maxLatencyMs: 900 }),
    expectedChosenId: 'remote-vl-max',
  },
  {
    id: 'budget.300ms-prefers-large-local',
    input: VISION([L1, L2, L3], { maxLatencyMs: 300 }),
    expectedChosenId: 'local-florence-large',
  },
  {
    id: 'budget.1600ms-allows-qwen7b',
    input: VISION([L4, R1], { maxLatencyMs: 1600 }),
    expectedChosenId: 'local-qwen7b',
  },

  // --- capability requirements ---------------------------------------------
  {
    id: 'capability.need-ocr',
    input: VISION([L0, L1], { needOcr: true }),
    expectedChosenId: 'local-florence-base',
  },
  {
    id: 'capability.required-grounding',
    input: VISION([L1, L3], { requiredCapabilities: ['grounding'] }),
    expectedChosenId: 'local-qwen3b',
  },
  {
    id: 'capability.ocr-and-caption',
    input: VISION([L1, L2, R3], { needOcr: true, needCaption: true }),
    expectedChosenId: 'local-florence-large',
  },
  {
    id: 'capability.required-reasoning-remote-only',
    input: VISION([L1, L3, R1], { requiredCapabilities: ['reasoning'] }),
    expectedChosenId: 'remote-vl-max',
  },
  {
    id: 'capability.grounding-caption-prefers-large-local',
    input: VISION([L2, L4], { requiredCapabilities: ['grounding'], needCaption: true }),
    expectedChosenId: 'local-qwen7b',
  },
  {
    id: 'capability.ocr-with-quality-floor',
    input: VISION([L0, L1, R4], { needOcr: true, minQualityTier: 2 }),
    expectedChosenId: 'local-florence-base',
  },

  // --- cost tiers -----------------------------------------------------------
  {
    id: 'cost.tier-zero-only',
    input: VISION([CLOW, CHIGH], { maxCostTier: 0 }),
    expectedChosenId: 'cost-low',
  },
  {
    id: 'cost.tier-one-prefers-mid',
    input: VISION([CLOW, CMID, CHIGH], { maxCostTier: 1 }),
    expectedChosenId: 'cost-mid',
  },
  {
    id: 'cost.tier-two-excludes-high',
    input: VISION([CLOW, CHIGH], { maxCostTier: 2 }),
    expectedChosenId: 'cost-low',
  },
  {
    id: 'cost.uncapped-prefers-high-quality',
    input: VISION([CMID, CHIGH]),
    expectedChosenId: 'cost-high',
  },
  {
    id: 'cost.quality-floor-with-full-budget',
    input: VISION([CLOW, CMID, CHIGH], { maxCostTier: 3, minQualityTier: 4 }),
    expectedChosenId: 'cost-high',
  },
  {
    id: 'cost.cap-one-near-tie-prefers-large-local',
    input: VISION([CMID, L2, R1], { maxCostTier: 1 }),
    expectedChosenId: 'local-florence-large',
  },

  // --- fault injection ------------------------------------------------------
  {
    id: 'fault.advisor-timeout-fallback',
    input: VISION([L1, L2]),
    expectedChosenId: 'local-florence-large',
    advisor: { mode: 'timeout' },
    expectedFallback: 'advisor-timeout',
  },
  {
    id: 'fault.advisor-throws-fallback',
    input: VISION([L1, L2]),
    expectedChosenId: 'local-florence-large',
    advisor: { mode: 'throw' },
    expectedFallback: 'advisor-error',
  },
  {
    id: 'fault.advisor-truncated-reply-fallback',
    input: VISION([L1, L2]),
    expectedChosenId: 'local-florence-large',
    advisor: { mode: 'truncated' },
    expectedFallback: 'advisor-invalid-plan',
  },
  {
    id: 'fault.advisor-infeasible-plan-fallback',
    input: VISION([L1, L2]),
    expectedChosenId: 'local-florence-large',
    advisor: { mode: 'infeasible-pick' },
    expectedFallback: 'advisor-invalid-plan',
  },
  {
    id: 'fault.infeasible-constraints-error',
    input: VISION([L1, L2], { requiredCapabilities: ['reasoning'] }),
    expectedError: 'no-eligible-candidate',
  },
  {
    id: 'fault.unavailable-candidate-filtered',
    input: VISION([UNAV, L1, R2]),
    expectedChosenId: 'local-florence-base',
  },
];

const spec = {
  schema: SCHEMA,
  protocol: 'model-selection-scenarios',
  needsNetwork: false,
  datasets: ['operon.model.select/1 deterministic 30-scenario table'],
  cases: SCENARIOS.map((entry) => entry.id),
};

function makeAdvisor(advisorSpec) {
  if (advisorSpec === undefined) return null;
  const id = 'bench-advisor';
  if (advisorSpec.mode === 'timeout') {
    return { id, advise: () => new Promise(() => {}) };
  }
  if (advisorSpec.mode === 'throw') {
    return { id, advise: () => { throw new Error('injected advisor failure'); } };
  }
  if (advisorSpec.mode === 'truncated') {
    return { id, advise: () => ({ reason: 'truncated reply without chosenId' }) };
  }
  if (advisorSpec.mode === 'infeasible-pick') {
    return { id, advise: () => ({ chosenId: 'ghost-model', reason: 'not in feasible set' }) };
  }
  throw new Error(`unknown advisor fault mode: ${advisorSpec.mode}`);
}

async function runScenario(scenario) {
  const advisor = makeAdvisor(scenario.advisor);
  const options = {
    advisor,
    cacheSize: MODEL_SELECTOR_DEFAULTS.cacheSize,
    ...(scenario.advisor?.mode === 'timeout' ? { advisorTimeoutMs: 10 } : {}),
  };
  const selector = createModelSelector(options);
  try {
    const binding = await selectModelBinding(selector, {
      name: scenario.id,
      request: scenario.input,
    });
    const candidateEntry = scenario.input.candidates.find(
      (entry) => entry.id === binding.chosenId,
    );
    return {
      error: null,
      binding,
      plan: binding.plan,
      candidate: candidateEntry ?? null,
    };
  } catch (error) {
    if (!(error instanceof ModelSelectError)) throw error;
    return { error: { code: error.code, detail: error.detail }, binding: null, plan: null, candidate: null };
  }
}

function constraintViolations(candidateEntry, constraints = {}) {
  if (candidateEntry === null) return 1;
  const violations = [];
  if (!candidateEntry.available) violations.push('unavailable');
  if (constraints.offline === true && candidateEntry.remote) violations.push('offline');
  if (constraints.maxLatencyMs !== undefined && candidateEntry.latencyMs > constraints.maxLatencyMs) {
    violations.push('maxLatencyMs');
  }
  if (constraints.minQualityTier !== undefined && candidateEntry.qualityTier < constraints.minQualityTier) {
    violations.push('minQualityTier');
  }
  if (constraints.maxCostTier !== undefined && candidateEntry.costTier > constraints.maxCostTier) {
    violations.push('maxCostTier');
  }
  for (const capability of constraints.requiredCapabilities ?? []) {
    if (!candidateEntry.capabilities.includes(capability)) violations.push(`capability:${capability}`);
  }
  if (constraints.needOcr === true && !candidateEntry.capabilities.includes('ocr')) violations.push('needOcr');
  if (constraints.needCaption === true && !candidateEntry.capabilities.includes('caption')) violations.push('needCaption');
  return violations.length;
}

function planFields(plan) {
  if (plan === null) return null;
  return {
    chosenId: plan.chosenId,
    fallbackIds: [...plan.fallbackIds],
    confidence: plan.confidence,
    reason: plan.reason,
    source: plan.source,
    fallback: plan.fallback ?? null,
    advisorId: plan.advisorId ?? null,
  };
}

if (args.includes('--list')) {
  process.stdout.write(`${JSON.stringify(spec)}\n`);
} else if (args.includes('--run')) {
  if (!Object.isFrozen(MODEL_SELECTOR_DEFAULTS)
    || MODEL_SELECTOR_DEFAULTS.advisorTimeoutMs !== 2000
    || MODEL_SELECTOR_DEFAULTS.cacheSize !== 16) {
    throw new Error('unexpected MODEL_SELECTOR_DEFAULTS');
  }
  if ([...MODEL_CANDIDATE_MODES].join(',') !== 'local,remote') {
    throw new Error('unexpected MODEL_CANDIDATE_MODES');
  }

  const rows = [];
  let selectedCorrect = 0;
  let totalViolations = 0;
  let replayConsistent = true;
  let fallbackVerified = 0;
  const failures = [];

  for (const scenario of SCENARIOS) {
    const first = await runScenario(scenario);
    const second = await runScenario(scenario);
    const constraints = scenario.input.constraints ?? {};

    const replayEqual = first.error === null && second.error === null
      ? JSON.stringify(planFields(first.plan)) === JSON.stringify(planFields(second.plan))
      : first.error !== null && second.error !== null
        && first.error.code === second.error.code && first.error.detail === second.error.detail;
    if (!replayEqual) {
      replayConsistent = false;
      failures.push(`${scenario.id}: replay mismatch`);
    }

    let correct = false;
    let violationCount = 0;
    if (scenario.expectedError !== undefined) {
      correct = first.error !== null && first.error.detail === scenario.expectedError;
    } else if (first.error === null) {
      correct = first.plan.chosenId === scenario.expectedChosenId;
      if (first.binding.chosenId !== first.plan.chosenId
        || first.binding.modelId !== first.candidate?.modelId) {
        correct = false;
        failures.push(`${scenario.id}: binding does not match chosen candidate`);
      }
      violationCount = constraintViolations(first.candidate, constraints);
    }
    if (!correct) {
      failures.push(`${scenario.id}: expected ${
        scenario.expectedError ?? scenario.expectedChosenId}, received ${
        first.error !== null ? `error:${first.error.detail}` : first.plan.chosenId}`);
    } else {
      selectedCorrect += 1;
    }
    totalViolations += violationCount;
    if (violationCount > 0) {
      failures.push(`${scenario.id}: ${violationCount} constraint violation(s)`);
    }

    if (scenario.expectedFallback !== undefined) {
      const plan = first.plan;
      const ok = plan !== null
        && plan.source === 'heuristic'
        && plan.fallback === scenario.expectedFallback
        && plan.chosenId === scenario.expectedChosenId;
      if (ok) fallbackVerified += 1;
      else failures.push(`${scenario.id}: fallback ${plan?.fallback} expected ${scenario.expectedFallback}`);
    }

    // Cross-check the standalone heuristic API against the same request.
    let heuristicChosenId = null;
    let heuristicError = null;
    try {
      heuristicChosenId = selectModelHeuristically(scenario.input).chosenId;
    } catch (error) {
      if (!(error instanceof ModelSelectError)) throw error;
      heuristicError = error.detail;
    }
    if (scenario.expectedError !== undefined) {
      if (heuristicError !== scenario.expectedError) {
        failures.push(`${scenario.id}: heuristic error ${heuristicError} expected ${scenario.expectedError}`);
      }
    } else if (heuristicChosenId !== scenario.expectedChosenId) {
      failures.push(`${scenario.id}: heuristic chose ${heuristicChosenId} expected ${scenario.expectedChosenId}`);
    }

    rows.push({
      id: scenario.id,
      expectedChosenId: scenario.expectedChosenId ?? null,
      expectedError: scenario.expectedError ?? null,
      chosenId: first.plan?.chosenId ?? null,
      source: first.plan?.source ?? null,
      fallback: first.plan?.fallback ?? null,
      constraintViolations: violationCount,
      replayConsistent: replayEqual,
      passed: correct && violationCount === 0 && replayEqual,
    });
  }

  if (selectedCorrect !== SCENARIOS.length) {
    failures.push(`selectedCorrect ${selectedCorrect}/${SCENARIOS.length}`);
  }
  if (totalViolations !== 0) failures.push(`constraintViolations ${totalViolations}`);
  if (!replayConsistent) failures.push('replayConsistent false');

  const report = {
    schema: SCHEMA,
    protocol: spec.protocol,
    status: failures.length === 0 ? 'passed' : 'failed',
    cases: rows.length,
    metrics: {
      selectedCorrect,
      constraintViolations: totalViolations,
      replayConsistent,
      fallbackVerified,
      fallbackExpected: SCENARIOS.filter(
        (scenario) => scenario.expectedFallback !== undefined,
      ).length,
      casesTotal: SCENARIOS.length,
    },
    rows,
  };
  const out = option('--out');
  if (out !== null) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (failures.length > 0) {
    process.stderr.write(`model-select protocol failed: ${failures.join('; ')}\n`);
    process.exitCode = 1;
  }
} else {
  process.stderr.write('usage: node benchmarks/model-select/run.mjs --list | --run [--out FILE]\n');
  process.exitCode = 2;
}
