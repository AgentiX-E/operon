#!/usr/bin/env node
// Dependency boundary and export-surface gate for the three packages.
//
// 1. specs imports nothing; the other packages import only specs and local
//    modules (plus node builtins). agent must never import skills.
// 2. No package names operon-lab, db-stack or a domain engine.
// 3. The documented export surface exists at runtime.

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];

const importRe = /(?:from\s+|import\s*\()\s*['"]([^'"]+)['"]/g;
for (const pkg of ['specs', 'agent', 'skills']) {
  const dir = join(root, 'packages', pkg, 'src');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs'))) {
    const source = readFileSync(join(dir, file), 'utf8');
    const rel = `packages/${pkg}/src/${file}`;
    const specs = [...source.matchAll(importRe)].map((m) => m[1]);
    for (const spec of specs) {
      const local = spec.startsWith('./') || spec.startsWith('../');
      const nodeBuiltin = spec.startsWith('node:');
      if (pkg === 'specs') {
        failures.push(`${rel}: specs must not import (${spec})`);
      } else if (!(spec === '@agentix-e/operon-specs' || local || nodeBuiltin)) {
        failures.push(`${rel}: disallowed import ${spec}`);
      }
      if (pkg === 'agent' && (spec.includes('operon-skills') || spec.includes('skills'))) {
        failures.push(`${rel}: agent must not import skills (${spec})`);
      }
      if (pkg === 'skills' && spec.includes('operon-agent')) {
        failures.push(`${rel}: skills must not import agent (${spec})`);
      }
    }
    if (/(?:operon-lab|db-stack|micro-kinetic|cortex)/i.test(source)) {
      failures.push(`${rel}: must not reference the lab or a domain engine`);
    }
    if (pkg === 'specs' && /process\.env/.test(source)) {
      failures.push(`${rel}: specs must not read the environment`);
    }
  }
}

const expectedDeps = { specs: 0, agent: 1, skills: 1 };
for (const [pkg, count] of Object.entries(expectedDeps)) {
  const manifest = JSON.parse(readFileSync(join(root, 'packages', pkg, 'package.json'), 'utf8'));
  const deps = Object.keys(manifest.dependencies ?? {});
  if (deps.length !== count || (count === 1 && deps[0] !== '@agentix-e/operon-specs')) {
    failures.push(`packages/${pkg}/package.json: unexpected dependencies ${JSON.stringify(deps)}`);
  }
}

const required = {
  specs: ['STORAGE_METHODS', 'ASK_FIELDS', 'ASK_ERRORS', 'BEHAVIOR_FORBIDDEN_FIELDS', 'SKILL_GATE_ORDER', 'NO_POSITION'],
  agent: ['createAgent', 'createWorker', 'planToDefinition', 'compileDraft', 'repairDefinition', 'resolveCapabilities',
    'interpretStep', 'runGates', 'commitBatch', 'parseVerdict', 'DecisionGuard', 'createAskEnvelope', 'answerAsk',
    'AskSession', 'toEvents', 'foldAgUiEvents', 'applyJsonPatch', 'BehaviorLog', 'ReviewStore'],
  skills: ['evaluateGates', 'SkillWiki', 'AliasLedger', 'buildIndex', 'search', 'ingest', 'induceSkill',
    'applyEdit', 'refineSkill', 'dueDistill', 'refineSignal'],
};
for (const [pkg, names] of Object.entries(required)) {
  const mod = await import(pathToFileURL(join(root, 'packages', pkg, 'src', 'index.mjs')).href);
  for (const name of names) {
    if (!(name in mod)) failures.push(`packages/${pkg}: missing export ${name}`);
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log('dependency boundaries and export surface OK');
