// C2SP transparency-log policies and verifier keys.
//
// A transparency log only becomes verifiable by third parties once they can
// state which logs and witnesses they trust and how many cosignatures they
// require. c2sp.org/tlog-policy specifies that trust statement as a small
// line-based file: log and witness vkeys, named witness groups with `all`,
// `any` or numeric thresholds, and exactly one quorum line. c2sp.org/signed-note
// specifies the vkey encoding (`name+keyid+base64(type || publicKey)`).
//
// This module parses and formats policy files strictly, validates every vkey
// against its Ed25519 or ML-DSA-44 key material and derived key id, and
// verifies a signed checkpoint against the policy: one listed log signature
// must verify, every trusted witness signature that is present must verify,
// and the configured quorum of witnesses must have cosigned. ML-DSA-44
// (signature type 0x06) keys are verified by the post-quantum module, both as
// witnesses and as self-authenticating logs; Ed25519 log signatures and
// witnesses use the unchanged Ed25519 path. It
// keeps the wire-level strictness of the rest of the transparency stack:
// LF-only lines, opaque non-ASCII octets, canonical base64, and fail-closed
// errors for anything malformed.

import { createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import {
  parseTransparencySignedNote, transparencyNoteKeyId,
  verifyTransparencyLogSignatures, verifyTransparencyNoteCosignatures,
} from './transparency-witness.js';
import {
  parseTransparencyMldsaVKey, verifyTransparencyMldsaCosignatures,
} from './transparency-mldsa.js';
import type {
  TransparencyCosignature, TransparencyNoteCheckpoint,
} from './transparency-witness.js';

export const TRANSPARENCY_POLICY_SCHEMA_VERSION = 1;
export const TRANSPARENCY_POLICY_LIMITS = Object.freeze({
  maxLogs: 128,
  maxWitnesses: 128,
  maxGroups: 128,
  maxGroupMembers: 128,
  maxLineBytes: 8_192,
  maxBytes: 1_048_576,
});
export const TRANSPARENCY_POLICY_ERRORS = Object.freeze({
  MALFORMED: SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
  FORGED: SANDBOX_ERRORS.APPROVAL_FORGED,
  UNKNOWN_LOG: 'E_TRANSPARENCY_UNKNOWN_LOG',
  QUORUM: 'E_TRANSPARENCY_POLICY_QUORUM',
});

const MAX_FUTURE_SKEW_SECONDS = 86_400;
const NAME_FORBIDDEN = /[\p{C}\p{Z}+]/u;
const KEY_ID = /^[0-9a-f]{8}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const THRESHOLD = /^[1-9][0-9]*$/;
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/;
const RESERVED_NONE = 'none';

export type TransparencyVKeyRole = 'log' | 'witness';

export interface TransparencyVKey {
  readonly keyType: 'ed25519' | 'ml-dsa-44';
  readonly role: TransparencyVKeyRole;
  readonly name: string;
  readonly keyId: string;
  readonly publicKey: string;
  readonly rawPublicKey: string;
  readonly text: string;
}

export interface TransparencyVKeyOptions {
  readonly role: TransparencyVKeyRole;
  readonly name: string;
  readonly publicKey: string;
}

export interface TransparencyPolicyLog {
  readonly key: TransparencyVKey;
  readonly url: string | null;
}

export interface TransparencyPolicyWitness {
  readonly name: string;
  readonly key: TransparencyVKey;
  readonly url: string | null;
}

export type TransparencyPolicyGroupMode = 'all' | 'any' | 'threshold';

export interface TransparencyPolicyGroup {
  readonly name: string;
  readonly mode: TransparencyPolicyGroupMode;
  readonly threshold: number;
  readonly members: readonly string[];
}

export interface TransparencyPolicy {
  readonly schemaVersion: typeof TRANSPARENCY_POLICY_SCHEMA_VERSION;
  readonly logs: readonly TransparencyPolicyLog[];
  readonly witnesses: readonly TransparencyPolicyWitness[];
  readonly groups: readonly TransparencyPolicyGroup[];
  readonly quorum: string;
}

export interface TransparencyPolicyOptions {
  readonly now?: () => number;
  readonly maxFutureSkewSeconds?: number;
}

export interface TransparencyPolicyCosigner {
  readonly name: string;
  readonly keyName: string;
  readonly keyId: string;
  readonly timestamp: number;
}

export interface TransparencyPolicyCheckpoint {
  readonly checkpoint: TransparencyNoteCheckpoint;
  readonly logOrigin: string;
  readonly logSignerKeyIds: readonly string[];
  readonly cosigners: readonly TransparencyPolicyCosigner[];
  readonly quorum: string;
}

interface ParsedPolicy {
  readonly logs: TransparencyPolicyLog[];
  readonly witnesses: TransparencyPolicyWitness[];
  readonly groups: TransparencyPolicyGroup[];
  readonly names: Set<string>;
  readonly logKeys: Set<string>;
  readonly witnessKeys: Set<string>;
  readonly groupByName: Map<string, TransparencyPolicyGroup>;
  readonly witnessByName: Map<string, TransparencyPolicyWitness>;
  quorum: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_POLICY_ERRORS.MALFORMED, message);

const unknownLog = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_POLICY_ERRORS.UNKNOWN_LOG, message);

