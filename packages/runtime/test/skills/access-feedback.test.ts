import test from 'node:test';
import assert from 'node:assert/strict';
import { ACCESS_ERRORS, ACCESS_DENIAL_SCHEMA, buildDenialRecord } from '@agentix-e/operon-specs';
import {
  hashCanonicalJson, denialSpanOf, skillOptSignalFromDenials, skillLensVerdictFromDenials,
} from '../../dist/skills/index.js';

const base: Parameters<typeof buildDenialRecord>[0] = {
  schema: ACCESS_DENIAL_SCHEMA,
  stage: 'pre-workflow',
  code: ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY,
  message: 'insufficient authority for conversation task task-1: not granted tool:pii.export; no workflow was generated',
  subject: { type: 'user', id: 'alice', roles: ['support'], attributes: { tenant: 'acme' }, tenant: 'acme' },
  actor: { kind: 'user', id: 'alice' },
  task: { id: 'task-1', kind: 'conversation', requires: { tools: ['pii.export'] } },
  missing: {
    tools: [{ id: 'pii.export', code: ACCESS_ERRORS.EXPLICITLY_DENIED }],
    skills: [],
    resources: [],
  },
  excluded: [],
  visible: { tools: 1, skills: 0, resources: 0 },
  accessDigest: 'sha256:access',
  mappingsDigest: 'sha256:map',
  trace: { traceId: 't1', spanId: 's1' },
  advisory: true,
  writesToSelectRound: false,
  at: 6,
};

const record = buildDenialRecord(base, hashCanonicalJson);

test('skills access feedback projects verified denials to advisory span and signals', () => {
  const span = denialSpanOf(record);
  assert.equal(span.verb, 'guardrail.check');
  assert.equal(span.status, 'denied');
  assert.equal(span.authoritative, false);
  assert.equal(span.advisory, true);
  assert.equal(span.writesToSelectRound, false);
  assert.equal(span.errorType, ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY);
  assert.deepEqual(span.links, [{ kind: 'tool', id: 'pii.export', code: ACCESS_ERRORS.EXPLICITLY_DENIED }]);
  assert.equal(span.attributes['operon.denial.recordId'], record.recordId);
  assert.equal(span.traceId, 't1');

  const suppressed = skillOptSignalFromDenials({ denials: [record] });
  assert.equal(suppressed.due, false);
  assert.deepEqual(suppressed.suppressed, [{ code: 'INSUFFICIENT_SAMPLES', samples: 1, need: 20 }]);
  assert.deepEqual(suppressed.missingTools, ['pii.export']);
  assert.equal(suppressed.hint, 'grant-change-or-rewrite');
  const due = skillOptSignalFromDenials({ denials: [record], minSamples: 1, skillId: 'order-triage' });
  assert.equal(due.due, true);
  assert.deepEqual(due.reasons, ['FAILURE_RATE', 'TOOL_SURFACE_CHANGED']);

  const veto = skillLensVerdictFromDenials({ denials: [record], skillId: 'order-triage' });
  assert.equal(veto.verdict, 'veto');
  assert.equal(veto.reason, 'AUTHORITY_GAP');
  assert.equal(veto.negativeTransferBlocked, true);
  assert.deepEqual(veto.denialIds, [record.recordId]);
  assert.equal(veto.advisory, true);
  assert.equal(veto.writesToSelectRound, false);
  assert.equal(skillLensVerdictFromDenials({ denials: [] }).verdict, 'admit');
});
