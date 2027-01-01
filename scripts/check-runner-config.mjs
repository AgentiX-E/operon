#!/usr/bin/env node
// Pinned GitHub Runner benchmark configuration gate.
//
// `benchmarks/runner-config.json` is the single source of truth for the
// measured benchmark configuration: the workflow_dispatch defaults that drive
// the model arms, the fixed retry environment each workflow job exports, and
// the deterministic RESTBench floors that do not depend on a provider key.
// This script fails when a workflow default drifts from the pinned value, when
// a job retry env is missing or rewired to a dispatch input, when a workflow
// exceeds GitHub's 25 dispatch inputs, when a built product client's retry
// defaults differ from retry.llm / retry.embed, when a measured prompt preset
// constant drifts from its pinned SHA-256, or (with `--restbench-report`) when
// the deterministic baseline falls below its floor.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CONFIG_PATH = path.join(ROOT, 'benchmarks', 'runner-config.json');
const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');
const MAX_DISPATCH_INPUTS = 25;
const RETRY_ENV_FIELDS = [
  ['MAX_RETRIES', 'maxRetries'],
  ['BASE_DELAY_MS', 'baseDelayMs'],
  ['MAX_DELAY_MS', 'maxDelayMs'],
];
const failures = [];
const fail = (message) => failures.push(message);

function loadConfig() {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (error) {
    fail(`runner-config.json is not valid JSON: ${String(error)}`);
    return null;
  }
  if (config?.schema !== 'operon.runner-config/v1') {
    fail('runner-config.json must declare schema operon.runner-config/v1');
  }
  for (const [name, policy] of Object.entries(config?.retry ?? {})) {
    if (typeof policy !== 'object' || policy === null) {
      fail(`retry.${name} must be an object`);
      continue;
    }
    for (const field of ['maxRetries', 'baseDelayMs', 'maxDelayMs']) {
      const value = policy[field];
      if (!Number.isInteger(value) || value < 0 || (field === 'maxDelayMs' && value < 1)) {
        fail(`retry.${name}.${field} must be a ${field === 'maxDelayMs' ? 'positive' : 'non-negative'} integer`);
      }
    }
  }
  if (typeof config?.retryEnv !== 'object' || config.retryEnv === null) {
    fail('runner-config.json must declare retryEnv');
  } else {
    for (const [workflowName, providers] of Object.entries(config.retryEnv)) {
      if (!Array.isArray(providers) || providers.length === 0) {
        fail(`retryEnv.${workflowName} must be a non-empty array of providers`);
        continue;
      }
      for (const provider of providers) {
        if (config?.retry?.[provider] === undefined) {
          fail(`retryEnv.${workflowName} references unknown retry policy '${String(provider)}'`);
        }
      }
    }
  }
  if (typeof config?.workflows !== 'object' || config.workflows === null) {
    fail('runner-config.json must declare workflows');
  }
  if (typeof config?.floors !== 'object' || config.floors === null) {
    fail('runner-config.json must declare floors');
  }
  if (typeof config?.presets !== 'object' || config.presets === null) {
    fail('runner-config.json must declare presets');
  } else {
    for (const [name, preset] of Object.entries(config.presets)) {
      if (typeof preset !== 'object' || preset === null) {
        fail(`presets.${name} must be an object`);
        continue;
      }
      if (!/^[0-9a-f]{64}$/.test(String(preset.promptSha256))) {
        fail(`presets.${name}.promptSha256 must be a lowercase SHA-256 hex digest`);
      }
      if (typeof preset.evidence !== 'string' || preset.evidence === '') {
        fail(`presets.${name}.evidence must name the measured evidence file`);
      }
    }
  }
  return config;
}

/**
 * Parse the `workflow_dispatch` input keys and their `default` values from a
 * workflow file. Returns `{ count, defaults }` where `count` includes inputs
 * without a default, matching GitHub's 25-input limit.
 */
function parseDispatchInputs(text) {
  const defaults = new Map();
  let count = 0;
  let inInputs = false;
  let current = null;
  for (const line of text.split('\n')) {
    if (/^ {2}workflow_dispatch:\s*$/.test(line)) {
      inInputs = true;
      continue;
    }
    if (inInputs && /^ {2}[a-zA-Z_]+:\s*$/.test(line)) {
      inInputs = false;
      current = null;
      continue;
    }
    if (!inInputs) continue;
    const key = /^ {6}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (key) {
      count += 1;
      current = key[1];
      continue;
    }
    const value = /^ {8}default:\s*(.+?)\s*$/.exec(line);
    if (value && current !== null) {
      defaults.set(current, value[1].replace(/^'(.*)'$/, '$1'));
      current = null;
    }
  }
  return { count, defaults };
}

