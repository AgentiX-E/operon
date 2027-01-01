import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS, BFCL_PRECONDITION_MAX_PER_ITEM, BFCL_PRECONDITION_RECOVERY_MODES,
  planBfclPreconditionRepair, runBfclMultiTurnArm,
} from '../dist/index.js';

const isInput = (error: unknown): boolean =>
  (error as { code?: string }).code === API_SKILL_ERRORS.INPUT;

const doc = (name: string, properties: Record<string, unknown> = {}, required: string[] = []) => ({
  name, description: `${name} doc`, parameters: { type: 'dict', properties, required },
});

const vehicleDocs = [
  doc('startEngine', { ignitionMode: { type: 'string' } }, ['ignitionMode']),
  doc('lockDoors', { unlock: { type: 'boolean' }, door: { type: 'list' } }, ['unlock', 'door']),
  doc('pressBrakePedal', { pedalPosition: { type: 'number' } }, ['pedalPosition']),
];

const unlockedVehicle = {
  VehicleControlAPI: {
    fuelLevel: 50,
    doorStatus: { driver: 'unlocked', passenger: 'unlocked', rear_left: 'unlocked', rear_right: 'unlocked' },
  },
};

const goldCalls = [
  "lockDoors(unlock=False,door=['driver', 'passenger', 'rear_left', 'rear_right'])",
  'pressBrakePedal(pedalPosition=1)',
  "startEngine(ignitionMode='START')",
];

function vehicleItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'multi_turn_miss_func_1',
    category: 'multi_turn_miss_func',
    question: [[{ role: 'user', content: 'lock the doors, press the brake and start the engine' }]],
    involvedClasses: ['VehicleControlAPI'],
    initialConfig: unlockedVehicle,
    functions: vehicleDocs,
    groundTruth: [goldCalls],
    ...overrides,
  };
}

test('the precondition planner recognises the refusals it can satisfy and nothing else', () => {
  assert.deepEqual([...BFCL_PRECONDITION_RECOVERY_MODES], ['off', 'enforce']);
  assert.equal(BFCL_PRECONDITION_MAX_PER_ITEM, 4);
  const names = ['startEngine', 'lockDoors', 'pressBrakePedal'];

  const doors = planBfclPreconditionRepair(
    '{"error": "All doors must be locked before starting the engine. Here are the unlocked doors: driver, passenger"}',
    names,
  );
  assert.deepEqual(doors, {
    enabling: { name: 'lockDoors', arguments: { unlock: false, door: ['driver', 'passenger'] } },
    callString: "lockDoors(unlock=False,door=['driver', 'passenger'])",
  });

  for (const message of [
    '{"error": "Brake pedal needs to be pressed when starting the engine."}',
    '{"error": "Must press the brake fully before starting the engine."}',
  ]) {
    assert.deepEqual(planBfclPreconditionRepair(message, names), {
      enabling: { name: 'pressBrakePedal', arguments: { pedalPosition: 1 } },
      callString: 'pressBrakePedal(pedalPosition=1)',
    });
  }

  // A refusal naming an enabling tool the model was not offered is not recovered.
  assert.equal(planBfclPreconditionRepair(
    '{"error": "All doors must be locked before starting the engine. Here are the unlocked doors: driver"}',
    ['startEngine'],
  ), null);
  assert.equal(planBfclPreconditionRepair(
    '{"error": "Brake pedal needs to be pressed when starting the engine."}',
    ['startEngine'],
  ), null);
  // Every other tool result, including ordinary errors, is left alone.
  for (const other of [
    '{"error": "Fuel tank is empty."}',
    'Error during execution: name \'steer\' is not defined',
    '{"engineState": "running"}',
  ]) {
    assert.equal(planBfclPreconditionRepair(other, names), null);
  }
});

test('precondition recovery satisfies the named preconditions, retries once and replays the same state', async () => {
  let step = 0;
  const client = {
    call: async () => {
      step += 1;
      if (step === 1) return { calls: [{ name: 'startEngine', arguments: { ignitionMode: 'START' } }] };
      return { calls: [], content: 'Started.' };
    },
    stats: () => ({ requests: step }),
  };
  const report = await runBfclMultiTurnArm({
    client, items: [vehicleItem()], preconditionRecovery: 'enforce',
  });
  assert.equal(report.status, 'completed');
  assert.equal(report.preconditionRecovery, 'enforce');
  assert.equal(report.preconditionRepairs, 2);
  assert.equal(report.passed, 1, JSON.stringify(report.failures));
  assert.equal(report.accuracy, 1);
  assert.equal(report.client.requests, 2);
});

test('without precondition recovery the same refused call leaves the state mismatched', async () => {
  let step = 0;
  const client = {
    call: async () => {
      step += 1;
      if (step === 1) return { calls: [{ name: 'startEngine', arguments: { ignitionMode: 'START' } }] };
      return { calls: [], content: 'Could not start.' };
    },
    stats: () => ({ requests: step }),
  };
  const report = await runBfclMultiTurnArm({ client, items: [vehicleItem()] });
  assert.equal(report.preconditionRecovery, 'off');
  assert.equal(report.preconditionRepairs, 0);
  assert.equal(report.passed, 0);
  assert.equal(report.failures[0]!.errorType, 'multi_turn:instance_state_mismatch');
});

test('precondition recovery never calls a tool the model was not offered and stops at its budget', async () => {
  let step = 0;
  const client = {
    call: async () => {
      step += 1;
      if (step === 1) return { calls: [{ name: 'startEngine', arguments: { ignitionMode: 'START' } }] };
      return { calls: [], content: 'Could not start.' };
    },
    stats: () => ({ requests: step }),
  };
  // Only the door tool is offered: the door precondition is satisfied, the
  // brake refusal that follows names a tool the model cannot see, so recovery
  // stops there and the run stays failed.
  const partial = await runBfclMultiTurnArm({
    client,
    items: [vehicleItem({ functions: [vehicleDocs[0], vehicleDocs[1]] })],
    preconditionRecovery: 'enforce',
  });
  assert.equal(partial.preconditionRepairs, 1);
  assert.equal(partial.passed, 0);
  assert.equal(partial.failures[0]!.errorType, 'multi_turn:instance_state_mismatch');

  await assert.rejects(
    runBfclMultiTurnArm({ client: { call: async () => ({ calls: [] }), stats: () => ({}) }, items: [vehicleItem()], preconditionRecovery: 'yes' }),
    isInput,
  );
});

test('a refused call that repeats within an episode is recovered again until the budget runs out', async () => {
  let step = 0;
  const client = {
    call: async () => {
      step += 1;
      // Start the engine, release the brake the user never asked to release,
      // and start it again: each start needs one more recovery, so the fourth
      // recovery exhausts the episode budget and the fifth start stays refused.
      if (step === 1) return { calls: [{ name: 'startEngine', arguments: { ignitionMode: 'START' } }] };
      if (step % 2 === 0) return { calls: [{ name: 'pressBrakePedal', arguments: { pedalPosition: 0 } }] };
      return { calls: [{ name: 'startEngine', arguments: { ignitionMode: 'START' } }] };
    },
    stats: () => ({ requests: step }),
  };
  const report = await runBfclMultiTurnArm({
    client, items: [vehicleItem()], preconditionRecovery: 'enforce',
  });
  assert.equal(report.preconditionRepairs, BFCL_PRECONDITION_MAX_PER_ITEM);
  assert.equal(report.passed, 0);
  assert.equal(report.failures[0]!.errorType, 'multi_turn:instance_state_mismatch');
});
