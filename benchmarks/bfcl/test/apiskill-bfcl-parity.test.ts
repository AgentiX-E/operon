import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createBfclWorld, evaluateBfclAgentic } from '../dist/index.js';

interface MemorySequence {
  calls: string[];
  stepDigests: string[];
}

interface AgenticCase {
  modelResponse: unknown;
  possibleAnswers: string[];
  valid: boolean;
  errorType: string | null;
}

interface ParityFixture {
  upstream: string;
  memory: MemorySequence[];
  agentic: AgenticCase[];
}

const fixture = JSON.parse(readFileSync(
  new URL('./fixtures/bfcl-memory-parity.json', import.meta.url),
  'utf8',
)) as ParityFixture;

/** Canonical JSON matching Python `json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False)`. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : 1));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function stepDigest(result: unknown, memory: string): string {
  return createHash('sha256')
    .update(canonicalJson({ memory, result }))
    .digest('hex');
}

test('MemoryAPI_rec_sum replays the pinned upstream oracle step for step', async () => {
  let stepsChecked = 0;
  for (const [index, sequence] of fixture.memory.entries()) {
    const world = createBfclWorld({ involvedClasses: ['MemoryAPI_rec_sum'] });
    for (const [step, call] of sequence.calls.entries()) {
      const output: unknown = JSON.parse(await world.executeOne(call));
      const state = world.state().MemoryAPI_rec_sum as { memory: string };
      assert.equal(
        stepDigest(output, state.memory),
        sequence.stepDigests[step],
        `memory sequence ${index} step ${step}: ${call.slice(0, 80)}`,
      );
      stepsChecked += 1;
    }
  }
  assert.ok(fixture.memory.length >= 40, `expected 40 sequences, got ${fixture.memory.length}`);
  assert.ok(stepsChecked >= 320, `expected 320 replayed steps, got ${stepsChecked}`);
});

test('evaluateBfclAgentic matches the pinned upstream oracle answer by answer', async () => {
  let validCount = 0;
  for (const [index, item] of fixture.agentic.entries()) {
    const outcome = evaluateBfclAgentic({
      modelResponse: item.modelResponse,
      possibleAnswers: item.possibleAnswers,
    });
    assert.equal(outcome.valid, item.valid, `agentic case ${index} validity`);
    assert.equal(outcome.errorType, item.errorType, `agentic case ${index} error type`);
    if (outcome.valid) validCount += 1;
  }
  assert.ok(fixture.agentic.length >= 200, `expected 200 cases, got ${fixture.agentic.length}`);
  assert.ok(validCount >= 20, `expected a mix of valid and invalid cases, got ${validCount} valid`);
});
