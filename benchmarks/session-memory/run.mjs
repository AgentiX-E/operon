#!/usr/bin/env node
// Session-memory protocol (benchmark side).
//
// Adapts inline LoCoMo, LongMemEval and MemoryAgentBench shaped records into
// the session-memory evaluation shape, scores exact match and token F1, and
// drives the node session host over a two-turn session with a session-scoped
// recall. Deterministic without network; `--llm` needs DEEPSEEK_API_KEY and
// reports `skipped: needs-network` (exit 3) when absent.

import { createNodeSessionHost } from '../../packages/node/dist/index.js';

const SCHEMA = 'operon.bench.protocol/1';
const SKIP_EXIT = 3;
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const LOCOMO = {
  dataset: 'locomo-like',
  samples: [
    { sample_id: 'conv-1', qa: [{ question: 'Where is the order?', answer: 'warehouse', evidence: ['turn-2'] }] },
    { sample_id: 'conv-2', qa: [{ question: 'Who reported it?', answer: 'alice', evidence: ['turn-4'] }] },
  ],
};
const LONGMEMEVAL = {
  dataset: 'longmemeval-like',
  questions: [
    { question_id: 'q-1', question: 'What did we deploy?', answer: 'checkout service', haystack_session_ids: ['s-1'] },
  ],
};
const MEMORYAGENTBENCH = {
  dataset: 'memoryagentbench-like',
  tasks: [
    { task_id: 'mab-1', query: 'What is the retry limit?', gold: 'three attempts' },
  ],
};

const normalizeToken = (text) => text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
const exactMatch = (prediction, gold) => normalizeToken(prediction).join(' ') === normalizeToken(gold).join(' ');
const tokenF1 = (prediction, gold) => {
  const predTokens = normalizeToken(prediction);
  const goldTokens = normalizeToken(gold);
  if (predTokens.length === 0 || goldTokens.length === 0) return 0;
  const remaining = [...goldTokens];
  let overlap = 0;
  for (const token of predTokens) {
    const at = remaining.indexOf(token);
    if (at !== -1) {
      overlap += 1;
      remaining.splice(at, 1);
    }
  }
  if (overlap === 0) return 0;
  const precision = overlap / predTokens.length;
  const recall = overlap / goldTokens.length;
  return (2 * precision * recall) / (precision + recall);
};

const adapters = {
  locomo: (data) => data.samples.flatMap((sample) => sample.qa.map((item) => ({
    id: `${sample.sample_id}:${item.question}`, question: item.question, gold: item.answer, evidence: item.evidence,
  }))),
  longmemeval: (data) => data.questions.map((item) => ({
    id: item.question_id, question: item.question, gold: item.answer, evidence: item.haystack_session_ids,
  })),
  memoryagentbench: (data) => data.tasks.map((item) => ({
    id: item.task_id, question: item.query, gold: item.gold, evidence: [],
  })),
};

const CASES = [
  'locomo.adapter', 'longmemeval.adapter', 'memoryagentbench.adapter',
  'score.exact-match', 'score.token-f1', 'session.two-turn-recall',
];

const spec = {
  schema: SCHEMA,
  protocol: 'session-memory-adapters',
  needsNetwork: false,
  datasets: ['LoCoMo-shaped', 'LongMemEval-shaped', 'MemoryAgentBench-shaped'],
  cases: CASES,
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
  const rows = [];
  const locomo = adapters.locomo(LOCOMO);
  const longMem = adapters.longmemeval(LONGMEMEVAL);
  const mab = adapters.memoryagentbench(MEMORYAGENTBENCH);
  if (locomo.length !== 2) throw new Error(`locomo adapter expected 2 items, received ${locomo.length}`);
  if (longMem.length !== 1) throw new Error(`longmemeval adapter expected 1 item, received ${longMem.length}`);
  if (mab.length !== 1) throw new Error(`memoryagentbench adapter expected 1 item, received ${mab.length}`);
  rows.push({ id: 'locomo.adapter', items: locomo.length });
  rows.push({ id: 'longmemeval.adapter', items: longMem.length });
  rows.push({ id: 'memoryagentbench.adapter', items: mab.length });
  if (!exactMatch('Warehouse.', locomo[0].gold)) throw new Error('exact match failed on punctuation case');
  if (exactMatch('dock', locomo[0].gold)) throw new Error('exact match accepted a wrong answer');
  rows.push({ id: 'score.exact-match', value: 1 });
  const f1 = tokenF1('three retry attempts', mab[0].gold);
  if (!(f1 > 0.5 && f1 < 1)) throw new Error(`token F1 out of range: ${f1}`);
  rows.push({ id: 'score.token-f1', value: Number(f1.toFixed(4)) });

  const requests = [];
  const memory = {
    provider: {
      recall: async (request) => {
        requests.push(request);
        return { items: [{ id: 'm1', text: 'orders live in the warehouse' }] };
      },
    },
    issueTicket: async () => ({ schema: 'operon.memory.ticket/1', token: 'ticket' }),
  };
  const host = createNodeSessionHost({ memory });
  const first = await host.turn({ sessionId: 'session-bench', role: 'user', text: 'Where are the orders?' });
  const second = await host.turn({ sessionId: 'session-bench', role: 'assistant', text: 'They live in the warehouse.' });
  if (first.ordinal !== 0 || second.ordinal !== 1) throw new Error('session turns were not ordered');
  const summary = host.summary('session-bench');
  if (summary.turns !== 2) throw new Error(`summary expected 2 turns, received ${String(summary.turns)}`);
  const recall = await host.recall({ sessionId: 'session-bench', query: 'warehouse', scope: 'session' });
  const recalled = recall.recalled.items;
  if (recalled.length !== 1) throw new Error('session recall returned no item');
  const sent = requests[0];
  if (sent.context.sessionId !== 'session-bench' || sent.context.scope !== 'session') {
    throw new Error('session recall did not carry the session context');
  }
  rows.push({ id: 'session.two-turn-recall', turns: summary.turns, recalled: recalled.length });

  const report = {
    schema: SCHEMA,
    protocol: spec.protocol,
    status: 'passed',
    cases: rows.length,
    metrics: {
      adapters: 3,
      exactMatch: 1,
      tokenF1: Number(f1.toFixed(4)),
      sessionTurns: summary.turns,
      recallItems: recalled.length,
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
  process.stderr.write('usage: node benchmarks/session-memory/run.mjs --list | --run [--out FILE] | --llm\n');
  process.exitCode = 2;
}
