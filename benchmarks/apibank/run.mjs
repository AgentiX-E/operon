#!/usr/bin/env node
// API-Bank slice runner (benchmark side, GitHub-hosted runner only).
//
// Verifies the pinned AlibabaResearch/DAMO-ConvAI api-bank files (sample
// corpus digest, API metadata snapshot, all_apis.csv and the four initial
// databases), replays every in-slice dialogue's gold calls on the slice
// environment (must match byte for byte), projects the slice catalogue onto an
// OpenAPI document and ingests it through the product's `ingestApiSkill` ->
// `normalizeOpenAITools` path, then drives the product agent runner over the
// selected dialogues with a combined request/token budget. The DeepSeek key
// is read from the environment only and never printed or written to a report.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const runtime = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'index.js')).href);
const skills = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
const apibank = await import(pathToFileURL(path.join(HERE, 'dist', 'index.js')).href);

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

const rootDir = option('--root', null);
if (rootDir === null) throw new Error('apibank slice needs --root pointing at the pinned upstream checkout');
const upstream = path.resolve(rootDir);
const catalogPath = path.resolve(option('--catalog', path.join(HERE, 'fixtures', 'slice-apis.json')));
const outPath = path.resolve(option('--out', path.join(HERE, 'apibank-report.json')));
const limit = intOption('--limit', 8, 1, 31);
const rawIds = option('--ids', '').trim();
const ids = rawIds === '' ? undefined : rawIds.split(',').map((value) => value.trim()).filter((value) => value !== '');
const verifyOnly = hasFlag('--verify-golden');
const model = option('--model', process.env.OPERON_LLM_MODEL ?? 'deepseek-chat');
const baseUrl = option('--base-url', process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1');
const temperature = Number(option('--temperature', '0'));
if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
  throw new Error('--temperature must be a number in [0, 2]');
}
const maxRequests = intOption('--max-requests', 120, 1, 100000);
const maxTotalTokens = intOption('--max-total-tokens', 200000, 1, 100000000);
const maxAgentTokens = intOption('--max-agent-tokens', 512, 1, 8192);
const maxAgentSteps = intOption('--max-steps', 8, 1, 40);

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

const catalogText = readText(catalogPath);
const catalog = apibank.parseApiBankCatalog(catalogText);

// Pinned upstream verification: API sources, API table, databases, corpus.
const apiSourceDigests = {};
for (const api of catalog.apis) {
  const source = readText(path.join(upstream, api.sourcePath));
  apiSourceDigests[api.name] = apibank.verifyDigest(api.sourcePath, api.sourceSha256, source);
}
const csvDigest = apibank.verifyDigest('all_apis.csv', catalog.source.allApisCsv.sha256,
  readText(path.join(upstream, catalog.source.allApisCsv.path)));
const databases = {};
const databaseDigests = {};
for (const pin of catalog.source.databases) {
  const text = readText(path.join(upstream, pin.path));
  databaseDigests[pin.name] = apibank.verifyDigest(pin.path, pin.sha256, text);
  databases[pin.name.toLowerCase()] = JSON.parse(text);
}
const initialState = apibank.loadApiBankState(databases);
const sampleDir = path.join(upstream, catalog.source.corpus.path);
const sampleFiles = fs.readdirSync(sampleDir)
  .filter((name) => name.endsWith('.jsonl'))
  .sort()
  .map((name) => ({ fileName: name, content: readText(path.join(sampleDir, name)) }));
const corpusDigest = apibank.verifyApiBankCorpus(sampleFiles, catalog.source);
const allDialogues = apibank.parseApiBankDialogues(sampleFiles);
const dialogues = apibank.selectApiBankDialogues(allDialogues, catalog, {
  limit: Math.min(limit, 31),
  ...(ids === undefined ? {} : { ids }),
});

