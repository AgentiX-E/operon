import test from 'node:test';
import assert from 'node:assert/strict';
import { createNodeOakKernelPort, NODE_CORTEX_OAK_DEFAULTS, NodeError, NODE_ERRORS } from '../dist/index.js';

const ONTOLOGY = {
  id: 'urn:test:stay',
  classes: [{ id: 'Stay', label: 'Stay' }],
  properties: [
    {
      id: 'id', kind: 'datatype', domain: 'Stay',
      range: 'http://www.w3.org/2001/XMLSchema#string', required: true, primaryKey: true,
    },
    {
      id: 'name', kind: 'datatype', domain: 'Stay',
      range: 'http://www.w3.org/2001/XMLSchema#string',
    },
  ],
};
const RECORDS = [{ __type: 'Stay', id: 's1', name: 'Loft' }];

const isConfig = (caught: unknown): boolean =>
  caught instanceof NodeError && caught.code === NODE_ERRORS.CONFIG;

function cortex(fingerprint: string | null = 'cortex-fp') {
  const seen: unknown[] = [];
  return {
    seen,
    value: {
      compileOntology(document: unknown) {
        seen.push(document);
        return fingerprint === null ? {} : { fingerprint };
      },
    },
  };
}

test('createNodeOakKernelPort compiles the injected cortex ontology into a frozen kernel port', () => {
  assert.equal(NODE_CORTEX_OAK_DEFAULTS.evaluatorId, 'node:cortex-ontology');
  const fake = cortex();
  const port = createNodeOakKernelPort({ cortex: fake.value, ontology: ONTOLOGY, records: RECORDS });
  assert.equal(port.contract, 'operon.oak.port/1');
  assert.deepEqual(port.list(), []);
  assert.equal(fake.seen.length, 1);
  assert.deepEqual(fake.seen[0], ONTOLOGY);
  const unknown = port.execute('missing', null);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'E_OAK_TOOL_UNKNOWN');

  const named = createNodeOakKernelPort({
    cortex: cortex().value, ontology: ONTOLOGY, records: RECORDS, functions: [], evaluatorId: 'custom:ont',
  });
  assert.equal(named.contract, 'operon.oak.port/1');
});

test('createNodeOakKernelPort refuses malformed options with a named config error', () => {
  const okCortex = cortex().value;
  assert.throws(() => createNodeOakKernelPort(null), isConfig);
  assert.throws(() => createNodeOakKernelPort({ cortex: okCortex, ontology: ONTOLOGY, records: RECORDS, extra: 1 }), isConfig);
  assert.throws(() => createNodeOakKernelPort({ cortex: {}, ontology: ONTOLOGY, records: RECORDS }), isConfig);
  assert.throws(() => createNodeOakKernelPort({ cortex: okCortex, ontology: ONTOLOGY, records: 'x' }), isConfig);
  assert.throws(() => createNodeOakKernelPort({ cortex: okCortex, ontology: ONTOLOGY, records: RECORDS, functions: 'x' }), isConfig);
  assert.throws(() => createNodeOakKernelPort({ cortex: okCortex, ontology: ONTOLOGY, records: RECORDS, evaluatorId: ' ' }), isConfig);
});

test('createNodeOakKernelPort refuses a cortex refusal or a missing fingerprint', () => {
  const refusing = { compileOntology() { throw new Error('DL violation'); } };
  assert.throws(() => createNodeOakKernelPort({ cortex: refusing, ontology: ONTOLOGY, records: RECORDS }), isConfig);
  assert.throws(() => createNodeOakKernelPort({ cortex: cortex(null).value, ontology: ONTOLOGY, records: RECORDS }), isConfig);
  const blank = { compileOntology() { return { fingerprint: ' ' }; } };
  assert.throws(() => createNodeOakKernelPort({ cortex: blank, ontology: ONTOLOGY, records: RECORDS }), isConfig);
  const scalar = { compileOntology() { return 'fp'; } };
  assert.throws(() => createNodeOakKernelPort({ cortex: scalar, ontology: ONTOLOGY, records: RECORDS }), isConfig);
});
