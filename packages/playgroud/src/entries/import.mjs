// Entry 3: ingest resources into the skill wiki.
//
// The four extractors run on the server; the client shows their progress, the
// four quality gates of every produced item with the named code of the first
// failing gate, and the sandbox record that the executability gate produced.
// Nothing here extracts, gates or ranks — it validates what the server said
// and refuses a gate report whose code does not match its gate.

import { SKILL_ERRORS, SKILL_GATE_ORDER } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from '../errors.mjs';
import { digest } from '../hash.mjs';
import { firstResult, isPlainObject, optionalString, requireArray, requireInteger, requireString } from './shared.mjs';

export const INGEST_KINDS = Object.freeze(['doc', 'video', 'code', 'ops']);
export const EXTRACTOR_STATUSES = Object.freeze(['pending', 'running', 'done', 'failed']);
export const GATE_REFUSALS = Object.freeze({
  safety: SKILL_ERRORS.E_SKILL_UNSAFE,
  executability: SKILL_ERRORS.E_SKILL_UNEXECUTABLE,
  completeness: SKILL_ERRORS.E_SKILL_INCOMPLETE,
  lift: SKILL_ERRORS.E_SKILL_NO_LIFT,
});

/** What the ingest surface shows about the known limits of the method. */
export const IMPORT_BENEFIT_BOUNDARY = Object.freeze({
  plateauEntries: 200,
  withVideo: 68.9,
  withoutVideo: 59.4,
  withoutVideoDropPoints: 9.5,
  domains: Object.freeze({ UE5: 38.2, Excel: 17.8, Web: 13.7, Reaper: 4.1 }),
});

const SANDBOX_TIER = /^S[0-4]$/;

function validateExtractors(raw) {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'ingest returns four extractors');
  const keys = Object.keys(raw).sort();
  if (keys.length !== INGEST_KINDS.length || keys.some((k, i) => k !== [...INGEST_KINDS].sort()[i])) {
    fail(PLAYGROUND_ERRORS.ENTRY, 'extractors are exactly doc, video, code and ops', { keys });
  }
  const out = {};
  for (const kind of INGEST_KINDS) {
    const entry = raw[kind];
    if (!isPlainObject(entry) || !EXTRACTOR_STATUSES.includes(entry.status)) {
      fail(PLAYGROUND_ERRORS.ENTRY, `extractor ${kind} carries a closed status`, { kind });
    }
    out[kind] = Object.freeze({
      status: entry.status,
      produced: requireInteger(entry.produced, `extractors.${kind}.produced`),
    });
  }
  return Object.freeze(out);
}

/** Progress per extractor plus the totals the progress area prints. */
export function summarizeExtractors(extractors) {
  const checked = validateExtractors(extractors);
  const totals = { pending: 0, running: 0, done: 0, failed: 0, produced: 0 };
  for (const kind of INGEST_KINDS) {
    totals[checked[kind].status] += 1;
    totals.produced += checked[kind].produced;
  }
  return Object.freeze({ ...totals });
}

function validateItem(item) {
  if (!isPlainObject(item)) fail(PLAYGROUND_ERRORS.ENTRY, 'an ingested item is an object');
  const path = requireString(item.path, 'item.path');
  const gates = requireArray(item.gates, 'item.gates');
  if (gates.length > SKILL_GATE_ORDER.length) fail(PLAYGROUND_ERRORS.ENTRY, 'an item passes gates in order, once each');
  const normalisedGates = gates.map((gate, index) => {
    if (!isPlainObject(gate) || typeof gate.passed !== 'boolean') {
      fail(PLAYGROUND_ERRORS.ENTRY, 'a gate result carries {gate, passed}');
    }
    const expected = SKILL_GATE_ORDER[index];
    if (gate.gate !== expected) {
      fail(PLAYGROUND_ERRORS.ENTRY, `gate ${index} is ${expected}`, { got: gate.gate, expected });
    }
    const code = optionalString(gate.code, 'gate.code');
    if (gate.passed ? code !== null : code !== GATE_REFUSALS[expected]) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'a failed gate names its own refusal and a passed gate names none', {
        gate: expected,
        passed: gate.passed,
        code,
      });
    }
    return Object.freeze({ gate: expected, passed: gate.passed, code });
  });
  let sandbox = null;
  if (item.sandbox !== undefined) {
    if (!isPlainObject(item.sandbox) || !SANDBOX_TIER.test(item.sandbox.tier)) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'a sandbox record carries a tier S0..S4');
    }
    sandbox = Object.freeze({
      tier: item.sandbox.tier,
      exitCode: requireInteger(item.sandbox.exitCode, 'sandbox.exitCode', { min: -1 }),
      stdoutDigest: requireString(item.sandbox.stdoutDigest, 'sandbox.stdoutDigest'),
    });
  }
  const failed = normalisedGates.find((gate) => !gate.passed);
  return Object.freeze({
    path,
    gates: Object.freeze(normalisedGates),
    sandbox,
    accepted: normalisedGates.length === SKILL_GATE_ORDER.length && failed === undefined,
    refusal: failed?.code ?? null,
  });
}

export function createImportEntry({ transport } = {}) {
  if (!transport || typeof transport.requestEnvelope !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the import entry needs a transport');
  }

  let state = Object.freeze({
    phase: 'idle',
    uri: null,
    kind: null,
    extractors: null,
    progress: null,
    items: Object.freeze([]),
  });

  async function ingest({ uri, kind } = {}) {
    requireString(uri, 'uri');
    if (!INGEST_KINDS.includes(kind)) fail(PLAYGROUND_ERRORS.ENTRY, 'ingest kind is doc, video, code or ops', { kind });
    const envelope = await transport.requestEnvelope({
      method: 'POST',
      path: '/skills/resources:ingest',
      body: { uri, kind },
      idempotencyKey: `ingest:${digest({ uri, kind })}`,
    });
    const result = firstResult(envelope, 'ingest');
    const extractors = validateExtractors(result.extractors);
    const items = Object.freeze(requireArray(result.items, 'ingest items').map(validateItem));
    state = Object.freeze({
      phase: 'ingested',
      uri,
      kind,
      extractors,
      progress: summarizeExtractors(extractors),
      items,
    });
    return state;
  }

  async function viewWiki({ path } = {}) {
    requireString(path, 'wiki path');
    const envelope = await transport.requestEnvelope({
      method: 'GET',
      path: `/skills/wiki?path=${encodeURIComponent(path)}`,
    });
    const result = firstResult(envelope, 'wiki');
    return Object.freeze(requireArray(result.nodes, 'wiki nodes').map((node) => {
      if (!isPlainObject(node)) fail(PLAYGROUND_ERRORS.ENTRY, 'a wiki node is an object');
      return Object.freeze({
        path: requireString(node.path, 'node.path'),
        digest: requireString(node.digest, 'node.digest'),
        sources: Object.freeze([...requireArray(node.sources, 'node.sources')]),
        aliases: Object.freeze([...requireArray(node.aliases, 'node.aliases')]),
      });
    }));
  }

  return { getState: () => state, ingest, viewWiki };
}
