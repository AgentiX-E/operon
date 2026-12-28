import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS } = __skills;
import {
  buildEndpointUrl, deepFreeze, inputError, isObject, mapTemplateParams, normalizeHttpHeaders,
  positiveIntOption,
} from '../dist/support.js';

test('restbench support helpers cover template mapping, URL checks and header normalization', () => {
  assert.equal(isObject({}), true);
  assert.equal(isObject(null), false);
  assert.equal(isObject([]), false);
  assert.equal(inputError('bad').code, API_SKILL_ERRORS.INPUT);
  const frozen = deepFreeze({ nested: { value: 1 } });
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.nested), true);
  assert.equal(positiveIntOption(2, 'n'), 2);
  assert.throws(() => positiveIntOption(0, 'n'), /positive integer/);
  assert.throws(() => positiveIntOption(1.5, 'n'), /positive integer/);

  assert.equal(mapTemplateParams('/a/{id}/{}/b', (name) => name.toUpperCase()), '/a/ID/{}/b');
  assert.equal(mapTemplateParams('/a/{unclosed', () => 'x'), '/a/{unclosed');
  assert.equal(mapTemplateParams('/plain', () => 'x'), '/plain');

  assert.equal(buildEndpointUrl('https://api.example.com///', '/v1'), 'https://api.example.com/v1');
  for (const bad of ['not a url', 'ftp://api.example.com', 'https://user:pw@api.example.com',
    'https://api.example.com?x=1', 'https://api.example.com#frag']) {
    assert.throws(() => buildEndpointUrl(bad, '/v1'), /baseUrl/);
  }

  assert.deepEqual(normalizeHttpHeaders(undefined), {});
  assert.deepEqual(normalizeHttpHeaders({ 'X-API-Key': 'k' }), { 'x-api-key': 'k' });
  for (const bad of [null, [], { '': 'x' }, { a: 1 }, { a: ' ' }, { 'a\n': 'x' }, { a: 'x\ny' }]) {
    assert.throws(() => normalizeHttpHeaders(bad), /headers/);
  }
});
