#!/usr/bin/env node
// Browser-task benchmark driver (benchmark side only).
//
// Starts the deterministic loopback task site, launches a real headless
// Chromium through the product launcher and CDP provider, opens one product
// runtime session per task and drives the provider-agnostic tool-call client
// under explicit request/token budgets. Every task is judged on the final page
// observation by the arm's strict judge. The API key is read from
// `DEEPSEEK_API_KEY`, passed only to the client, and never printed or written
// into the report.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const pkg = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
const browser = await import(pathToFileURL(path.join(ROOT, 'packages', 'browser', 'dist', 'index.js')).href);
const bench = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'browser-tasks', 'dist', 'browser-tasks.js')).href);
const arm = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'browser-tasks', 'dist', 'browser-tasks-arm.js')).href);

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

function positiveInt(name, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.error(`${name} must be a positive integer`);
    process.exit(2);
  }
  return value;
}

function nonNegativeInt(name, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    console.error(`${name} must be a non-negative integer`);
    process.exit(2);
  }
  return value;
}

function boolFlag(name, raw) {
  const value = String(raw).trim().toLowerCase();
  if (!['0', '1', 'true', 'false'].includes(value)) {
    console.error(`${name} must be one of 0, 1, true, false`);
    process.exit(2);
  }
  return value === '1' || value === 'true';
}

function retryOption(name, raw, fallback, minimum) {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    console.error(`${name} must be an integer >= ${minimum}`);
    process.exit(2);
  }
  return value;
}

const limit = positiveInt('--limit', option('--limit', process.env.BROWSER_TASKS_LIMIT ?? '10'));
const llmProvider = option('--provider', process.env.OPERON_LLM_PROVIDER ?? 'deepseek').trim();
if (llmProvider !== 'deepseek' && llmProvider !== 'zhipu') {
  console.error('--provider must be deepseek or zhipu');
  process.exit(2);
}
const defaultBaseUrl = llmProvider === 'zhipu' ? 'https://open.bigmodel.cn/api/paas/v4' : 'https://api.deepseek.com/v1';
const model = option('--model', process.env.OPERON_LLM_MODEL ?? 'deepseek-reasoner').trim();
const baseUrl = option('--base-url', process.env.OPERON_LLM_BASE_URL ?? defaultBaseUrl).trim();
const timeoutMs = positiveInt('--timeout-ms', option('--timeout-ms', process.env.OPERON_LLM_TIMEOUT_MS ?? '120000'));
const launchTimeoutMs = positiveInt('--launch-timeout-ms', option('--launch-timeout-ms', process.env.BROWSER_TASKS_LAUNCH_TIMEOUT_MS ?? '60000'));
const maxTokens = positiveInt('--max-tokens', option('--max-tokens', process.env.OPERON_LLM_MAX_TOKENS_PER_CALL ?? '1024'));
const temperature = Number(option('--temperature', process.env.OPERON_LLM_TEMPERATURE ?? '0'));
if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
  console.error('--temperature must be a number in [0, 2]');
  process.exit(2);
}
const maxRequests = positiveInt('--max-requests', option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? '600'));
const maxTotalTokens = positiveInt(
  '--max-total-tokens',
  option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '2000000'),
);
const maxRetries = retryOption('maxRetries', process.env.OPERON_LLM_MAX_RETRIES, 4, 0);
const baseDelayMs = retryOption('baseDelayMs', process.env.OPERON_LLM_BASE_DELAY_MS, 250, 0);
const maxDelayMs = retryOption('maxDelayMs', process.env.OPERON_LLM_MAX_DELAY_MS, 8000, 1);
const maxSteps = positiveInt('--max-steps', option('--max-steps', process.env.BROWSER_TASKS_MAX_STEPS ?? '16'));
const maxActions = positiveInt('--max-actions', option('--max-actions', process.env.BROWSER_TASKS_MAX_ACTIONS ?? '30'));
const maxNodes = positiveInt('--max-nodes', option('--max-nodes', process.env.BROWSER_TASKS_MAX_NODES ?? '120'));
const maxTextChars = positiveInt(
  '--max-text-chars',
  option('--max-text-chars', process.env.BROWSER_TASKS_MAX_TEXT_CHARS ?? '1500'),
);
const actionTimeoutMs = positiveInt(
  '--action-timeout-ms',
  option('--action-timeout-ms', process.env.BROWSER_TASKS_ACTION_TIMEOUT_MS ?? '15000'),
);
const healSelectors = boolFlag(
  '--heal-selectors',
  option('--heal-selectors', process.env.BROWSER_TASKS_HEAL_SELECTORS ?? 'true'),
);
const screenshot = boolFlag(
  '--screenshot',
  option('--screenshot', process.env.BROWSER_TASKS_SCREENSHOT ?? 'false'),
);
const outFile = option('--out', null);
const deepseekKey = process.env.DEEPSEEK_API_KEY ?? '';
const zhipuKey = process.env.ZHIPU_API_KEY ?? '';
const apiKey = llmProvider === 'zhipu' ? zhipuKey : deepseekKey;
const apiKeyEnv = llmProvider === 'zhipu' ? 'ZHIPU_API_KEY' : 'DEEPSEEK_API_KEY';
const systemPrompt = arm.browserTaskPrompt({ screenshot });
const tools = arm.browserTaskTools({ screenshot });

