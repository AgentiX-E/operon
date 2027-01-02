#!/usr/bin/env node
// E2E registry gate: validates benchmarks/E2E-REGISTRY.json, runs every
// registered benchmark protocol's --list (and deterministic --run) command and
// checks the recorded evidence result file of each protocol.

import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const registryPath = join(root, 'benchmarks', 'E2E-REGISTRY.json');
const failures = [];
const fail = (message) => failures.push(message);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const isStringArray = (value) => Array.isArray(value) && value.length > 0
  && value.every((entry) => isNonEmptyString(entry));

let registry;
try {
  registry = JSON.parse(readFileSync(registryPath, 'utf8'));
} catch (error) {
  console.error(`FAIL cannot read ${registryPath}: ${error.message}`);
  process.exit(1);
}
if (registry === null || typeof registry !== 'object' || Array.isArray(registry)) {
  console.error('FAIL registry must be a JSON object');
  process.exit(1);
}
if (registry.schema !== 'operon.e2e.registry/1') fail(`registry schema must be operon.e2e.registry/1, received ${String(registry.schema)}`);
if (!Array.isArray(registry.layers) || registry.layers.length === 0 || !registry.layers.every(isNonEmptyString)) {
  fail('registry needs a non-empty layers string array');
}
const layers = Array.isArray(registry.layers) ? registry.layers : [];
if (!Array.isArray(registry.requiredFeatures) || registry.requiredFeatures.length === 0
  || !registry.requiredFeatures.every(isNonEmptyString)) {
  fail('registry needs a non-empty requiredFeatures string array');
}
const requiredFeatures = Array.isArray(registry.requiredFeatures) ? registry.requiredFeatures : [];

const protocols = Array.isArray(registry.protocols) ? registry.protocols : [];
if (protocols.length === 0) fail('registry needs at least one protocol');
const protocolIds = new Set();
const protocolScripts = new Set();
for (const protocol of protocols) {
  if (protocol === null || typeof protocol !== 'object' || Array.isArray(protocol)) {
    fail('protocol entry must be an object');
    continue;
  }
  const label = isNonEmptyString(protocol.id) ? protocol.id : '(unnamed protocol)';
  if (!isNonEmptyString(protocol.id)) fail('protocol needs a non-empty id');
  else if (protocolIds.has(protocol.id)) fail(`duplicate protocol id ${protocol.id}`);
  else protocolIds.add(protocol.id);
  if (!isNonEmptyString(protocol.protocol)) fail(`${label}: protocol needs a non-empty name`);
  if (typeof protocol.needsNetwork !== 'boolean') fail(`${label}: needsNetwork must be a boolean`);
  if (!isStringArray(protocol.cases)) fail(`${label}: cases must be a non-empty string array`);
  if (!isNonEmptyString(protocol.script)) {
    fail(`${label}: script is required`);
    continue;
  }
  const scriptPath = join(root, protocol.script);
  if (!existsSync(scriptPath)) {
    fail(`${label}: script does not exist: ${protocol.script}`);
    continue;
  }
  protocolScripts.add(protocol.script);
  const listed = spawnSync(process.execPath, [scriptPath, '--list'], { cwd: root, encoding: 'utf8' });
  if (listed.status !== 0) {
    fail(`${label}: --list exited ${String(listed.status)}: ${(listed.stderr ?? '').trim().slice(0, 200)}`);
  } else {
    try {
      const payload = JSON.parse(listed.stdout.trim());
      if (payload.schema !== 'operon.bench.protocol/1') fail(`${label}: --list schema must be operon.bench.protocol/1`);
      if (payload.protocol !== protocol.protocol) fail(`${label}: --list protocol does not match the registry`);
      if (!Array.isArray(payload.cases) || payload.cases.length === 0) {
        fail(`${label}: --list must report at least one case`);
      } else {
        const expected = [...protocol.cases].sort().join(',');
        const actual = [...payload.cases].sort().join(',');
        if (expected !== actual) fail(`${label}: --list cases drifted from the registry`);
      }
    } catch (error) {
      fail(`${label}: --list output is not JSON: ${error.message}`);
    }
  }
  if (protocol.needsNetwork === false) {
    const run = spawnSync(process.execPath, [scriptPath, '--run'], { cwd: root, encoding: 'utf8' });
    if (run.status !== 0) {
      fail(`${label}: --run exited ${String(run.status)}: ${(run.stderr ?? '').trim().slice(0, 200)}`);
    } else {
      try {
        const report = JSON.parse(run.stdout.trim().split('\n').pop() ?? '');
        if (report.status !== 'passed') fail(`${label}: --run status must be passed`);
        if (!Number.isInteger(report.cases) || report.cases === 0) fail(`${label}: --run must report case count`);
      } catch (error) {
        fail(`${label}: --run output is not JSON: ${error.message}`);
      }
    }
  }
  if (!isNonEmptyString(protocol.evidence)) {
    fail(`${label}: evidence result file is required`);
  } else {
    const evidencePath = join(root, protocol.evidence);
    if (!existsSync(evidencePath)) {
      fail(`${label}: evidence file does not exist: ${protocol.evidence}`);
    } else {
      try {
        const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
        if (evidence === null || typeof evidence !== 'object' || Array.isArray(evidence)) {
          fail(`${label}: evidence must be a JSON object`);
        } else {
          if (evidence.schema !== 'operon.bench.protocol/1') fail(`${label}: evidence schema must be operon.bench.protocol/1`);
          if (evidence.protocol !== protocol.protocol) fail(`${label}: evidence protocol does not match the registry`);
          if (evidence.status !== 'passed') fail(`${label}: evidence status must be passed`);
          if (Array.isArray(protocol.cases) && evidence.cases !== protocol.cases.length) {
            fail(`${label}: evidence case count must match the registry`);
          }
        }
      } catch (error) {
        fail(`${label}: evidence is not JSON: ${error.message}`);
      }
    }
  }
}