// Golden replay over every in-slice dialogue (all 31 eligible by default).
const eligible = apibank.selectApiBankDialogues(allDialogues, catalog, { limit: 1000 });
const goldenErrors = [];
let goldenCalls = 0;
for (const dialogue of eligible) {
  const env = apibank.createApiBankEnv(initialState);
  for (const call of dialogue.goldCalls) {
    goldenCalls += 1;
    const response = env.call(call.apiName, call.params);
    if (JSON.stringify(response) !== JSON.stringify(call.result)) {
      goldenErrors.push(`dialogue ${dialogue.id} call ${call.apiName}: response differs from the recorded gold result`);
    }
  }
}
const goldenReplay = { dialogues: eligible.length, calls: goldenCalls, errors: goldenErrors };

// Product path: catalogue -> OpenAPI -> ingestApiSkill -> OpenAI tools.
const openApi = apibank.buildApiBankOpenApi(catalog);
const apiSkillCatalog = skills.ingestApiSkill({ openapi: [openApi] });
if (apiSkillCatalog.operations.length !== catalog.apis.length) {
  throw new Error(`ingested ${apiSkillCatalog.operations.length} operations, expected ${catalog.apis.length}`);
}
const openAiTools = skills.normalizeOpenAITools(apiSkillCatalog);
const toolNames = openAiTools.map((tool) => tool.function.name).sort();
const expectedNames = catalog.apis.map((api) => api.name).sort();
if (JSON.stringify(toolNames) !== JSON.stringify(expectedNames)) {
  throw new Error(`tool names mismatch: ${toolNames.join(',')}`);
}
const apiNameByTool = new Map(openAiTools.map((tool) => [tool.function.name, tool.function.name]));

const systemPrompt = apibank.buildApiBankAgentSystemPrompt(catalog);
const config = {
  source: {
    repository: catalog.source.repository,
    commit: catalog.source.commit,
    directory: catalog.source.directory,
    digests: { corpus: corpusDigest, allApisCsv: csvDigest, databases: databaseDigests, apiSources: apiSourceDigests },
  },
  catalogSha256: apibank.sha256Hex(catalogText),
  dialogues: {
    selected: dialogues.map((dialogue) => dialogue.id),
    limit,
    ids: ids ?? null,
    available: allDialogues.length,
    eligible: eligible.length,
  },
  apiSkillOperations: apiSkillCatalog.operations.length,
  tools: toolNames,
  systemPromptSha256: createHash('sha256').update(systemPrompt).digest('hex'),
  model,
  baseUrl,
  temperature,
  maxRequests,
  maxTotalTokens,
  maxAgentTokens,
  maxAgentSteps,
  route: 'ingestApiSkill+normalizeOpenAITools+createAgentRunner',
};

const emptySummary = apibank.summarizeApiBankEpisodes([]);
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

if (goldenErrors.length > 0) {
  writeReport({
    schema: apibank.APIBANK_REPORT_SCHEMA,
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
    schema: apibank.APIBANK_REPORT_SCHEMA,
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
    schema: apibank.APIBANK_REPORT_SCHEMA,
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

const budget = {
  maxRequests,
  maxTotalTokens,
  used() {
    const stats = agentClient.stats();
    return { requests: stats.requests, tokens: stats.totalTokens };
  },
};

const result = await apibank.runApiBankBench({
  dialogues,
  initialState,
  catalog,
  maxAgentSteps,
  budget,
  createAgent: (context) => {
    const tools = openAiTools.map((tool) => ({
      descriptor: tool,
      run: (toolArgs) => {
        const apiName = apiNameByTool.get(tool.function.name);
        const params = toolArgs !== null && typeof toolArgs === 'object' && !Array.isArray(toolArgs) ? toolArgs : {};
        return context.env.call(apiName, params);
      },
    }));
    const agent = runtime.createAgentRunner({
      client: agentClient,
      tools,
      limits: { maxSteps: context.maxAgentSteps },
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
  schema: apibank.APIBANK_REPORT_SCHEMA,
  status: result.status,
  config,
  summary: result.summary,
  episodes: result.episodes,
  goldenReplay,
  usage: { agent: agentClient.stats() },
});
