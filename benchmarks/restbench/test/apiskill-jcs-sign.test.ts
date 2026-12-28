import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, jcsStringify, jcsBytes, signA2AAgentCard, verifyA2AAgentCard, A2A_SIGNATURE_ALGORITHMS, toA2ASkills, ingestApiSkill } = __skills;
import { evaluateSkillTransfer, SKILL_TRANSFER_SCHEMA } from '../dist/index.js';

const isCode = (code: string) => (err: unknown): boolean => (err as { code?: string }).code === code;

test('JCS follows RFC 8785 ordering, string escaping and number serialization', () => {
  assert.equal(jcsStringify(null), 'null');
  assert.equal(jcsStringify(true), 'true');
  assert.equal(jcsStringify(false), 'false');
  assert.equal(jcsStringify(0), '0');
  assert.equal(jcsStringify(-0), '0');
  assert.equal(jcsStringify(1e21), '1e+21');
  assert.equal(jcsStringify(333333333.33333329), '333333333.3333333');
  assert.equal(jcsStringify('é\n"'), '"é\\n\\""');
  assert.equal(jcsStringify([3, 'a', null]), '[3,"a",null]');
  assert.equal(jcsStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
  // UTF-16 code-unit ordering: \r (0x0D) < "1" (0x31) < \u0080 < \u20ac < \ufb33
  assert.equal(jcsStringify({ '\u20ac': 1, '\r': 2, '1': 3, '\u0080': 4, '\ufb33': 5 }),
    '{"\\r":2,"1":3,"\u0080":4,"\u20ac":1,"\ufb33":5}');
  assert.deepEqual(jcsBytes({ a: 1 }), Buffer.from('{"a":1}', 'utf8'));

  assert.throws(() => jcsStringify(Number.NaN), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => jcsStringify(Number.POSITIVE_INFINITY), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => jcsStringify(undefined), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => jcsStringify(() => 1), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => jcsStringify(BigInt(1)), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => jcsStringify([1, undefined]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => jcsStringify({ a: undefined }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => jcsStringify({ nested: { bad: Number.NaN } }), isCode(API_SKILL_ERRORS.INPUT));
});

test('A2A_JWS signs and verifies agent cards with HS256 and RS256', () => {
  assert.deepEqual([...A2A_SIGNATURE_ALGORITHMS], ['HS256', 'RS256']);
  const card = { name: 'orders', version: '1.0.0', skills: [{ id: 'create-order' }] };
  assert.throws(() => signA2AAgentCard(null as unknown as Parameters<typeof signA2AAgentCard>[0], { key: 'k' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => signA2AAgentCard(card, null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => signA2AAgentCard(card, { alg: 'none', key: 'k' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => signA2AAgentCard(card, { key: 'k', kid: ' ' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => signA2AAgentCard(card, { alg: 'HS256', key: '' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => signA2AAgentCard(card, { alg: 'HS256', key: 42 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => signA2AAgentCard(card, { alg: 'RS256', key: null }), isCode(API_SKILL_ERRORS.INPUT));

  const signed = signA2AAgentCard(card, { alg: 'HS256', key: 'shared-secret', kid: 'k1' });
  const signedWithBuffer = signA2AAgentCard(card, { alg: 'HS256', key: Buffer.from('shared-secret') });
  assert.equal(verifyA2AAgentCard(signedWithBuffer, { key: 'shared-secret' }), true);
  assert.equal(Object.isFrozen(signed), true);
  assert.equal(signed.signatures.length, 1);
  assert.match(signed.signatures[0]!.jws, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(verifyA2AAgentCard(signed, { key: 'shared-secret' }), true);
  assert.equal(verifyA2AAgentCard(signed, { key: Buffer.from('shared-secret') }), true);
  assert.equal(verifyA2AAgentCard(signed, { key: 'other-secret' }), false);
  assert.equal(verifyA2AAgentCard(signed, { key: '' }), false);
  assert.equal(verifyA2AAgentCard(signed, { key: 42 }), false);
  // Any change to the card body invalidates the signature.
  assert.equal(verifyA2AAgentCard({ ...signed, name: 'tampered' }, { key: 'shared-secret' }), false);
  // A second signer appends to signatures without disturbing the first.
  const twice = signA2AAgentCard(signed, { alg: 'HS256', key: 'second-secret' });
  assert.equal(twice.signatures.length, 2);
  assert.equal(verifyA2AAgentCard(twice, { key: 'shared-secret' }), true);
  assert.equal(verifyA2AAgentCard(twice, { key: 'second-secret' }), true);

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaSigned = signA2AAgentCard(card, { alg: 'RS256', key: privateKey });
  assert.equal(verifyA2AAgentCard(rsaSigned, { key: publicKey }), true);
  assert.equal(verifyA2AAgentCard(rsaSigned, { key: publicKey.export({ type: 'pkcs1', format: 'pem' }) }), true);
  assert.equal(verifyA2AAgentCard(rsaSigned, { key: 'wrong-key' }), false);
  assert.equal(verifyA2AAgentCard(rsaSigned, { key: null }), false);
});

test('A2A_JWS verification refuses malformed signatures and bad options', () => {
  assert.throws(() => verifyA2AAgentCard({}, null), isCode(API_SKILL_ERRORS.INPUT));
  assert.equal(verifyA2AAgentCard(null, { key: 'k' }), false);
  assert.equal(verifyA2AAgentCard({}, { key: 'k' }), false);
  assert.equal(verifyA2AAgentCard({ signatures: [] }, { key: 'k' }), false);
  assert.equal(verifyA2AAgentCard({ signatures: [null], name: 'x' }, { key: 'k' }), false);
  assert.equal(verifyA2AAgentCard({ signatures: [{ jws: 5 }], name: 'x' }, { key: 'k' }), false);
  assert.equal(verifyA2AAgentCard({ signatures: [{ jws: 'a.b' }], name: 'x' }, { key: 'k' }), false);
  assert.equal(verifyA2AAgentCard({ signatures: [{ jws: '..' }], name: 'x' }, { key: 'k' }), false);
  assert.equal(verifyA2AAgentCard({ signatures: [{ jws: '!!!.e30.' }], name: 'x' }, { key: 'k' }), false);
  const header = Buffer.from(JSON.stringify({ alg: 'HS999' })).toString('base64url');
  const payload = Buffer.from(jcsStringify({ name: 'x' })).toString('base64url');
  const sig = Buffer.from('sig').toString('base64url');
  assert.equal(verifyA2AAgentCard({ name: 'x', signatures: [{ jws: `${header}.${payload}.${sig}` }] }, { key: 'k' }), false);
  const badPayloadHeader = Buffer.from(JSON.stringify([1, 2])).toString('base64url');
  assert.equal(verifyA2AAgentCard({
    name: 'x', signatures: [{ jws: `${badPayloadHeader}.${payload}.${sig}` }],
  }, { key: 'k' }), false);
  const hsHeader = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
  const wrongPayload = Buffer.from(jcsStringify({ name: 'y' })).toString('base64url');
  assert.equal(verifyA2AAgentCard({
    name: 'x', signatures: [{ jws: `${hsHeader}.${wrongPayload}.${sig}` }],
  }, { key: 'k' }), false);
  assert.equal(verifyA2AAgentCard({
    name: 'x', signatures: [{ jws: `${hsHeader}.${payload}.` }],
  }, { key: 'k' }), false);
  // RS256 verification with an unusable key returns false instead of throwing.
  const rsHeader = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  assert.equal(verifyA2AAgentCard({
    name: 'x', signatures: [{ jws: `${rsHeader}.${payload}.${sig}` }],
  }, { key: 'not-a-key' }), false);
});

test('A2A_export_can_sign_the_emitted_agent_card', () => {
  const catalog = ingestApiSkill({
    openapi: [{
      openapi: '3.0.3',
      info: { title: 'catalog' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/orders': { post: { operationId: 'createOrder', summary: 'Create an order', responses: { 201: { description: 'ok' } } } },
      },
    }],
  });
  assert.throws(() => toA2ASkills(catalog, { signer: 'nope' }), isCode(API_SKILL_ERRORS.INPUT));
  const plain = toA2ASkills(catalog, { name: 'orders' });
  assert.equal('signatures' in plain.agentCard, false);
  const signed = toA2ASkills(catalog, { name: 'orders', signer: { alg: 'HS256', key: 'k' } });
  assert.equal(signed.agentCard.signatures!.length, 1);
  assert.equal(verifyA2AAgentCard(signed.agentCard, { key: 'k' }), true);
  assert.equal(plain.agentCard.skills.length, signed.agentCard.skills.length);
});

test('TRANSFER paired evaluation separates positive and negative transfer', () => {
  const result = evaluateSkillTransfer({
    tasks: [
      { id: 't1', withSkill: true, withoutSkill: false },
      { id: 2, withSkill: true, withoutSkill: true },
      { id: 't3', withSkill: false, withoutSkill: true },
      { id: 't4', withSkill: false, withoutSkill: false },
    ],
  });
  assert.equal(result.schema, SKILL_TRANSFER_SCHEMA);
  assert.equal(result.total, 4);
  assert.equal(result.withSkillPass, 2);
  assert.equal(result.withoutSkillPass, 2);
  assert.equal(result.improved, 1);
  assert.equal(result.regressed, 1);
  assert.equal(result.unchangedPass, 1);
  assert.equal(result.unchangedFail, 1);
  assert.equal(result.negativeTransferCount, 1);
  assert.equal(result.negativeTransferRate, 0.25);
  assert.equal(result.positiveTransferRate, 0.25);
  assert.equal(result.delta, 0);
  assert.deepEqual(result.tasks.map((t) => t.outcome),
    ['improved', 'unchanged-pass', 'regressed', 'unchanged-fail']);
  assert.equal(result.tasks[0]!.delta, 1);
  assert.equal(result.tasks[2]!.delta, -1);
  assert.equal(Object.isFrozen(result), true);

  for (const value of [null, [], {}]) {
    assert.throws(() => evaluateSkillTransfer(value), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => evaluateSkillTransfer({ tasks: [] }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateSkillTransfer({ tasks: [null] }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateSkillTransfer({ tasks: [{}] }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateSkillTransfer({ tasks: [{ id: '', withSkill: true, withoutSkill: false }] }),
    isCode(API_SKILL_ERRORS.INPUT));
  const pair = { id: 'dup', withSkill: true, withoutSkill: false };
  assert.throws(() => evaluateSkillTransfer({ tasks: [pair, pair] }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateSkillTransfer({ tasks: [{ id: 'x', withSkill: 1, withoutSkill: false }] }),
    isCode(API_SKILL_ERRORS.INPUT));
});