const config = {
  scheduler: 'loopback-task-site',
  limit,
  model,
  baseUrl,
  timeoutMs,
  launchTimeoutMs,
  maxTokensPerCall: maxTokens,
  temperature,
  maxRequests,
  maxTotalTokens,
  maxRetries,
  baseDelayMs,
  maxDelayMs,
  maxSteps,
  maxActions,
  maxNodes,
  maxTextChars,
  actionTimeoutMs,
  healSelectors,
  provider: llmProvider,
  screenshot,
  maxRetainedImages: arm.BROWSER_TASK_MAX_RETAINED_IMAGES,
  noSandbox: true,
  systemPromptSha256: createHash('sha256').update(systemPrompt).digest('hex'),
  toolsSha256: createHash('sha256').update(JSON.stringify(tools)).digest('hex'),
  tools: [arm.BROWSER_TASK_TOOL_OBSERVE, arm.BROWSER_TASK_TOOL_ACT],
};

function makeExecutor(runner) {
  let last = null;
  const absorb = (observed) => {
    last = observed.observation;
    return arm.browserObservationPayload(last);
  };
  return {
    async handle(toolName, argsText) {
      try {
        if (toolName === arm.BROWSER_TASK_TOOL_OBSERVE) return absorb(await runner.observe());
        if (toolName === arm.BROWSER_TASK_TOOL_ACT) {
          let action;
          try {
            action = JSON.parse(argsText);
          } catch {
            return JSON.stringify({ error: 'E_BROWSER_ACTION_INVALID: arguments are not valid JSON' });
          }
          if (action !== null && typeof action === 'object' && action.kind === 'screenshot') {
            if (!screenshot) {
              return JSON.stringify({
                error: 'E_BROWSER_ACTION_INVALID: screenshot is disabled in this arm (screenshot=false)',
              });
            }
            const acted = await runner.act(action);
            return { content: absorb(acted), image: acted.screenshot };
          }
          return absorb(await runner.act(action));
        }
        return JSON.stringify({
          error: `tool ${toolName} is not available; call ${arm.BROWSER_TASK_TOOL_OBSERVE} or ${arm.BROWSER_TASK_TOOL_ACT}`,
        });
      } catch (error) {
        const code = error !== null && typeof error === 'object' && typeof error.code === 'string'
          ? error.code : 'E_BROWSER_PROVIDER_FAILED';
        const message = error instanceof Error ? error.message : String(error);
        return JSON.stringify({ error: `${code}: ${message}` });
      }
    },
    snapshot() {
      return { observation: last, stats: runner.stats() };
    },
    async close() {
      await runner.close();
    },
  };
}

const tasks = bench.BROWSER_TASKS.slice(0, limit);
const executable = browser.findBrowserExecutable();
const missing = [];
if (apiKey.trim() === '') missing.push(apiKeyEnv);
if (executable === null) missing.push('Chromium executable (OPERON_BROWSER_BIN)');

let report;
if (missing.length > 0) {
  report = {
    schema: bench.BROWSER_TASK_SCHEMA,
    status: 'not-run',
    reason: `${missing.join(' and ')} not set`,
    config,
    arm: null,
    totals: null,
  };
} else {
  const site = await bench.startTaskSite();
  let launched = null;
  let provider = null;
  try {
    launched = await browser.launchBrowserProcess({ executable, timeoutMs: launchTimeoutMs, noSandbox: true });
    provider = browser.createCdpBrowserProvider({ endpoint: launched.endpoint });
    const client = pkg.createToolCallClient({
      provider: llmProvider,
      model,
      baseUrl,
      apiKey,
      timeoutMs,
      maxTokens,
      temperature,
      maxRequests,
      maxTotalTokens,
      maxRetries,
      baseDelayMs,
      maxDelayMs,
    });
    const createExecutor = async () => {
      const runtime = browser.createBrowserRuntime({
        provider,
        allowedOrigins: [site.origin],
        secrets: { password: bench.BROWSER_TASK_SITE_PASSWORD },
        maxActions,
        maxNodes,
        maxTextChars,
        actionTimeoutMs,
        healSelectors,
      });
      const runner = await runtime.open({ viewport: { width: 1024, height: 768 } });
      await runner.act({ kind: 'navigate', url: `${site.origin}${bench.BROWSER_TASK_HOME_PATH}` });
      return makeExecutor(runner);
    };
    const armReport = await arm.runBrowserTasksArm({ client, tasks, createExecutor, maxSteps, screenshot });
    report = {
      schema: bench.BROWSER_TASK_SCHEMA,
      status: 'completed',
      config,
      arm: armReport,
      totals: { attempted: armReport.attempted, passed: armReport.passed, accuracy: armReport.accuracy },
    };
  } finally {
    if (provider !== null) await provider.dispose();
    if (launched !== null) await launched.close();
    await site.close();
  }
}

const serialized = `${JSON.stringify(report, null, 2)}\n`;
for (const key of [deepseekKey, zhipuKey]) {
  if (key.trim() !== '' && serialized.includes(key.trim())) {
    throw new Error('refusing to write report: API key appeared in serialized output');
  }
}
if (outFile !== null) fs.writeFileSync(outFile, serialized);
process.stdout.write(serialized);