const entries = Array.isArray(registry.entries) ? registry.entries : [];
if (entries.length === 0) fail('registry needs at least one entry');
const requiredTasks = Array.from({ length: 15 }, (_, index) => `T${index + 1}`);
const entryIds = new Set();
const featureCounts = new Map();
const layerCounts = new Map();
const taskCounts = new Map();
const coveredScripts = new Set();
for (const entry of entries) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    fail('entry must be an object');
    continue;
  }
  const label = isNonEmptyString(entry.id) ? entry.id : '(unnamed entry)';
  if (!isNonEmptyString(entry.id)) fail('entry needs a non-empty id');
  else if (entryIds.has(entry.id)) fail(`duplicate entry id ${entry.id}`);
  else entryIds.add(entry.id);
  if (!isNonEmptyString(entry.feature)) fail(`${label}: feature is required`);
  if (!isNonEmptyString(entry.layer) || !layers.includes(entry.layer)) fail(`${label}: layer must be one of ${layers.join(', ')}`);
  if (!isNonEmptyString(entry.entry)) fail(`${label}: entry path is required`);
  else if (!existsSync(join(root, entry.entry))) fail(`${label}: entry file does not exist: ${entry.entry}`);
  if (!isNonEmptyString(entry.command)) fail(`${label}: command is required`);
  if (!isStringArray(entry.datasets)) fail(`${label}: datasets must be a non-empty string array`);
  if (!isStringArray(entry.asserts)) fail(`${label}: asserts must be a non-empty string array`);
  if (!isStringArray(entry.gates)) fail(`${label}: gates must be a non-empty string array`);
  if (entry.tasks !== undefined) {
    if (!Array.isArray(entry.tasks) || entry.tasks.length === 0) {
      fail(`${label}: tasks must be a non-empty array when present`);
    } else {
      const seenTasks = new Set();
      for (const task of entry.tasks) {
        if (!requiredTasks.includes(task)) fail(`${label}: unknown task ${String(task)}`);
        else if (seenTasks.has(task)) fail(`${label}: duplicate task ${task}`);
        else {
          seenTasks.add(task);
          taskCounts.set(task, (taskCounts.get(task) ?? 0) + 1);
        }
      }
    }
  }
  if (entry.feature) featureCounts.set(entry.feature, (featureCounts.get(entry.feature) ?? 0) + 1);
  if (entry.layer) layerCounts.set(entry.layer, (layerCounts.get(entry.layer) ?? 0) + 1);
  if (protocolScripts.has(entry.entry)) coveredScripts.add(entry.entry);
}
for (const feature of requiredFeatures) {
  if (!featureCounts.has(feature)) fail(`required feature has no E2E entry: ${feature}`);
}
for (const layer of layers) {
  if (!layerCounts.has(layer)) fail(`layer has no E2E entry: ${layer}`);
}
for (const task of requiredTasks) {
  if (!taskCounts.has(task)) fail(`plan task ${task} has no E2E registry entry`);
}
for (const script of protocolScripts) {
  if (!coveredScripts.has(script)) fail(`protocol script has no registry entry: ${script}`);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log(`e2e registry audit ok: ${entries.length} entries, ${protocols.length} protocols, ${featureCounts.size} features, ${layerCounts.size} layers, ${taskCounts.size} tasks`);
