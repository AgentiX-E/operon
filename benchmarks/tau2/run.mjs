#!/usr/bin/env node
// tau2-bench airline slice runner (benchmark side, GitHub-hosted runner only).
//
// Verifies the pinned sierra-research/tau2-bench airline files (tasks, policy,
// flight database) and the committed tools schema snapshot, checks that every
// selected task's golden action list replays cleanly on the slice environment,
// then drives dual-control episodes through the product agent runner
// (`createAgentRunner`, with the built-in AskUser tool offered beside the 14
// airline tools) against an LLM user simulator built from each task's
// scenario. Both model arms share one request/token budget; the DeepSeek key
// is read from the environment only and never printed or written to a report.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const runtime = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'index.js')).href);
const skills = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
const tau2 = await import(pathToFileURL(path.join(HERE, 'dist', 'index.js')).href);

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const hasFlag = (name) => args.includes(name);

function intOption(name, fallback, min, max) {
  const raw = option(name, String(fallback));
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function envInt(name, fallback, min) {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`${name} must be an integer >= ${min}`);
  return value;
}

const tasksPath = option('--tasks', null);
const policyPath = option('--policy', null);
const dbPath = option('--db', null);
if (tasksPath === null || policyPath === null || dbPath === null) {
  throw new Error('tau2 slice needs --tasks, --policy and --db paths');
}
const toolsPath = option('--tools', path.join(HERE, 'fixtures', 'airline-tools.json'));
const outPath = path.resolve(option('--out', path.join(HERE, 'tau2-report.json')));
const limit = intOption('--limit', 6, 1, 50);
const rawIds = option('--ids', '').trim();
const ids = rawIds === '' ? undefined : rawIds.split(',').map((value) => value.trim()).filter((value) => value !== '');
const verifyOnly = hasFlag('--verify-golden');
const model = option('--model', process.env.OPERON_LLM_MODEL ?? 'deepseek-chat');
const userModel = option('--user-model', model);
const baseUrl = option('--base-url', process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1');
const temperature = Number(option('--temperature', '0'));
if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
  throw new Error('--temperature must be a number in [0, 2]');
}
const maxRequests = intOption('--max-requests', 240, 1, 100000);
const maxTotalTokens = intOption('--max-total-tokens', 600000, 1, 100000000);
const maxAgentTokens = intOption('--max-agent-tokens', 512, 1, 8192);
const maxUserTokens = intOption('--max-user-tokens', 200, 1, 2048);
const maxUserTurns = intOption('--max-user-turns', 10, 1, 40);
const maxAgentSteps = intOption('--max-steps', 8, 1, 40);

function readPinned(filePath) {
  return fs.readFileSync(path.resolve(filePath));
}

const tasksText = readPinned(tasksPath).toString('utf8');
const policyText = readPinned(policyPath).toString('utf8');
const dbText = readPinned(dbPath).toString('utf8');
const toolsText = fs.readFileSync(toolsPath, 'utf8');
const digests = {
  tasks: tau2.verifyTau2SourceBytes('tasks', tasksText),
  policy: tau2.verifyTau2SourceBytes('policy', policyText),
  db: tau2.verifyTau2SourceBytes('db', dbText),
  tools: tau2.verifyTau2ToolsFixture(toolsText),
};

const catalog = tau2.parseTau2ToolCatalog(toolsText);
const db = tau2.parseTau2Db(dbText);
const allTasks = tau2.parseTau2Tasks(tasksText);
const tasks = tau2.selectTau2Tasks(allTasks, { limit, ...(ids === undefined ? {} : { ids }) });
const systemPrompt = tau2.buildTau2AgentSystemPrompt(policyText, catalog);

const config = {
  source: { repository: tau2.TAU2_SOURCE.repository, commit: tau2.TAU2_SOURCE.commit, digests },
  tasks: { selected: tasks.map((task) => task.id), limit, ids: ids ?? null, available: allTasks.length },
  systemPromptSha256: createHash('sha256').update(systemPrompt).digest('hex'),
  model,
  userModel,
  baseUrl,
  temperature,
  maxRequests,
  maxTotalTokens,
  maxAgentTokens,
  maxUserTokens,
  maxUserTurns,
  maxAgentSteps,
  communicateScorer: 'substring',
};

const emptySummary = tau2.summarizeTau2Episodes([]);
const apiKey = process.env.DEEPSEEK_API_KEY ?? '';