function parseInputDefaults(text) {
  return parseDispatchInputs(text).defaults;
}

function checkDispatchInputLimits() {
  for (const name of fs.readdirSync(WORKFLOW_DIR).filter((file) => file.endsWith('.yml')).sort()) {
    const text = fs.readFileSync(path.join(WORKFLOW_DIR, name), 'utf8');
    const { count } = parseDispatchInputs(text);
    if (count > MAX_DISPATCH_INPUTS) {
      fail(`${name}: ${count} workflow_dispatch inputs exceed GitHub's limit of ${MAX_DISPATCH_INPUTS}`);
    }
  }
}

function checkRetryEnv(config, workflowName, providers, text) {
  for (const provider of providers) {
    const policy = config.retry?.[provider];
    if (policy === undefined) continue;
    const prefix = provider.toUpperCase();
    for (const [suffix, field] of RETRY_ENV_FIELDS) {
      const envName = `OPERON_${prefix}_${suffix}`;
      const value = String(policy[field]);
      const literal = new RegExp(`^\\s+${envName}:\\s*'${value}'\\s*$`, 'm');
      if (!literal.test(text)) {
        fail(`${workflowName}: ${envName} must be pinned to '${value}' from retry.${provider}.${field}`);
      }
      const dynamic = new RegExp(`^\\s*${envName}:\\s*\\$\\{\\{`, 'm');
      if (dynamic.test(text)) {
        fail(`${workflowName}: ${envName} must not be wired to an expression`);
      }
    }
    const retryInputNames = [
      `${provider}_max_retries`,
      `${provider}_base_delay_ms`,
      `${provider}_max_delay_ms`,
    ];
    for (const input of retryInputNames) {
      if (new RegExp(`\\binputs\\.${input}\\b`).test(text)) {
        fail(`${workflowName}: retry input '${input}' is no longer allowed; use the pinned retry env`);
      }
    }
  }
}

function checkWorkflows(config) {
  checkDispatchInputLimits();
  for (const [workflowName, pins] of Object.entries(config.workflows ?? {})) {
    const file = path.join(WORKFLOW_DIR, workflowName);
    if (!fs.existsSync(file)) {
      fail(`${workflowName}: workflow file is missing`);
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    const defaults = parseInputDefaults(text);
    for (const input of Object.keys(pins)) {
      if (/^(llm|embed)_(max_retries|base_delay_ms|max_delay_ms)$/.test(input)) {
        fail(`${workflowName}: retry policy '${input}' must stay in retry.retryEnv, not workflow inputs`);
      }
    }
    for (const [input, pinned] of Object.entries(pins)) {
      if (!defaults.has(input)) {
        fail(`${workflowName}: input ${input} has no workflow_dispatch default`);
        continue;
      }
      if (defaults.get(input) !== pinned) {
        fail(`${workflowName}: input ${input} default '${defaults.get(input)}' != pinned '${pinned}'`);
      }
    }
    checkRetryEnv(config, workflowName, config.retryEnv?.[workflowName] ?? [], text);
  }
  for (const workflowName of Object.keys(config.retryEnv ?? {})) {
    if (config.workflows?.[workflowName] === undefined) {
      fail(`retryEnv.${workflowName} is not listed under workflows`);
    }
  }
}

function checkReport(config, reportPath) {
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  } catch (error) {
    fail(`restbench report is not valid JSON: ${String(error)}`);
    return;
  }
  for (const [dataset, floor] of Object.entries(config.floors?.restbench ?? {})) {
    const observed = report?.deterministic?.[dataset];
    if (observed === undefined) {
      fail(`restbench report has no deterministic result for ${dataset}`);
      continue;
    }
    if (observed.exactShape < floor.exactShape) {
      fail(`restbench ${dataset}: exactShape ${observed.exactShape} < floor ${floor.exactShape}`);
    }
    if (observed.meanSequenceF1 + 1e-9 < floor.meanSequenceF1) {
      fail(`restbench ${dataset}: meanSequenceF1 ${observed.meanSequenceF1} < floor ${floor.meanSequenceF1}`);
    }
    const recall = observed?.recall?.['20']?.meanRecallAtK;
    if (typeof recall !== 'number' || recall + 1e-9 < floor.recallAt20) {
      fail(`restbench ${dataset}: recall@20 ${String(recall)} < floor ${floor.recallAt20}`);
    }
  }
}


