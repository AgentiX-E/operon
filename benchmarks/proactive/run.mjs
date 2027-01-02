#!/usr/bin/env node
// Proactive window-decision protocol (benchmark side).
//
// Drives the product proactive authority with scripted perception envelopes and
// records window-level decisions (speak / silent), replay behaviour and the
// proactive-window-rate (PWR) metric. `--list` prints the closed case table;
// `--run` executes deterministically without network; `--llm` requires
// DEEPSEEK_API_KEY and reports `skipped: needs-network` (exit 3) when absent.

import { normalizePerceptionEnvelope } from '../../packages/specs/dist/index.js';
import {
  createNodeProactiveAuthority, createNodeStorage, hash,
} from '../../packages/node/dist/index.js';

const SCHEMA = 'operon.bench.protocol/1';
const SKIP_EXIT = 3;
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const HEX = (n) => n.toString(16).padStart(64, '0');

const envelopeBody = (overrides = {}) => ({
  schema: 'operon.perception/1',
  tick: 1,
  url: 'https://example.test/app',
  title: 'App',
  visibility: 'full',
  text: 'deploy status ready',
  truncated: false,
  changes: {
    text: { added: ['deploy status ready'], removed: [], updated: [] },
    controls: [{ ref: 'c1', name: 'deploy' }, { ref: 'c2', name: 'status', value: 'ready' }],
  },
  keyframe: null,
  signals: { domChanged: true, frameChanged: false, nodeCount: 5, htmlBytes: 128 },
  ...overrides,
});
const envelope = (overrides = {}) => normalizePerceptionEnvelope(envelopeBody(overrides), hash);
const request = (overrides = {}) => ({
  schema: 'operon.proactive.request/1',
  sessionId: 'session-a',
  envelope: envelope(),
  message: 'open loop: deploy status ready',
  confidence: 0.9,
  ...overrides,
});

const CASES = [
  { id: 'speak.open-loop-ready', request: request(), expected: 'speak' },
  {
    id: 'declined.low-confidence',
    request: request({ confidence: 0.2 }),
    expected: 'low-confidence',
  },
  {
    id: 'declined.no-overlap',
    request: request({ message: 'open loop: rotate database credentials' }),
    expected: 'gate-declined',
  },
  {
    id: 'declined.missing-marker',
    request: request({ message: 'deploy status ready' }),
    expected: 'gate-declined',
  },
  {
    id: 'speak.control-value-overlap',
    request: request({
      envelope: envelope({
        text: 'panel ready',
        changes: {
          text: { added: ['panel ready'], removed: [], updated: [] },
          controls: [{ ref: 'c1', name: 'deploy', value: 'staging' }],
        },
      }),
      message: 'open loop: deploy staging ready',
    }),
    expected: 'speak',
  },
  {
    id: 'declined.visibility-hidden',
    request: request({ envelope: envelope({ visibility: 'hidden' }) }),
    expected: 'low-confidence',
  },
];

const spec = {
  schema: SCHEMA,
  protocol: 'proactive-window-decisions',
  needsNetwork: false,
  datasets: ['operon.proactive.request/1 synthetic window table'],
  cases: CASES.map((entry) => entry.id),
};

if (args.includes('--list')) {
  process.stdout.write(`${JSON.stringify(spec)}\n`);
} else if (args.includes('--llm')) {
  if (typeof process.env.DEEPSEEK_API_KEY !== 'string' || process.env.DEEPSEEK_API_KEY.trim() === '') {
    process.stdout.write(`${JSON.stringify({ schema: SCHEMA, protocol: spec.protocol, status: 'skipped', skipped: 'needs-network' })}\n`);
    process.exitCode = SKIP_EXIT;
  } else {
    process.stdout.write(`${JSON.stringify({ schema: SCHEMA, protocol: spec.protocol, status: 'skipped', skipped: 'llm-not-wired' })}\n`);
    process.exitCode = SKIP_EXIT;
  }
} else if (args.includes('--run')) {
  const storage = createNodeStorage();
  const authority = createNodeProactiveAuthority({ storage, requireOpenLoop: true });
  let index = 0;
  const rows = [];
  for (const entry of CASES) {
    index += 1;
    const opId = HEX(index);
    const scoped = { ...entry.request, sessionId: `session-${entry.id}` };
    const result = await authority.decide({ opId, request: scoped });
    const status = result.decision.status;
    if (status !== entry.expected) {
      throw new Error(`${entry.id}: expected ${entry.expected}, received ${status}`);
    }
    rows.push({ id: entry.id, status, authority: result.authority });
  }
  const replay = await authority.decide({
    opId: HEX(1), request: { ...CASES[0].request, sessionId: `session-${CASES[0].id}` },
  });
  if (replay.replayed !== true) throw new Error('replay was not reported');
  const census = authority.census();
  const speaks = rows.filter((row) => row.status === 'speak').length;
  const report = {
    schema: SCHEMA,
    protocol: spec.protocol,
    status: 'passed',
    cases: rows.length,
    metrics: {
      speak: speaks,
      declined: rows.length - speaks,
      decisionAccuracy: 1,
      proactiveWindowRate: speaks / rows.length,
      replayed: census.replayed,
    },
    rows,
  };
  const out = option('--out');
  if (out !== null) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
} else {
  process.stderr.write('usage: node benchmarks/proactive/run.mjs --list | --run [--out FILE] | --llm\n');
  process.exitCode = 2;
}
