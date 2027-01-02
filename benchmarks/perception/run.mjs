#!/usr/bin/env node
// Perception compression protocol (benchmark side).
//
// Drives the product browser perception pipeline (captureSnapshot +
// buildEnvelope) over a fixed 18-tick control page and asserts event recall,
// byte compression, and build latency. `--list` prints the closed case table;
// `--run` executes deterministically without network.
//
// The 18 ticks cover 8 event classes:
//   1. initial-snapshot         (tick01, emitted)
//   2. text-addition            (tick02, tick13, tick09, emitted)
//   3. text-update              (tick04, tick15, emitted)
//   4. text-removal             (tick05, tick18, emitted)
//   5. control-change           (tick06 value, tick07 add, tick12 state, tick16 value, emitted)
//   6. frame-change             (tick10 initial keyframe, tick17 changed frame, emitted)
//   7. visibility-change        (tick08 hidden-only suppressed, tick09 restored + text emitted)
//   8. silent-unchanged         (tick03, tick11 same frame, tick14, suppressed -> null)
// 14 ticks must emit an envelope; 4 ticks must be suppressed (null).

import {
  captureSnapshot, buildEnvelope, dhash,
} from '../../packages/browser/dist/index.js';
import { agent as __agent } from '../../packages/runtime/dist/index.js';

const { hash } = __agent;
const SCHEMA = 'operon.bench.protocol/1';
const LATENCY_ITERATIONS = 30;
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const BASE_LINES = [
  'Deploy console / production environment overview',
  'service api-gateway status healthy latency 42ms region eu-west-1',
  'service worker-pool status healthy queue depth 3 region eu-west-1',
  'service billing-adapter status degraded errors 12 region us-east-1',
  'last deployment release-2026-01-02 build 4812 completed successfully',
  'rollback checkpoint release-2025-12-28 build 4790 available',
  'canary traffic 5 percent error budget remaining 97 percent',
  'incident feed no open incidents for the selected service group',
];

const BASE_CONTROLS = [
  { ref: 'search', name: 'Search services', value: '', disabled: false },
  { ref: 'deploy-btn', name: 'Deploy build', value: 'staging', disabled: false },
];

const cloneControls = (controls) => controls.map((control) => ({ ...control }));

// Frame A and frame B produce clearly different dHash values (ascending vs
// descending column gradients), so tick17 crosses the frame threshold.
function frame(width, height, descending) {
  const pixels = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      pixels.push(descending ? 8 - (x % 9) : x % 9);
    }
  }
  return { width, height, pixels };
}
const FRAME_A = frame(9, 8, false);
const FRAME_B = frame(9, 8, true);

