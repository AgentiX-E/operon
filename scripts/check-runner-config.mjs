#!/usr/bin/env node
// Pinned GitHub Runner benchmark configuration gate.
//
// `benchmarks/runner-config.json` is the single source of truth for the
// measured benchmark configuration: the workflow_dispatch defaults that drive
// the model arms, the rate-limit retry policy every client must receive, and
// the deterministic RESTBench floors that do not depend on a provider key.
// This script fails when a workflow default drifts from the pinned value, when
// a retry input is not wired into the step environment, or (with
// `--restbench-report`) when the deterministic baseline falls below its floor.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CONFIG_PATH = path.join(ROOT, 'benchmarks', 'runner-config.json');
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
  if (typeof config?.workflows !== 'object' || config.workflows === null) {
    fail('runner-config.json must declare workflows');
  }
  if (typeof config?.floors !== 'object' || config.floors === null) {
    fail('runner-config.json must declare floors');
  }
  return config;
}

/** Parse `workflow_dispatch.inputs.<name>.default` values from a workflow file. */
function parseInputDefaults(text) {
  const defaults = new Map();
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
    const key = /^ {6}([a-z_]+):\s*$/.exec(line);
    if (key) {
      current = key[1];
      continue;
    }
    const value = /^ {8}default:\s*(.+?)\s*$/.exec(line);
    if (value && current !== null) {
      defaults.set(current, value[1].replace(/^'(.*)'$/, '$1'));
      current = null;
    }
  }
  return defaults;
}

function expectedRetryInputs(config, workflowName) {
  const expected = new Map();
  const pins = config.workflows[workflowName] ?? {};
  for (const [input, value] of Object.entries(pins)) {
    if (!input.startsWith('llm_') && !input.startsWith('embed_')) continue;
    if (input === 'llm_model' || input === 'llm_response_format' || input === 'llm_temperature'
      || input === 'llm_max_tokens_per_call' || input === 'llm_timeout_ms' || input === 'llm_max_repair_rounds'
      || input === 'embed_model' || input === 'embed_datasets' || input === 'embed_max_total_tokens') continue;
    const prefix = input.startsWith('embed_') ? 'embed' : 'llm';
    const retry = config.retry?.[prefix];
    if (retry === undefined) continue;
    const field = input === `${prefix}_max_retries` ? 'maxRetries'
      : input === `${prefix}_base_delay_ms` ? 'baseDelayMs'
        : input === `${prefix}_max_delay_ms` ? 'maxDelayMs' : null;
    if (field !== null) expected.set(input, String(retry[field]));
  }
  return expected;
}

function checkWorkflows(config) {
  for (const [workflowName, pins] of Object.entries(config.workflows ?? {})) {
    const file = path.join(ROOT, '.github', 'workflows', workflowName);
    if (!fs.existsSync(file)) {
      fail(`${workflowName}: workflow file is missing`);
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    const defaults = parseInputDefaults(text);
    for (const [input, pinned] of Object.entries(pins)) {
      if (!defaults.has(input)) {
        fail(`${workflowName}: input ${input} has no workflow_dispatch default`);
        continue;
      }
      if (defaults.get(input) !== pinned) {
        fail(`${workflowName}: input ${input} default '${defaults.get(input)}' != pinned '${pinned}'`);
      }
    }
    for (const [input, pinned] of expectedRetryInputs(config, workflowName)) {
      if (defaults.get(input) !== pinned) {
        fail(`${workflowName}: retry input ${input} must equal pinned retry policy (${pinned})`);
      }
      const envName = input.startsWith('embed_')
        ? `OPERON_EMBED_${input.slice('embed_'.length).toUpperCase()}`
        : `OPERON_LLM_${input.slice('llm_'.length).toUpperCase()}`;
      const wiring = `${envName}: \${{ inputs.${input} }}`;
      if (!text.includes(wiring)) {
        fail(`${workflowName}: retry input ${input} is not wired into the step env (${wiring})`);
      }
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

const config = loadConfig();
if (config !== null) {
  checkWorkflows(config);
  const reportFlag = process.argv.indexOf('--restbench-report');
  if (reportFlag !== -1 && process.argv[reportFlag + 1] !== undefined) {
    checkReport(config, process.argv[reportFlag + 1]);
  }
}
if (failures.length > 0) {
  for (const message of failures) console.error(`runner-config: ${message}`);
  process.exit(1);
}
console.log('runner-config: pinned workflow defaults, retry wiring and floors are consistent');