function writeReport(report) {
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (apiKey.trim() !== '' && serialized.includes(apiKey.trim())) {
    throw new Error('refusing to write report: the API key appeared in serialized output');
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, serialized);
  process.stdout.write(`${JSON.stringify({
    schema: report.schema,
    status: report.status,
    reason: report.reason,
    summary: report.summary,
    goldenReplay: report.goldenReplay,
    reportPath: outPath,
  }, null, 2)}\n`);
}

const goldenErrors = [];
for (const task of tasks) {
  const replay = tau2.replayTau2Actions(db, task.criteria.actions);
  for (const message of replay.errors) goldenErrors.push(`task ${task.id}: ${message}`);
}
const goldenReplay = { tasks: tasks.length, errors: goldenErrors };

if (goldenErrors.length > 0) {
  writeReport({
    schema: tau2.TAU2_REPORT_SCHEMA,
    status: 'golden-replay-failed',
    config,
    summary: emptySummary,
    episodes: [],
    goldenReplay,
  });
  process.exit(1);
}

if (verifyOnly) {
  writeReport({
    schema: tau2.TAU2_REPORT_SCHEMA,
    status: 'verified',
    config,
    summary: emptySummary,
    episodes: [],
    goldenReplay,
  });
  process.exit(0);
}

if (apiKey.trim() === '') {
  writeReport({
    schema: tau2.TAU2_REPORT_SCHEMA,
    status: 'not-run',
    reason: 'DEEPSEEK_API_KEY is not set',
    config,
    summary: emptySummary,
    episodes: [],
    goldenReplay,
  });
  process.exit(0);
}

const maxRetries = envInt('OPERON_LLM_MAX_RETRIES', 4, 0);
const baseDelayMs = envInt('OPERON_LLM_BASE_DELAY_MS', 250, 0);
const maxDelayMs = envInt('OPERON_LLM_MAX_DELAY_MS', 8000, 1);

const agentClient = skills.createToolCallClient({
  provider: 'deepseek',
  model,
  baseUrl,
  apiKey,
  timeoutMs: 60000,
  maxTokens: maxAgentTokens,
  temperature,
  maxRequests,
  maxTotalTokens,
  maxRetries,
  baseDelayMs,
  maxDelayMs,
});
const userClient = skills.createChatClient({
  provider: 'deepseek',
  model: userModel,
  baseUrl,
  apiKey,
  temperature,
  responseFormat: false,
  timeoutMs: 60000,
  maxTokens: maxUserTokens,
  maxRequests,
  maxTotalTokens,
  maxRetries,
  baseDelayMs,
  maxDelayMs,
});

const budget = {
  maxRequests,
  maxTotalTokens,
  used() {
    const agentStats = agentClient.stats();
    const userStats = userClient.stats();
    return {
      requests: agentStats.requests + userStats.requests,
      tokens: agentStats.totalTokens + userStats.totalTokens,
    };
  },
};

const result = await tau2.runTau2Bench({
  tasks,
  db,
  policy: policyText,
  catalog,
  maxUserTurns,
  maxAgentSteps,
  budget,
  createUser: (task) => tau2.createLlmTau2User(task, userClient, { maxTokens: maxUserTokens }),
  createAgent: (context) => {
    const tools = context.catalog.tools.map((tool) => ({
      descriptor: {
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      },
      run: (toolArgs) => {
        const outcome = context.env.call(tool.name, toolArgs);
        if (!outcome.ok) throw new Error(outcome.error ?? `tool ${tool.name} failed`);
        return outcome.result;
      },
    }));
    const agent = runtime.createAgentRunner({
      client: agentClient,
      tools,
      limits: { maxSteps: context.maxAgentSteps },
      ask: async (request) => {
        const options = request.envelope.options.map((option) => option.label);
        return await context.user.answer(request.title, options);
      },
    });
    return {
      run: async (input) => {
        const runResult = await agent.run({ messages: input.messages });
        return {
          messages: runResult.messages,
          answer: runResult.answer,
          endedBy: runResult.endedBy,
          steps: runResult.steps,
        };
      },
    };
  },
});

writeReport({
  schema: tau2.TAU2_REPORT_SCHEMA,
  status: result.status,
  config,
  summary: result.summary,
  episodes: result.episodes,
  goldenReplay,
  usage: { agent: agentClient.stats(), user: userClient.stats() },
});