// Each step patches the control page state cumulatively. `image` selects the
// frame supplied on that tick: null, 'A', or 'B'.
const STEPS = [
  {
    id: 'tick01.initial-snapshot',
    event: 'initial-snapshot',
    expectEmit: true,
    patch: () => ({}),
    image: null,
  },
  {
    id: 'tick02.text-addition',
    event: 'text-addition',
    expectEmit: true,
    patch: (state) => ({
      lines: [...state.lines, 'service search-index status healthy shards 6 region eu-west-1'],
    }),
    image: null,
  },
  {
    id: 'tick03.silent-unchanged',
    event: 'silent-unchanged',
    expectEmit: false,
    patch: () => ({}),
    image: null,
  },
  {
    id: 'tick04.text-update',
    event: 'text-update',
    expectEmit: true,
    patch: (state) => {
      const lines = [...state.lines];
      lines[1] = 'service api-gateway status healthy latency 51ms region eu-west-1';
      return { lines };
    },
    image: null,
  },
  {
    id: 'tick05.text-removal',
    event: 'text-removal',
    expectEmit: true,
    patch: (state) => ({ lines: state.lines.slice(0, -1) }),
    image: null,
  },
  {
    id: 'tick06.control-value-change',
    event: 'control-change',
    expectEmit: true,
    patch: (state) => {
      const controls = cloneControls(state.controls);
      controls[0].value = 'gateway';
      return { controls };
    },
    image: null,
  },
  {
    id: 'tick07.control-addition',
    event: 'control-change',
    expectEmit: true,
    patch: (state) => ({
      controls: [...cloneControls(state.controls), {
        ref: 'rollback-btn', name: 'Rollback', value: 'checkpoint', disabled: false,
      }],
    }),
    image: null,
  },
  {
    id: 'tick08.visibility-hidden-suppressed',
    event: 'visibility-change',
    expectEmit: false,
    patch: () => ({ visibility: 'hidden' }),
    image: null,
  },
  {
    id: 'tick09.visibility-restored-text-addition',
    event: 'visibility-change',
    expectEmit: true,
    patch: (state) => ({
      visibility: 'full',
      lines: [...state.lines, 'canary analysis ready for promotion decision'],
    }),
    image: null,
  },
  {
    id: 'tick10.frame-initial-keyframe',
    event: 'frame-change',
    expectEmit: true,
    patch: () => ({}),
    image: 'A',
  },
  {
    id: 'tick11.frame-unchanged-suppressed',
    event: 'silent-unchanged',
    expectEmit: false,
    patch: () => ({}),
    image: 'A',
  },
  {
    id: 'tick12.control-state-change',
    event: 'control-change',
    expectEmit: true,
    patch: (state) => {
      const controls = cloneControls(state.controls);
      controls[0].disabled = true;
      return { controls };
    },
    image: null,
  },
  {
    id: 'tick13.text-addition-two',
    event: 'text-addition',
    expectEmit: true,
    patch: (state) => ({
      lines: [
        ...state.lines,
        'service notification-relay status healthy delivered 1840 messages',
        'service audit-shipper status healthy buffered 0 records',
      ],
    }),
    image: null,
  },
  {
    id: 'tick14.silent-unchanged-2',
    event: 'silent-unchanged',
    expectEmit: false,
    patch: () => ({}),
    image: null,
  },
  {
    id: 'tick15.text-update-second',
    event: 'text-update',
    expectEmit: true,
    patch: (state) => {
      const lines = [...state.lines];
      lines[4] = 'last deployment release-2026-01-02 build 4813 completed successfully';
      return { lines };
    },
    image: null,
  },
  {
    id: 'tick16.control-value-change-2',
    event: 'control-change',
    expectEmit: true,
    patch: (state) => {
      const controls = cloneControls(state.controls);
      controls[1].value = 'production';
      return { controls };
    },
    image: null,
  },
  {
    id: 'tick17.frame-change',
    event: 'frame-change',
    expectEmit: true,
    patch: () => ({}),
    image: 'B',
  },
  {
    id: 'tick18.text-removal-multi',
    event: 'text-removal',
    expectEmit: true,
    patch: (state) => ({ lines: state.lines.slice(0, -2) }),
    image: null,
  },
];

const CASES = STEPS.map((step) => ({
  id: step.id,
  event: step.event,
  expectEmit: step.expectEmit,
}));

const spec = {
  schema: SCHEMA,
  protocol: 'perception-compression',
  needsNetwork: false,
  datasets: ['operon.perception/1 fixed 18-tick control page'],
  cases: CASES.map((entry) => entry.id),
};

