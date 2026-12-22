// Entry 3: ingest resources into the skill wiki.
//
// The four extractors run on the server; the client shows their progress, the
// four quality gates of every produced item with the named code of the first
// failing gate, and the sandbox record that the executability gate produced.
// Nothing here extracts, gates or ranks — it validates what the server said
// and refuses a gate report whose code does not match its gate.

import { SKILL_ERRORS, SKILL_GATE_ORDER } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from '../errors.js';
import { isPlainObject } from '../guards.js';
import { digest } from '../hash.js';
import type { ExtractorState, ImportEntry, ImportItem, ImportState, Transport } from '../types.js';
import { firstResult, optionalString, requireArray, requireInteger, requireString } from './shared.js';

export const INGEST_KINDS = Object.freeze(['doc', 'video', 'code', 'ops'] as const);
export const EXTRACTOR_STATUSES = Object.freeze(['pending', 'running', 'done', 'failed'] as const);
export const GATE_REFUSALS: Readonly<Record<string, string>> = Object.freeze({
  safety: SKILL_ERRORS.E_SKILL_UNSAFE,
  executability: SKILL_ERRORS.E_SKILL_UNEXECUTABLE,
  completeness: SKILL_ERRORS.E_SKILL_INCOMPLETE,
  lift: SKILL_ERRORS.E_SKILL_NO_LIFT,
});

/** What the ingest surface shows about the known limits of the method. */
export const IMPORT_BENEFIT_BOUNDARY: Readonly<Record<string, unknown>> = Object.freeze({
  plateauEntries: 200,
  withVideo: 68.9,
  withoutVideo: 59.4,
  withoutVideoDropPoints: 9.5,
  domains: Object.freeze({ UE5: 38.2, Excel: 17.8, Web: 13.7, Reaper: 4.1 }),
});

const SANDBOX_TIER = /^S[0-4]$/;

type ExtractorStatus = (typeof EXTRACTOR_STATUSES)[number];

function validateExtractors(raw: unknown): Readonly<Record<string, ExtractorState>> {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'ingest returns four extractors');
  const keys = Object.keys(raw).sort();
  const expectedKeys = [...INGEST_KINDS].sort();
  if (keys.length !== INGEST_KINDS.length || keys.some((key, index) => key !== expectedKeys[index])) {
    fail(PLAYGROUND_ERRORS.ENTRY, 'extractors are exactly doc, video, code and ops', { keys });
  }
  const out: Record<string, ExtractorState> = {};
  for (const kind of INGEST_KINDS) {
    const entry = raw[kind];
    if (!isPlainObject(entry) || typeof entry.status !== 'string'
      || !(EXTRACTOR_STATUSES as readonly string[]).includes(entry.status)) {
      fail(PLAYGROUND_ERRORS.ENTRY, `extractor ${kind} carries a closed status`, { kind });
    }
    out[kind] = Object.freeze({
      status: entry.status as ExtractorStatus,
      produced: requireInteger(entry.produced, `extractors.${kind}.produced`),
    });
  }
  return Object.freeze(out);
}

/** Progress per extractor plus the totals the progress area prints. */
export function summarizeExtractors(extractors: unknown): Readonly<Record<string, number>> {
  const checked = validateExtractors(extractors);
  const totals: Record<string, number> = { pending: 0, running: 0, done: 0, failed: 0, produced: 0 };
  for (const kind of INGEST_KINDS) {
    const entry = checked[kind]!;
    totals[entry.status] = totals[entry.status]! + 1;
    totals.produced = totals.produced! + entry.produced;
  }
  return Object.freeze({ ...totals });
}

function validateItem(item: unknown): ImportItem {
  if (!isPlainObject(item)) fail(PLAYGROUND_ERRORS.ENTRY, 'an ingested item is an object');
  const path = requireString(item.path, 'item.path');
  const gates = requireArray(item.gates, 'item.gates');
  if (gates.length > SKILL_GATE_ORDER.length) fail(PLAYGROUND_ERRORS.ENTRY, 'an item passes gates in order, once each');
  const normalisedGates = gates.map((gate, index) => {
    const expected = SKILL_GATE_ORDER[index]!;
    if (!isPlainObject(gate) || typeof gate.passed !== 'boolean') {
      fail(PLAYGROUND_ERRORS.ENTRY, 'a gate result carries {gate, passed}');
    }
    const passed = gate.passed;
    if (gate.gate !== expected) {
      fail(PLAYGROUND_ERRORS.ENTRY, `gate ${index} is ${expected}`, { got: gate.gate, expected });
    }
    const code = optionalString(gate.code, 'gate.code');
    if (passed ? code !== null : code !== GATE_REFUSALS[expected]!) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'a failed gate names its own refusal and a passed gate names none', {
        gate: expected,
        passed,
        code,
      });
    }
    return Object.freeze({ gate: expected, passed, code });
  });
  let sandbox: ImportItem['sandbox'] = null;
  if (item.sandbox !== undefined) {
    if (!isPlainObject(item.sandbox) || typeof item.sandbox.tier !== 'string'
      || !SANDBOX_TIER.test(item.sandbox.tier)) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'a sandbox record carries a tier S0..S4');
    }
    const tier = item.sandbox.tier;
    sandbox = Object.freeze({
      tier,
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

export function createImportEntry(input: { transport: Transport }): ImportEntry {
  const raw: unknown = input;
  const options: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  const transport = options.transport as Partial<Transport> | undefined;
  if (!transport || typeof transport.requestEnvelope !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the import entry needs a transport');
  }
  const client = transport as Transport;

  let state: ImportState = Object.freeze({
    phase: 'idle',
    uri: null,
    kind: null,
    extractors: null,
    progress: null,
    items: Object.freeze([]),
  });

  async function ingest(inputValue: { uri: string; kind: string }): Promise<ImportState> {
    const { uri, kind } = inputValue;
    requireString(uri, 'uri');
    if (typeof kind !== 'string' || !(INGEST_KINDS as readonly string[]).includes(kind)) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'ingest kind is doc, video, code or ops', { kind });
    }
    const envelope = await client.requestEnvelope({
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

  async function viewWiki(inputValue: { path: string }): Promise<readonly {
    path: string;
    digest: string;
    sources: readonly unknown[];
    aliases: readonly unknown[];
  }[]> {
    const { path } = inputValue;
    requireString(path, 'wiki path');
    const envelope = await client.requestEnvelope({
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
