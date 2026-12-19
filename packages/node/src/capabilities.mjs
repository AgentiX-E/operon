// Capability bits, process roles and deployment profiles.
//
// A bit is what a host buys and what the envelope echoes: the closed four from
// @agentix-e/operon-specs. A role is a process; `agent` is one bit that starts
// two roles (agentRuns and agentDispatch), because a worker without a
// dispatcher parks every run at its first outbox entry. A profile is a named,
// monotone set of bits. The invariant the tests check is the partition: every
// process in PROCESS_ROLES belongs to exactly one bit, and the base processes
// (the compiler and the three assembly roots) belong to none.

import { CAPABILITIES } from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from './errors.mjs';

export const CAPABILITY_BITS = Object.freeze([...CAPABILITIES].sort());

export const PROCESS_ROLES = Object.freeze({
  agent: Object.freeze([
    Object.freeze({ role: 'agentRuns', bin: 'bin/agent-worker', processes: 1 }),
    Object.freeze({ role: 'agentDispatch', bin: 'bin/agent-dispatcher', processes: 1 }),
  ]),
  gateway: Object.freeze([Object.freeze({ role: 'gateway', bin: 'bin/operon-gateway', processes: 1 })]),
  sandbox: Object.freeze([Object.freeze({ role: 'sandbox', bin: 'bin/sandbox-gateway', processes: 1 })]),
  skills: Object.freeze([Object.freeze({ role: 'skills', bin: 'bin/skill-worker', processes: 1 })]),
});

export const BASE_BINS = Object.freeze([
  Object.freeze({ role: 'workflow', bin: 'bin/operon-worker', processes: 1 }),
  Object.freeze({ role: 'node', bin: 'bin/operon-node', processes: 1 }),
  Object.freeze({ role: 'cluster', bin: 'bin/operon-cluster', processes: 1 }),
  Object.freeze({ role: 'federation', bin: 'bin/operon-federation', processes: 1 }),
]);

export const PROFILES = Object.freeze({
  core: Object.freeze(['agent', 'sandbox']),
  memory: Object.freeze(['agent', 'sandbox', 'skills']),
  full: Object.freeze(['agent', 'gateway', 'sandbox', 'skills']),
});

const fail = (code, message, details = {}) => new NodeError(code, message, details);

export function isBit(name) {
  return CAPABILITY_BITS.includes(name);
}

export function processesUnder(bits) {
  const rows = [];
  for (const bit of [...bits].sort()) {
    const roles = PROCESS_ROLES[bit];
    if (!roles) {
      throw fail(NODE_ERRORS.CAPABILITY_UNKNOWN, `${JSON.stringify(bit)} is not a capability bit`, { bit, known: CAPABILITY_BITS });
    }
    rows.push(...roles.map((row) => ({ bit, ...row })));
  }
  return rows;
}

export function processCount(bits) {
  return processesUnder(bits).reduce((total, row) => total + row.processes, 0);
}

function finish(bits, extra = {}) {
  const sorted = [...new Set(bits)].sort();
  const processes = Object.freeze(processesUnder(sorted).map((row) => Object.freeze(row)));
  return Object.freeze({
    bits: Object.freeze(sorted),
    processes,
    count: processes.reduce((total, row) => total + row.processes, 0),
    ...extra,
  });
}

export function resolveCapabilities(input, { defaultProfile = 'core' } = {}) {
  if (input === undefined || input === null) {
    const bits = PROFILES[defaultProfile];
    if (!bits) throw fail(NODE_ERRORS.CAPABILITY_PROFILE_UNKNOWN, `${JSON.stringify(defaultProfile)} is not a profile`, { profile: defaultProfile, known: Object.keys(PROFILES) });
    return finish(bits);
  }
  if (typeof input === 'string') {
    const bits = PROFILES[input];
    if (!bits) throw fail(NODE_ERRORS.CAPABILITY_PROFILE_UNKNOWN, `${JSON.stringify(input)} is not a profile`, { profile: input, known: Object.keys(PROFILES) });
    return finish(bits);
  }
  if (typeof input === 'object' && !Array.isArray(input)) {
    const unknown = Object.keys(input).filter((key) => !isBit(key));
    if (unknown.length > 0) throw fail(NODE_ERRORS.CAPABILITY_UNKNOWN, `unknown capability bit ${unknown.join(', ')}`, { unknown, known: CAPABILITY_BITS });
    const on = CAPABILITY_BITS.filter((bit) => input[bit] === true);
    const off = CAPABILITY_BITS.filter((bit) => input[bit] !== true && bit in input);
    return finish(on, { declared: Object.freeze(Object.keys(input).sort()), off: Object.freeze(off) });
  }
  throw fail(NODE_ERRORS.CAPABILITY_UNKNOWN, 'capabilities must be a profile name or an object of bits', { got: typeof input });
}

export function capabilityEcho(bits) {
  const on = new Set(bits);
  const echo = {};
  for (const bit of CAPABILITY_BITS) echo[bit] = on.has(bit);
  return Object.freeze(echo);
}

export function assertEcho(echo) {
  const keys = Object.keys(echo ?? {}).sort();
  const extra = keys.filter((key) => !CAPABILITY_BITS.includes(key));
  const missing = CAPABILITY_BITS.filter((bit) => !keys.includes(bit));
  if (extra.length > 0 || missing.length > 0) {
    throw fail(NODE_ERRORS.CAPABILITY_MISSING, `capability echo is not the closed set (extra: ${extra.join(',') || '-'}; missing: ${missing.join(',') || '-'})`, { extra, missing, expected: CAPABILITY_BITS });
  }
  return echo;
}

export function ambiguousBins(roles = PROCESS_ROLES) {
  const seen = new Map();
  for (const bit of Object.keys(roles)) {
    for (const row of roles[bit]) {
      if (!seen.has(row.bin)) seen.set(row.bin, []);
      seen.get(row.bin).push(bit);
    }
  }
  return [...seen].filter(([, bits]) => bits.length > 1).map(([bin, bits]) => ({ bin, bits }));
}

export function allBins() {
  const bitRows = Object.keys(PROCESS_ROLES).flatMap((bit) => PROCESS_ROLES[bit].map((row) => ({ ...row, bit })));
  const baseRows = BASE_BINS.map((row) => ({ ...row, bit: null }));
  return [...bitRows, ...baseRows].sort((a, b) => a.bin.localeCompare(b.bin));
}