/** Execute the fixed 18-tick sequence through the product perception pipeline. */
function execute({ measure = false } = {}) {
  let state = {
    url: 'https://console.example.test/deployments',
    title: 'Deploy Console',
    visibility: 'full',
    lines: [...BASE_LINES],
    controls: cloneControls(BASE_CONTROLS),
    nodeCount: 412,
    htmlBytes: 48_000,
  };
  let previous = null;
  let previousImageDigest = null;
  const rows = [];
  const envelopes = [];
  const latencies = [];
  let inputBytes = 0;

  for (let tick = 0; tick < STEPS.length; tick += 1) {
    const step = STEPS[tick];
    const patch = step.patch(state);
    state = { ...state, ...patch };
    const started = measure ? performance.now() : 0;
    const current = captureSnapshot({
      url: state.url,
      title: state.title,
      visibility: state.visibility,
      lines: state.lines,
      text: state.lines.join('\n'),
      controls: state.controls,
      nodeCount: state.nodeCount,
      htmlBytes: state.htmlBytes + tick * 37,
    });
    const image = step.image === 'A' ? FRAME_A : step.image === 'B' ? FRAME_B : null;
    const envelope = buildEnvelope({
      tick,
      previous,
      current,
      image,
      previousImageDigest,
      hash,
    });
    if (measure) latencies.push(performance.now() - started);
    inputBytes += current.htmlBytes;
    if (image !== null) {
      // Track the digest of the most recent frame the pipeline observed.
      previousImageDigest = dhash(image);
    }
    previous = current;
    const emitted = envelope !== null;
    const envelopeBytes = emitted
      ? Buffer.byteLength(JSON.stringify(envelope), 'utf8') : 0;
    if (emitted) envelopes.push(envelope);
    rows.push({
      tick: tick + 1,
      id: step.id,
      event: step.event,
      expectEmit: step.expectEmit,
      emitted,
      htmlBytes: current.htmlBytes,
      envelopeBytes,
    });
  }
  return { rows, envelopes, latencies, inputBytes };
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

if (args.includes('--list')) {
  process.stdout.write(`${JSON.stringify(spec)}\n`);
} else if (args.includes('--run')) {
  const result = execute({ measure: false });
  const recallExpected = STEPS.filter((step) => step.expectEmit).length;
  const emittedCount = result.rows.filter((row) => row.expectEmit && row.emitted).length;
  const suppressedCorrectly = result.rows.filter((row) => !row.expectEmit && !row.emitted).length;
  const suppressedExpected = STEPS.length - recallExpected;
  const outputBytes = result.envelopes.reduce(
    (total, envelope) => total + Buffer.byteLength(JSON.stringify(envelope), 'utf8'), 0,
  );
  const compressionRatio = result.inputBytes / outputBytes;

  const samples = [];
  for (let iteration = 0; iteration < LATENCY_ITERATIONS; iteration += 1) {
    const pass = execute({ measure: true });
    samples.push(...pass.latencies);
  }
  samples.sort((left, right) => left - right);
  const latencyP50Ms = Number(percentile(samples, 0.5).toFixed(4));
  const latencyP95Ms = Number(percentile(samples, 0.95).toFixed(4));

  const failures = [];
  if (emittedCount !== recallExpected) {
    failures.push(`recall ${emittedCount}/${recallExpected}`);
  }
  if (suppressedCorrectly !== suppressedExpected) {
    failures.push(`suppressed ${suppressedCorrectly}/${suppressedExpected}`);
  }
  for (const row of result.rows) {
    if (row.expectEmit && !row.emitted) failures.push(`missing envelope on ${row.id}`);
    if (!row.expectEmit && row.emitted) failures.push(`unexpected envelope on ${row.id}`);
  }
  if (compressionRatio < 10) {
    failures.push(`compressionRatio ${compressionRatio.toFixed(3)} < 10`);
  }
  if (latencyP95Ms > 250) {
    failures.push(`latencyP95Ms ${latencyP95Ms} > 250`);
  }

  const report = {
    schema: SCHEMA,
    protocol: spec.protocol,
    status: failures.length === 0 ? 'passed' : 'failed',
    cases: result.rows.length,
    metrics: {
      recall: emittedCount,
      recallExpected,
      compressionRatio: Number(compressionRatio.toFixed(3)),
      inputBytes: result.inputBytes,
      outputBytes,
      tokenEstimateIn: Math.ceil(result.inputBytes / 4),
      tokenEstimateOut: Math.ceil(outputBytes / 4),
      latencyP50Ms,
      latencyP95Ms,
    },
    rows: result.rows,
  };
  const out = option('--out');
  if (out !== null) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (failures.length > 0) {
    process.stderr.write(`perception protocol failed: ${failures.join('; ')}\n`);
    process.exitCode = 1;
  }
} else {
  process.stderr.write('usage: node benchmarks/perception/run.mjs --list | --run [--out FILE]\n');
  process.exitCode = 2;
}
