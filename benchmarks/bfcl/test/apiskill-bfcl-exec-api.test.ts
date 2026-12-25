import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePyJson, createBfclWorld } from '../dist/index.js';

interface ExecCase {
  scenario?: Record<string, unknown>;
  longContext?: boolean;
  calls: string[];
  results: string[];
  name: string;
}

const fixture = parsePyJson(readFileSync(
  new URL('./fixtures/bfcl-exec-cases.json', import.meta.url),
  'utf8',
)) as Record<string, ExecCase[]>;

test('BFCL multi-turn reference executors match the pinned upstream oracle', () => {
  let casesChecked = 0;
  let callsChecked = 0;
  for (const [className, cases] of Object.entries(fixture)) {
    for (const item of cases) {
      const world = createBfclWorld({
        involvedClasses: [className],
        initialConfig: { [className]: item.scenario ?? {} },
        longContext: item.longContext === true,
      });
      const got = world.execute(item.calls);
      assert.deepEqual(got, item.results, `${className}/${item.name}`);
      assert.equal(world.state()[className]!.constructor, Object);
      casesChecked += 1;
      callsChecked += item.calls.length;
    }
  }
  assert.ok(casesChecked >= 100, `expected at least 100 executor cases, got ${casesChecked}`);
  assert.ok(callsChecked >= 600, `expected at least 600 executor calls, got ${callsChecked}`);
});