const quorumShortfall = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_POLICY_ERRORS.QUORUM, message);

function closedRecord(
  value: unknown, required: readonly string[], optional: readonly string[], label: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw bad(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw bad(`${label} does not accept ${key}`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw bad(`${label} needs ${key}`);
  }
  return value;
}

function nameOf(value: unknown, label: string): string {
  if (typeof value !== 'string') throw bad(`${label} must be a string`);
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes === 0 || bytes > 255) {
    throw bad(`${label} must be 1..255 UTF-8 bytes`);
  }
  if (NAME_FORBIDDEN.test(value)) {
    throw bad(`${label} must not contain spaces, control characters, or "+"`);
  }
  return value;
}

function policyNameOf(value: string, label: string): string {
  if (value === RESERVED_NONE) throw bad(`${label} must not use the reserved name "none"`);
  return value;
}

function safeIntegerOf(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || !Number.isSafeInteger(value) || value < min || value > max) {
    throw bad(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function clockOf(value: unknown, label: string): () => number {
  if (typeof value !== 'function') throw bad(`${label} must be a function`);
  return value as () => number;
}

function isWellFormedText(value: string): boolean {
  return (value as unknown as { isWellFormed(): boolean }).isWellFormed();
}

function keyMaterialOf(value: unknown): Buffer {
  if (typeof value !== 'string' || value.length === 0 || !BASE64.test(value)) {
    throw bad('transparency vkey material must be canonical base64');
  }
  return Buffer.from(value, 'base64');
}

function rawPublicKeyOfPem(pem: unknown, label: string): Buffer {
  if (typeof pem !== 'string' || pem.trim().length === 0) {
    throw bad(`${label} must be a PEM public key`);
  }
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch {
    throw bad(`${label} is not a valid PEM public key`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw bad(`${label} must be an Ed25519 key`);
  const der = key.export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 32);
}

function keyObjectOfRaw(raw: Buffer): KeyObject {
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
    format: 'jwk',
  });
}

function roleOf(value: unknown): TransparencyVKeyRole {
  if (value !== 'log' && value !== 'witness') {
    throw bad('transparency vkey role must be "log" or "witness"');
  }
  return value;
}

/** Encode an Ed25519 public key as a C2SP signed-note verifier key. */
export function encodeTransparencyVKey(options: TransparencyVKeyOptions): string {
  const record = closedRecord(
    options, ['role', 'name', 'publicKey'], [], 'transparency vkey options',
  );
  const role = roleOf(record.role);
  const name = nameOf(record.name, 'transparency vkey name');
  const raw = rawPublicKeyOfPem(record.publicKey, 'transparency vkey publicKey');
  const keyId = transparencyNoteKeyId(role === 'log' ? 'log' : 'cosigner', name, record.publicKey);
  const typeByte = role === 'log' ? 0x01 : 0x04;
  const material = Buffer.concat([Buffer.from([typeByte]), raw]).toString('base64');
  return `${name}+${keyId}+${material}`;
}

/**
 * Parse a C2SP signed-note verifier key. Type 0x01 is an Ed25519 log key,
 * type 0x04 is an Ed25519 witness key, and type 0x06 is an ML-DSA-44 key that
 * may authenticate a log itself or act as a witness; when the expected role is
 * omitted an ML-DSA-44 key is reported as a witness key.
 */
export function parseTransparencyVKey(
  vkey: unknown, expectedRole?: TransparencyVKeyRole,
): TransparencyVKey {
  const expected = expectedRole === undefined ? undefined : roleOf(expectedRole);
  if (typeof vkey !== 'string' || vkey.length === 0) {
    throw bad('transparency vkey must be a non-empty string');
  }
  const first = vkey.indexOf('+');
  if (first <= 0) throw bad('transparency vkey must be name+keyid+material');
  const second = vkey.indexOf('+', first + 1);
  if (second < 0) throw bad('transparency vkey must be name+keyid+material');
  const name = nameOf(vkey.slice(0, first), 'transparency vkey name');
  const keyId = vkey.slice(first + 1, second);
  if (!KEY_ID.test(keyId)) {
    throw bad('transparency vkey key id must be 8 lowercase hex characters');
  }
  const material = keyMaterialOf(vkey.slice(second + 1));
  const typeByte = material[0]!;
  if (typeByte === 0x06) {
    const mldsa = parseTransparencyMldsaVKey(vkey);
    const role: TransparencyVKeyRole = expected === 'log' ? 'log' : 'witness';
    return Object.freeze({
      keyType: 'ml-dsa-44', role, name: mldsa.name, keyId: mldsa.keyId,
      publicKey: mldsa.publicKey, rawPublicKey: mldsa.publicKey, text: mldsa.text,
    });
  }
  if (typeByte !== 0x01 && typeByte !== 0x04) {
    throw bad('transparency vkey must use signature type 0x01, 0x04, or 0x06');
  }
  if (material.length !== 33) {
    throw bad('transparency vkey material must decode to 33 bytes');
  }
  const role: TransparencyVKeyRole = typeByte === 0x01 ? 'log' : 'witness';
  if (expected !== undefined && role !== expected) {
    throw bad(`transparency vkey is a ${role} key but a ${expected} key was required`);
  }
  const raw = material.subarray(1);
  const key = keyObjectOfRaw(raw);
  const publicKey = key.export({ type: 'spki', format: 'pem' }).toString();
  const derived = transparencyNoteKeyId(role === 'log' ? 'log' : 'cosigner', name, publicKey);
  if (derived !== keyId) {
    throw bad('transparency vkey key id does not match its name, role, and public key');
  }
  return Object.freeze({
    keyType: 'ed25519', role, name, keyId, publicKey,
    rawPublicKey: raw.toString('hex'),
    text: `${name}+${keyId}+${material.toString('base64')}`,
  });
}

function policyNameAvailable(parsed: ParsedPolicy, name: string, label: string): void {
  if (parsed.names.has(name)) throw bad(`${label} name ${name} is already defined`);
}

function addWitness(
  parsed: ParsedPolicy, tokens: readonly string[],
): void {
  if (tokens.length !== 3 && tokens.length !== 4) {
    throw bad('policy witness line must be "witness <name> <vkey> [<url>]"');
  }
  if (parsed.witnesses.length >= TRANSPARENCY_POLICY_LIMITS.maxWitnesses) {
    throw bad(`policy must define at most ${TRANSPARENCY_POLICY_LIMITS.maxWitnesses} witnesses`);
  }
  const name = policyNameOf(tokens[1]!, 'policy witness name');
  policyNameAvailable(parsed, name, 'policy witness');
  const key = parseTransparencyVKey(tokens[2], 'witness');
  if (parsed.witnessKeys.has(key.rawPublicKey)) {
    throw bad('policy must not define two witnesses with the same public key');
  }
  parsed.witnessKeys.add(key.rawPublicKey);
  const witness: TransparencyPolicyWitness = Object.freeze({
    name, key, url: tokens[3] ?? null,
  });
  parsed.witnesses.push(witness);
  parsed.witnessByName.set(name, witness);
  parsed.names.add(name);
}

function addGroup(parsed: ParsedPolicy, tokens: readonly string[]): void {
  if (tokens.length < 4) {
    throw bad('policy group line must be "group <name> all|any|<k> <member>..."');
  }
  if (parsed.groups.length >= TRANSPARENCY_POLICY_LIMITS.maxGroups) {
    throw bad(`policy must define at most ${TRANSPARENCY_POLICY_LIMITS.maxGroups} groups`);
  }
  const name = policyNameOf(tokens[1]!, 'policy group name');
  policyNameAvailable(parsed, name, 'policy group');
  const members = tokens.slice(3);
  if (members.length > TRANSPARENCY_POLICY_LIMITS.maxGroupMembers) {
    throw bad(`policy group must have at most ${TRANSPARENCY_POLICY_LIMITS.maxGroupMembers} members`);
  }
  const seen = new Set<string>();
  for (const member of members) {
    if (member === RESERVED_NONE) throw bad('policy group must not list the reserved name "none"');
    if (!parsed.names.has(member)) {
      throw bad(`policy group member ${member} is not defined on a preceding line`);
    }
    if (seen.has(member)) throw bad(`policy group repeats member ${member}`);
    seen.add(member);
  }
  const rule = tokens[2]!;
  let mode: TransparencyPolicyGroupMode;
  let threshold: number;
  if (rule === 'all') {
    mode = 'all';
    threshold = members.length;
  } else if (rule === 'any') {
    mode = 'any';
    threshold = 1;
  } else if (THRESHOLD.test(rule)) {
    mode = 'threshold';
    const parsedThreshold = Number(rule);
    if (!Number.isSafeInteger(parsedThreshold) || parsedThreshold > members.length) {
      throw bad('policy group threshold must not exceed its member count');
    }
    threshold = parsedThreshold;
  } else {
    throw bad('policy group rule must be all, any, or a positive decimal threshold');
  }
  const group: TransparencyPolicyGroup = Object.freeze({
    name, mode, threshold, members: Object.freeze([...members]),
  });
  parsed.groups.push(group);
  parsed.groupByName.set(name, group);
  parsed.names.add(name);
}

function addLog(parsed: ParsedPolicy, tokens: readonly string[]): void {
  if (tokens.length !== 2 && tokens.length !== 3) {
    throw bad('policy log line must be "log <vkey> [<url>]"');
  }
  if (parsed.logs.length >= TRANSPARENCY_POLICY_LIMITS.maxLogs) {
    throw bad(`policy must define at most ${TRANSPARENCY_POLICY_LIMITS.maxLogs} logs`);
  }
  const key = parseTransparencyVKey(tokens[1], 'log');
  if (parsed.logKeys.has(key.rawPublicKey)) {
    throw bad('policy must not define two logs with the same public key');
  }
  parsed.logKeys.add(key.rawPublicKey);
  parsed.logs.push(Object.freeze({ key, url: tokens[2] ?? null }));
}

function isPolicySpace(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

function tokenizeLine(line: string, lineNumber: number): readonly string[] | null {
  if (Buffer.byteLength(line, 'utf8') > TRANSPARENCY_POLICY_LIMITS.maxLineBytes) {
    throw bad(`policy line ${lineNumber} exceeds ${TRANSPARENCY_POLICY_LIMITS.maxLineBytes} bytes`);
  }
  let start = 0;
  while (start < line.length && isPolicySpace(line.charCodeAt(start))) start += 1;
  if (start === line.length || line.charCodeAt(start) === 0x23) return null;
  let end = line.length;
  while (end > start && isPolicySpace(line.charCodeAt(end - 1))) end -= 1;
  const tokens: string[] = [];
  let index = start;
  while (index < end) {
    let next = index;
    while (next < end && !isPolicySpace(line.charCodeAt(next))) next += 1;
    tokens.push(line.slice(index, next));
    index = next;
    while (index < end && isPolicySpace(line.charCodeAt(index))) index += 1;
  }
  return Object.freeze(tokens);
}

/**
 * Parse a c2sp.org/tlog-policy file into a frozen policy document. The input
 * is octet-strict text: only tab, LF, 0x20..0x7E and non-ASCII well-formed
 * UTF-8 are allowed, names are compared as opaque strings, and references may
 * only point to names defined on preceding lines.
 */
export function parseTransparencyPolicy(text: unknown): TransparencyPolicy {
  if (typeof text !== 'string') throw bad('transparency policy must be a string');
  if (Buffer.byteLength(text, 'utf8') > TRANSPARENCY_POLICY_LIMITS.maxBytes) {
    throw bad(`transparency policy exceeds ${TRANSPARENCY_POLICY_LIMITS.maxBytes} bytes`);
  }
  if (CONTROL.test(text)) {
    throw bad('transparency policy may only contain tab, newline, and printable characters');
  }
  if (!isWellFormedText(text)) throw bad('transparency policy must be well-formed UTF-8 text');
  const parsed: ParsedPolicy = {
    logs: [],
    witnesses: [],
    groups: [],
    names: new Set<string>(),
    logKeys: new Set<string>(),
    witnessKeys: new Set<string>(),
    groupByName: new Map<string, TransparencyPolicyGroup>(),
    witnessByName: new Map<string, TransparencyPolicyWitness>(),
    quorum: null,
  };
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const tokens = tokenizeLine(lines[index]!, index + 1);
    if (tokens === null) continue;
    switch (tokens[0]) {
      case 'log':
        addLog(parsed, tokens);
        break;
      case 'witness':
        addWitness(parsed, tokens);
        break;
      case 'group':
        addGroup(parsed, tokens);
        break;
      case 'quorum': {
        if (tokens.length !== 2) throw bad('policy quorum line must be "quorum <name>"');
        if (parsed.quorum !== null) throw bad('policy must include exactly one quorum line');
        const name = tokens[1]!;
        if (name !== RESERVED_NONE && !parsed.names.has(name)) {
          throw bad(`policy quorum ${name} is not defined on a preceding line`);
        }
        parsed.quorum = name;
        break;
      }
      default:
        throw bad(`policy line ${index + 1} has unknown directive ${tokens[0]}`);
    }
  }
  if (parsed.quorum === null) {
    throw bad('policy must include exactly one quorum line');
  }
  return Object.freeze({
    schemaVersion: TRANSPARENCY_POLICY_SCHEMA_VERSION,
    logs: Object.freeze(parsed.logs),
    witnesses: Object.freeze(parsed.witnesses),
    groups: Object.freeze(parsed.groups),
    quorum: parsed.quorum,
  });
}

function policyOf(value: unknown): TransparencyPolicy {
  if (!isRecord(value) || value.schemaVersion !== TRANSPARENCY_POLICY_SCHEMA_VERSION) {
    throw bad('transparency policy must be a parsed schema version 1 policy');
  }
  if (!Array.isArray(value.logs) || !Array.isArray(value.witnesses)
    || !Array.isArray(value.groups) || typeof value.quorum !== 'string') {
    throw bad('transparency policy must carry logs, witnesses, groups, and quorum');
  }
  return value as unknown as TransparencyPolicy;
}

/** Serialize a parsed policy into its canonical line-based form. */
export function formatTransparencyPolicy(policy: unknown): string {
  const parsed = policyOf(policy);
  const lines: string[] = [];
  for (const log of parsed.logs) {
    lines.push(`log ${log.key.text}${log.url === null ? '' : ` ${log.url}`}`);
  }
  for (const witness of parsed.witnesses) {
    lines.push(`witness ${witness.name} ${witness.key.text}${witness.url === null ? '' : ` ${witness.url}`}`);
  }
  for (const group of parsed.groups) {
    const rule = group.mode === 'threshold' ? String(group.threshold) : group.mode;
    lines.push(`group ${group.name} ${rule} ${group.members.join(' ')}`);
  }
  lines.push(`quorum ${parsed.quorum}`);
  return `${lines.join('\n')}\n`;
}

function policyOptionsOf(options: unknown): {
  readonly now: (() => number) | undefined;
  readonly maxFutureSkewSeconds: number | undefined;
} {
  const record = options === undefined
    ? {}
    : closedRecord(
      options, [], ['now', 'maxFutureSkewSeconds'], 'transparency policy verification options',
    );
  const now = record.now === undefined
    ? undefined : clockOf(record.now, 'transparency policy verification now');
  let maxFutureSkewSeconds: number | undefined;
  if (record.maxFutureSkewSeconds !== undefined) {
    maxFutureSkewSeconds = safeIntegerOf(
      record.maxFutureSkewSeconds, 0, MAX_FUTURE_SKEW_SECONDS,
      'transparency policy verification maxFutureSkewSeconds',
    );
  }
  return { now, maxFutureSkewSeconds };
}

function cosignerVerificationOptions(
  now: (() => number) | undefined, maxFutureSkewSeconds: number | undefined,
): { readonly now?: () => number; readonly maxFutureSkewSeconds?: number } {
  return {
    ...(now === undefined ? {} : { now }),
    ...(maxFutureSkewSeconds === undefined ? {} : { maxFutureSkewSeconds }),
  };
}

function groupSatisfied(
  group: TransparencyPolicyGroup,
  witnessed: ReadonlySet<string>,
  byName: ReadonlyMap<string, TransparencyPolicyGroup>,
  witnessByName: ReadonlyMap<string, TransparencyPolicyWitness>,
  memo: Map<string, boolean>,
): boolean {
  const cached = memo.get(group.name);
  if (cached !== undefined) return cached;
  let count = 0;
  for (const member of group.members) {
    if (witnessByName.has(member)) {
      if (witnessed.has(member)) count += 1;
    } else {
      const child = byName.get(member)!;
      if (groupSatisfied(child, witnessed, byName, witnessByName, memo)) count += 1;
    }
  }
  const satisfied = count >= group.threshold;
  memo.set(group.name, satisfied);
  return satisfied;
}

/**
 * Verify a C2SP signed-note checkpoint against a parsed tlog-policy.
 * Exactly one listed log signature must verify, every present trusted-witness
 * cosignature must verify and be within the future-skew bound, and the quorum
 * expression (groups, thresholds, or `none`) must be satisfied.
 */
export function verifyTransparencyPolicyCheckpoint(
  note: unknown, policy: unknown, options?: TransparencyPolicyOptions,
): TransparencyPolicyCheckpoint {
  const parsedPolicy = policyOf(policy);
  const { now, maxFutureSkewSeconds } = policyOptionsOf(options);
  const parsed = parseTransparencySignedNote(note);
  const origin = parsed.checkpoint.origin;
  const logKeys = parsedPolicy.logs
    .filter((entry) => entry.key.name === origin)
    .map((entry) => entry.key.publicKey);
  if (logKeys.length === 0) {
    throw unknownLog(`transparency log origin ${origin} is not listed by the policy`);
  }
  const cosignatureOptions = cosignerVerificationOptions(now, maxFutureSkewSeconds);
  const verifiedLog = verifyTransparencyLogSignatures(
    parsed, { [origin]: logKeys.length === 1 ? logKeys[0]! : logKeys }, cosignatureOptions,
  );
  const cosigners: TransparencyPolicyCosigner[] = [];
  const witnessed = new Set<string>();
  for (const witness of parsedPolicy.witnesses) {
    const present = parsed.signatures.some(
      (signature) => signature.name === witness.key.name
        && signature.keyId === witness.key.keyId,
    );
    if (!present) continue;
    const verified: readonly TransparencyCosignature[] = witness.key.keyType === 'ml-dsa-44'
      ? verifyTransparencyMldsaCosignatures(
        parsed, { [witness.key.name]: witness.key.rawPublicKey }, cosignatureOptions,
      )
      : verifyTransparencyNoteCosignatures(
        parsed, { [witness.key.name]: witness.key.publicKey }, cosignatureOptions,
      );
    const cosigner = verified[0]!;
    witnessed.add(witness.name);
    cosigners.push(Object.freeze({
      name: witness.name,
      keyName: witness.key.name,
      keyId: witness.key.keyId,
      timestamp: cosigner.timestamp,
    }));
  }
  let satisfied = parsedPolicy.quorum === RESERVED_NONE;
  if (!satisfied) {
    const witness = parsedPolicy.witnesses.find((entry) => entry.name === parsedPolicy.quorum);
    if (witness !== undefined) {
      satisfied = witnessed.has(witness.name);
    } else {
      const groupByName = new Map(parsedPolicy.groups.map((group) => [group.name, group]));
      const witnessByName = new Map(
        parsedPolicy.witnesses.map((entry) => [entry.name, entry]),
      );
      const group = groupByName.get(parsedPolicy.quorum)!;
      satisfied = groupSatisfied(group, witnessed, groupByName, witnessByName, new Map());
    }
  }
  if (!satisfied) {
    throw quorumShortfall(
      `checkpoint does not satisfy the policy quorum ${parsedPolicy.quorum}`,
    );
  }
  return Object.freeze({
    checkpoint: parsed.checkpoint,
    logOrigin: origin,
    logSignerKeyIds: verifiedLog.signerKeyIds,
    cosigners: Object.freeze(cosigners),
    quorum: parsedPolicy.quorum,
  });
}