const RETRY_FIELDS = ['maxRetries', 'baseDelayMs', 'maxDelayMs'];

function sameRetryDefaults(defaults, policy) {
  return RETRY_FIELDS.every((field) => defaults?.[field] === policy?.[field]);
}

async function checkProductDefaults(config) {
  let pkg;
  try {
    pkg = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
  } catch (error) {
    fail(`product defaults unavailable; build the packages first (${String(error)})`);
    return;
  }
  const defaults = {
    CHAT_DEFAULTS: pkg.CHAT_DEFAULTS,
    TOOL_CALL_DEFAULTS: pkg.TOOL_CALL_DEFAULTS,
    HTTP_PLANNER_DEFAULTS: pkg.HTTP_PLANNER_DEFAULTS,
  };
  for (const [name, value] of Object.entries(defaults)) {
    if (!sameRetryDefaults(value, config.retry?.llm)) {
      fail(`${name} retry defaults do not match retry.llm in runner-config.json`);
    }
  }
  if (!sameRetryDefaults(pkg.EMBEDDING_DEFAULTS, config.retry?.embed)) {
    fail('EMBEDDING_DEFAULTS retry defaults do not match retry.embed in runner-config.json');
  }
  const { createHash } = await import('node:crypto');
  let bfcl;
  try {
    bfcl = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'bfcl', 'dist', 'index.js')).href);
  } catch (error) {
    fail(`BFCL prompt constants unavailable; build the benchmarks first (${String(error)})`);
    return;
  }
  const presetConstants = {
    tool_discipline: 'BFCL_TOOL_DISCIPLINE_PROMPT',
    tool_discipline_strict: 'BFCL_TOOL_DISCIPLINE_STRICT_PROMPT',
    multi_turn_discipline: 'BFCL_MULTI_TURN_DISCIPLINE_PROMPT',
    multi_turn_discipline_fields: 'BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT',
    multi_turn_discipline_state: 'BFCL_MULTI_TURN_DISCIPLINE_STATE_PROMPT',
    memory_vector_protocol: 'BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT',
    memory_vector_managed: 'BFCL_MEMORY_VECTOR_MANAGED_PROMPT',
    memory_vector_managed_exact: 'BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT',
    memory_vector_managed_exact_format: 'BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT',
    memory_vector_managed_scoped_format: 'BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT',
    memory_kv_managed: 'BFCL_MEMORY_KV_MANAGED_PROMPT',
    memory_kv_managed_search: 'BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT',
    memory_kv_managed_search_exact: 'BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT',
    memory_rec_sum_protocol: 'BFCL_MEMORY_REC_SUM_PROTOCOL_PROMPT',
    memory_rec_sum_ledger: 'BFCL_MEMORY_REC_SUM_LEDGER_PROMPT',
    memory_rec_sum_ledger_v2: 'BFCL_MEMORY_REC_SUM_LEDGER_V2_PROMPT',
    memory_rec_sum_ledger_v3: 'BFCL_MEMORY_REC_SUM_LEDGER_V3_PROMPT',
    memory_rec_sum_managed: 'BFCL_MEMORY_REC_SUM_MANAGED_PROMPT',
    memory_rec_sum_cortex_ledger: 'BFCL_MEMORY_REC_SUM_CORTEX_LEDGER_PROMPT',
  };
  for (const [name, constant] of Object.entries(presetConstants)) {
    const preset = config.presets?.[name];
    const prompt = bfcl[constant];
    if (preset === undefined || typeof prompt !== 'string' || prompt === '') {
      fail(`preset ${name} is missing from runner-config.json or ${constant} is not exported`);
      continue;
    }
    const digest = createHash('sha256').update(prompt, 'utf8').digest('hex');
    if (digest !== preset.promptSha256) {
      fail(`${constant} SHA-256 ${digest} != pinned presets.${name}.promptSha256 ${String(preset.promptSha256)}`);
    }
  }
}

const config = loadConfig();
if (config !== null) {
  checkWorkflows(config);
  await checkProductDefaults(config);
  const reportFlag = process.argv.indexOf('--restbench-report');
  if (reportFlag !== -1 && process.argv[reportFlag + 1] !== undefined) {
    checkReport(config, process.argv[reportFlag + 1]);
  }
}
if (failures.length > 0) {
  for (const message of failures) console.error(`runner-config: ${message}`);
  process.exit(1);
}
console.log('runner-config: pinned workflow defaults, fixed retry env and floors are consistent');
