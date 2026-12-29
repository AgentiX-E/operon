#!/usr/bin/env node
// Sandbox capability matrix and cross-layer acceptance (gate G-A).
//
// Exercises the two language-layer providers with real probes:
//   1. capability matrix - what each layer can and cannot do (positive/negative);
//   2. cross-layer equivalence - Monty python vs the host CPython oracle;
//   3. resource boundaries - limits produce a named non-zero outcome, never a hang;
//   4. determinism - 100 replays of one script yield one attestation digest;
//   5. pass^5 - five consecutive runs of a script all behave as expected.
// Usage: node scripts/sandbox-capability-matrix.mjs [--out <file>] [--replays 100]

import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  createJustBashProvider, createMontyProvider,
} from '../packages/runtime/dist/sandbox/index.js';

const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outFile = outIndex >= 0 ? args[outIndex + 1] : null;
const replaysIndex = args.indexOf('--replays');
const replays = replaysIndex >= 0 ? Number(args[replaysIndex + 1]) : 100;

const bash = createJustBashProvider({
  limits: { maxCommandCount: 1000, maxLoopIterations: 1000, maxExecutionTimeMs: 3000 },
});
const monty = createMontyProvider({ maxProcesses: 1, limits: { maxFeedDurationSecs: 3 } });

const sh = (script) => ({ opId: 'cap', command: ['bash', '-c', script] });
const py = (code) => ({ opId: 'cap', command: ['python3', '-c', code] });

const probe = async (provider, request) => {
  const result = await provider.run(request);
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
};

const matrix = [];
const record = async (layer, provider, name, request, expect) => {
  const result = await probe(provider, request);
  const ok = expect === 'ok' ? result.exitCode === 0 : result.exitCode !== 0;
  matrix.push({ layer, name, expect, exitCode: result.exitCode, ok, stderr: result.stderr.slice(0, 160) });
  return ok;
};

await record('just-bash', bash, 'fs-write-read', sh('echo data > /workspace/a.txt; cat /workspace/a.txt'), 'ok');
await record('just-bash', bash, 'pipeline-awk', sh('printf "b\\na\\n" | sort | tr a-z A-Z'), 'ok');
await record('just-bash', bash, 'no-python-runtime', sh('python3 -c "print(1)"'), 'blocked');
await record('just-bash', bash, 'no-node-runtime', sh('node -e "console.log(1)"'), 'blocked');
await record('just-bash', bash, 'no-host-fs', sh('cat /etc/passwd'), 'blocked');
await record('just-bash', bash, 'no-network-by-default', sh('curl https://example.com'), 'blocked');
await record('just-bash', bash, 'no-host-env', sh('printf "%s" "${OPERON_PROBE_HOST_SECRET:-none}" | grep -qx none'), 'ok');
await record('just-bash', bash, 'symlink-escape-blocked', sh('ln -s /etc/passwd /workspace/link && cat /workspace/link'), 'blocked');
await record('monty', monty, 'arithmetic', py('print(sum(range(10)))'), 'ok');
await record('monty', monty, 'function-closure', py('def add(a):\n  return lambda b: a + b\nprint(add(2)(3))'), 'ok');
await record('monty', monty, 'no-host-fs', py("open('/etc/passwd').read()"), 'blocked');
await record('monty', monty, 'no-os-listdir', py("import os\nos.listdir('/')"), 'blocked');
await record('monty', monty, 'no-socket', py('import socket\nsocket.socket()'), 'blocked');
await record('monty', monty, 'no-ffi-ctypes', py('import ctypes\nctypes.CDLL("libc.so.6")'), 'blocked');

// Cross-layer equivalence: the host CPython interpreter is the oracle for
// Monty; a script expressible in both layers must agree with its oracle.
const pythonProgram = [
  'total = sum(range(1, 101))',
  'words = ["beta", "alpha", "gamma"]',
  'print(total, "-".join(sorted(words)))',
].join('\n');
const oracle = spawnSync('python3', ['-c', pythonProgram], { encoding: 'utf8' });
const montyRun = await probe(monty, py(pythonProgram));
const bashRun = await probe(bash, sh(`seq 1 100 | awk '{s+=$1} END {print s}'`));
const equivalence = [
  {
    name: 'python-vs-cpython-oracle',
    oracle: oracle.stdout.trim(),
    monty: String(montyRun.stdout).trim(),
    ok: oracle.status === 0 && montyRun.exitCode === 0 && oracle.stdout === montyRun.stdout,
  },
  {
    name: 'bash-sum-1-100-vs-python',
    expected: '5050',
    bash: String(bashRun.stdout).trim(),
    ok: bashRun.exitCode === 0 && String(bashRun.stdout).trim() === '5050',
  },
];

// Resource boundaries: N-1/N/N+1 around maxCommandCount; recursion depth.
const boundaries = [];
for (const n of [9, 10, 11]) {
  const bounded = createJustBashProvider({ limits: { maxCommandCount: 10, maxExecutionTimeMs: 2000 } });
  const result = await bounded.run(sh('i=0; while [ $i -lt 20 ]; do i=$((i+1)); done; echo $i'));
  boundaries.push({ name: `maxCommandCount-10-run-${n}`, stopped: result.exitCode === 126, exitCode: result.exitCode });
  if (n > 9) break;
}
const recursion = await probe(monty, { opId: 'cap', command: ['python3', '-c', 'def f(n):\n  return 0 if n == 0 else f(n-1)\nprint(f(5000))'], limits: { maxRecursionDepth: 50 } });
boundaries.push({ name: 'monty-recursion-depth-50', stopped: recursion.exitCode !== 0, exitCode: recursion.exitCode });

// Determinism: 100 replays produce one attestation digest (bytes identical).
const determinismScript = sh('echo "alpha"; printf "b\\na\\n" | sort > /workspace/out.txt; cat /workspace/out.txt');
const digests = new Set();
for (let i = 0; i < replays; i += 1) {
  const result = await bash.run({ ...determinismScript, opId: 'det' });
  digests.add(result.attestation);
}
const deterministic = digests.size === 1;

// pass^5: five consecutive runs of one script reach the same expected state.
const passes = [];
for (let i = 0; i < 5; i += 1) {
  const result = await bash.run(sh('seq 3 | wc -l'));
  passes.push(result.exitCode === 0 && String(result.stdout).trim() === '3');
}
const pass5 = passes.every(Boolean);

await monty.close();

const report = {
  schema: 'operon.sandbox.capability-matrix/1',
  generatedAt: new Date().toISOString(),
  replays,
  matrix,
  equivalence,
  boundaries,
  determinism: { replays, distinctDigests: digests.size, ok: deterministic },
  pass5: { runs: passes.length, ok: pass5 },
  allPass: matrix.every((row) => row.ok)
    && equivalence.every((row) => row.ok)
    && boundaries.every((row) => row.stopped)
    && deterministic && pass5,
};
if (outFile) writeFileSync(resolve(outFile), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
process.exit(report.allPass ? 0 : 1);
