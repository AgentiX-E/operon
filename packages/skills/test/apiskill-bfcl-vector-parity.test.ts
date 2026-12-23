import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createBfclWorld } from '../dist/index.js';

interface VectorSequence {
  calls: string[];
  results: string[];
  stepDigests: string[];
  scenario?: {
    core_memory: { next_id: number; store: Record<string, string> };
    archival_memory: { next_id: number; store: Record<string, string> };
  };
}

interface VectorFixture {
  upstream: string;
  embed: {
    dimension: number;
    hash: string;
    template: string;
  };
  memoryVector: VectorSequence[];
}

const fixture = JSON.parse(readFileSync(
  new URL('./fixtures/bfcl-vector-parity.json', import.meta.url),
  'utf8',
)) as VectorFixture;

/** Deterministic dyadic embeddings described by the fixture (`embed` field). */
function dyadicEmbed(text: string): number[] {
  let hash = 0;
  for (const ch of text) {
    hash = ((hash * 31) + (ch.codePointAt(0) ?? 0)) & 0x7fffffff;
  }
  const index = hash % fixture.embed.dimension;
  const vector = new Array<number>(fixture.embed.dimension).fill(0);
  vector[index] = 0.5;
  vector[(index + 1) % 8] = -0.5;
  vector[(index + 2) % 8] = 0.5;
  vector[(index + 5) % 8] = 0.5;
  return vector;
}

const dyadicEmbedBatch = async (texts: readonly string[]): Promise<ReadonlyArray<readonly number[]>> =>
  texts.map((text) => dyadicEmbed(text));

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : 1));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

test('MemoryAPI_vector replays the pinned upstream oracle step for step', async () => {
  let stepsChecked = 0;
  for (const [index, sequence] of fixture.memoryVector.entries()) {
    const spec: Record<string, unknown> = {
      involvedClasses: ['MemoryAPI_vector'],
      services: { embed: dyadicEmbedBatch },
    };
    if (sequence.scenario !== undefined) {
      spec.initialConfig = { MemoryAPI_vector: sequence.scenario };
    }
    const world = createBfclWorld(spec);
    const instance = world.instances.MemoryAPI_vector as unknown as {
      _exportMemoryState(): unknown;
    };
    for (const [step, call] of sequence.calls.entries()) {
      const actual = (await world.executeAsync([call]))[0];
      assert.equal(actual, sequence.results[step],
        `vector sequence ${index} step ${step}: ${call.slice(0, 90)}`);
      const state = instance._exportMemoryState();
      const digest = createHash('sha256').update(canonicalJson(state), 'utf8').digest('hex');
      assert.equal(digest, sequence.stepDigests[step],
        `vector sequence ${index} step ${step} state: ${call.slice(0, 90)}`);
      stepsChecked += 1;
    }
  }
  assert.ok(fixture.memoryVector.length >= 40,
    `expected 40 sequences, got ${fixture.memoryVector.length}`);
  assert.ok(stepsChecked >= 520, `expected 520 replayed steps, got ${stepsChecked}`);
});
