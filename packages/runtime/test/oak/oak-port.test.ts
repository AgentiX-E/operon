import test from 'node:test';
import assert from 'node:assert/strict';
import { OAK_ERRORS, OakError, composeFunction, createOakPort } from '../../dist/oak/index.js';
import { stayKernel } from './fixtures.ts';

const CHEAP = composeFunction({
  name: 'cheap_stays',
  accepts: 'Any',
  returns: 'RowSet',
  steps: [
    { op: 'lookup_entities', args: { type: 'Stay' } },
    { op: 'filter_numeric', args: { from: { ref: 'prev' }, property: 'nightlyRate', op: 'lte', value: 150 } },
    { op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name', 'nightlyRate'] } },
  ],
});

test('createOakPort projects frozen kernel functions as typed tool descriptors', () => {
  const kernel = stayKernel({ functions: [CHEAP] });
  const port = createOakPort(kernel);
  assert.equal(port.contract, 'operon.oak.port/1');
  const tools = port.list();
  assert.equal(tools.length, 1);
  assert.deepEqual(tools[0], {
    name: 'cheap_stays',
    accepts: 'Any',
    returns: 'RowSet',
    params: CHEAP.params,
    kernelId: kernel.id,
    generation: kernel.generation,
  });
  assert.equal(Object.isFrozen(port), true);
  assert.equal(Object.isFrozen(tools[0]), true);
  assert.equal(Object.isFrozen(tools[0]!.params), true);
  assert.equal(Object.isFrozen(port.list()), true);
});

test('createOakPort executes a kernel function and returns its value and trace', () => {
  const kernel = stayKernel({ functions: [CHEAP] });
  const port = createOakPort(kernel);
  const result = port.execute('cheap_stays', null, { slots: { k: 1 } });
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'rows');
  assert.ok(Array.isArray(result.value));
  const rows = result.value as Array<Record<string, unknown>>;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.name).sort(), ['Flat', 'Loft']);
  assert.ok(Array.isArray(result.trace));
  assert.equal((result.trace as unknown[]).length, 3);
  assert.equal(Object.isFrozen(result), true);
  // options are optional: execution still succeeds with default slots
  const noSlots = port.execute('cheap_stays', null);
  assert.equal(noSlots.ok, true);
  assert.equal(Object.isFrozen(noSlots), true);
});

test('createOakPort refuses unknown tools, unfrozen kernels and interpreter failures', () => {
  const kernel = stayKernel({ functions: [CHEAP] });
  const port = createOakPort(kernel);
  const unknown = port.execute('no_such_function', null);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'E_OAK_TOOL_UNKNOWN');
  assert.match(unknown.message ?? '', /no_such_function/);
  assert.equal(Object.isFrozen(unknown), true);

  assert.throws(
    () => createOakPort(null as unknown as Parameters<typeof createOakPort>[0]),
    (caught: unknown) => caught instanceof OakError && caught.code === OAK_ERRORS.KERNEL_FROZEN,
  );
  const mutable = { ...kernel, frozen: false };
  assert.throws(
    () => createOakPort(mutable as unknown as Parameters<typeof createOakPort>[0]),
    (caught: unknown) => caught instanceof OakError && caught.code === OAK_ERRORS.KERNEL_FROZEN,
  );
  const tampered = { ...kernel, id: 'tampered' };
  assert.throws(
    () => createOakPort(tampered as unknown as Parameters<typeof createOakPort>[0]),
    (caught: unknown) => caught instanceof OakError && caught.code === OAK_ERRORS.KERNEL_DIGEST_MISMATCH,
  );

  // A function whose declared input cannot be resolved throws an OakError with
  // a code; the port reports the code and message without throwing.
  const broken = composeFunction({
    name: 'bad_property',
    accepts: 'EntitySet',
    returns: 'EntitySet',
    steps: [
      { op: 'lookup_entities', args: { type: 'Stay' } },
      { op: 'filter_property_categorical', args: { from: { ref: 'prev' }, property: 'no_such_property', equals: 1 } },
    ],
  });
  const brokenPort = createOakPort(stayKernel({ functions: [broken] }));
  const failed = brokenPort.execute('bad_property', undefined);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, OAK_ERRORS.UNKNOWN_PROPERTY);
  assert.equal(typeof failed.message, 'string');

  // A thrown value without code or message falls back to the generic refusal.
  const slotReader = composeFunction({
    name: 'by_name',
    accepts: 'Any',
    returns: 'EntitySet',
    params: ['wanted'],
    steps: [
      { op: 'lookup_entities', args: { type: 'Stay' } },
      {
        op: 'filter_property_categorical',
        args: { from: { ref: 'prev' }, property: 'name', equals: { ref: 'slot', name: 'wanted' } },
      },
    ],
  });
  const slotPort = createOakPort(stayKernel({ functions: [slotReader] }));
  const found = slotPort.execute('by_name', null, { slots: { wanted: 'Loft' } });
  assert.equal(found.ok, true);
  const hostileSlots = new Proxy({}, {
    getOwnPropertyDescriptor() { throw 'boom'; },
  }) as Record<string, unknown>;
  const generic = slotPort.execute('by_name', null, { slots: hostileSlots });
  assert.equal(generic.ok, false);
  assert.equal(generic.code, 'E_OAK_TOOL_FAILED');
  assert.equal(generic.message, 'kernel function failed');
  assert.equal(Object.isFrozen(generic), true);
});
