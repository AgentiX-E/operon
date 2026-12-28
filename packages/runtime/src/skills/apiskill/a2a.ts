// A2A (Agent2Agent) export for an API catalog: one AgentCard skill per
// operation with unique ids, non-empty tags, JSON media modes and xOperon
// metadata (method, path template, auth reference, semantics). Pure and
// deterministic; no network, no scheduler.

import { createHmac, sign as cryptoSign, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import { inputError, isObject, deepFreeze } from './internal.js';
import { jcsStringify } from './jcs.js';
import { deriveSemantics } from './semantics.js';
import type {
  A2AAgentCard, A2ASignatureEntry, A2ASkill,
} from '../types.js';

export const API_SKILL_A2A_SCHEMA = 'operon.apiskill.a2a/v1';
export const A2A_PROTOCOL_VERSION = '1.0';
export const A2A_SIGNATURE_ALGORITHMS = Object.freeze(['HS256', 'RS256']);

type CryptoSignKey = Parameters<typeof cryptoSign>[2];
type CryptoVerifyKey = Parameters<typeof cryptoVerify>[2];

interface SemanticsLike {
  entity: unknown;
  action: unknown;
}

interface ExportedA2AAgentCard extends A2AAgentCard {
  signatures?: A2ASignatureEntry[];
}

interface A2AExport {
  schema: string;
  protocolVersion: string;
  agentCard: ExportedA2AAgentCard;
}

const b64url = (buffer: Uint8Array): string => Buffer.from(buffer).toString('base64url');

function parseSegment(segment: unknown): unknown {
  if (typeof segment !== 'string' || segment === '') throw new Error('empty JWS segment');
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error('invalid base64url segment');
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
}

function signatureOver(alg: unknown, key: unknown, signingInput: string): Buffer {
  if (alg === 'HS256') {
    if (typeof key !== 'string' && !Buffer.isBuffer(key)) {
      throw inputError('HS256 signing needs a non-empty secret');
    }
    if (key.length === 0) {
      throw inputError('HS256 signing needs a non-empty secret');
    }
    return createHmac('sha256', key).update(signingInput).digest();
  }
  if (alg === 'RS256') {
    if (key === undefined || key === null || key === '') {
      throw inputError('RS256 signing needs a private key');
    }
    return cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), key as CryptoSignKey);
  }
  throw inputError(`unsupported A2A signature algorithm ${String(alg)}`);
}

function verifySignature(alg: unknown, key: unknown, signingInput: string, signature: Buffer): boolean {
  if (alg === 'HS256') {
    if (typeof key !== 'string' && !Buffer.isBuffer(key)) return false;
    if (key.length === 0) return false;
    const expected = createHmac('sha256', key).update(signingInput).digest();
    return expected.length === signature.length && timingSafeEqual(expected, signature);
  }
  if (alg === 'RS256') {
    if (key === undefined || key === null || key === '') return false;
    try {
      return cryptoVerify('sha256', Buffer.from(signingInput, 'utf8'), key as CryptoVerifyKey, signature);
    } catch {
      return false;
    }
  }
  return false;
}

function unsignedCard(card: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(card)) {
    if (key !== 'signatures') copy[key] = card[key];
  }
  return copy;
}

/**
 * Sign an A2A agent card with a compact JWS over the RFC 8785 canonical JSON
 * of the card without its `signatures` property. `HS256` takes a string or
 * Buffer secret; `RS256` takes a private key accepted by `node:crypto`. The
 * signature is appended so several parties can sign the same card.
 */
export function signA2AAgentCard(
  card: A2AAgentCard,
  options?: unknown,
): A2AAgentCard & { signatures: A2ASignatureEntry[] };
export function signA2AAgentCard(
  card: Record<string, unknown>,
  options?: unknown,
): Record<string, unknown> & { signatures: A2ASignatureEntry[] };
export function signA2AAgentCard(
  card: unknown,
  options?: unknown,
): unknown {
  if (!isObject(card)) throw inputError('signA2AAgentCard needs an agent card object');
  if (!isObject(options)) throw inputError('signA2AAgentCard options must be an object');
  const alg = options.alg === undefined ? 'HS256' : options.alg;
  let kid: string | null = null;
  if (options.kid !== undefined && options.kid !== null) {
    if (typeof options.kid !== 'string' || options.kid.trim() === '') {
      throw inputError('kid must be a non-empty string');
    }
    kid = options.kid;
  }
  const header: { alg: unknown; typ: string; kid?: string } = { alg, typ: 'JOSE' };
  if (kid !== null) header.kid = kid;
  const payload = jcsStringify(unsignedCard(card));
  const signingInput = `${b64url(Buffer.from(jcsStringify(header), 'utf8'))}.${b64url(Buffer.from(payload, 'utf8'))}`;
  const signature = signatureOver(alg, options.key, signingInput);
  const jws = `${signingInput}.${b64url(signature)}`;
  const existing: A2ASignatureEntry[] = Array.isArray(card.signatures) ? card.signatures : [];
  const signed: Record<string, unknown> & { signatures: A2ASignatureEntry[] } = {
    ...unsignedCard(card),
    signatures: [...existing, { jws }],
  };
  return deepFreeze(signed);
}

/**
 * Verify an A2A agent card. Returns true only when at least one signature
 * entry is a well-formed JWS with a supported algorithm whose key verifies
 * and whose payload equals the canonical JSON of the card without signatures.
 */
export function verifyA2AAgentCard(card: unknown, options: unknown = {}): boolean {
  if (!isObject(options)) throw inputError('verifyA2AAgentCard options must be an object');
  if (!isObject(card)) return false;
  const signatures = card.signatures;
  if (!Array.isArray(signatures) || signatures.length === 0) return false;
  const entries: unknown[] = signatures;
  const expectedPayload = jcsStringify(unsignedCard(card));
  for (const entry of entries) {
    if (!isObject(entry) || typeof entry.jws !== 'string') continue;
    const parts = entry.jws.split('.');
    if (parts.length !== 3) continue;
    const headerSegment = parts[0]!;
    const payloadSegment = parts[1]!;
    const signatureSegment = parts[2]!;
    try {
      const header = parseSegment(headerSegment);
      const payload = parseSegment(payloadSegment);
      if (!isObject(header)) continue;
      if (jcsStringify(payload) !== expectedPayload) continue;
      const signingInput = `${headerSegment}.${payloadSegment}`;
      const signature = Buffer.from(signatureSegment, 'base64url');
      if (signature.length === 0) continue;
      if (verifySignature(header.alg, options.key, signingInput, signature)) return true;
    } catch {
      // A malformed entry is one that does not verify, not an exception.
    }
  }
  return false;
}

function optionText(value: unknown, name: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim() === '') {
    throw inputError(`toA2ASkills ${name} must be a non-empty string`);
  }
  return value;
}

function a2aSkillId(operationId: string, position: number, used: Set<string>): string {
  let base = '';
  let pendingDash = false;
  for (let at = 0; at < operationId.length; at += 1) {
    const ch = operationId.charAt(at).toLowerCase();
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) {
      base += ch;
      pendingDash = false;
    } else if (base !== '' && !pendingDash) {
      base += '-';
      pendingDash = true;
    }
  }
  if (pendingDash) base = base.slice(0, -1);
  if (base === '') base = `skill-${position + 1}`;
  let id = base;
  let ordinal = 2;
  while (used.has(id)) {
    id = `${base}-${ordinal}`;
    ordinal += 1;
  }
  used.add(id);
  return id;
}

function tagsOf(op: Record<string, unknown>, method: string, semantics: SemanticsLike): string[] {
  const tags: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value !== '' && !tags.includes(value)) tags.push(value);
  };
  if (Array.isArray(op.tags)) for (const tag of op.tags) add(tag);
  if (method !== '') add(method.toLowerCase());
  add(semantics.entity);
  if (tags.length === 0) tags.push('api');
  return tags;
}

function examplesOf(op: Record<string, unknown>): string[] | null {
  const requestBody = op.requestBody;
  if (!isObject(requestBody)) return null;
  const example = requestBody.example;
  if (!isObject(example)) return null;
  return [JSON.stringify(example) as string];
}

function skillOf(operation: unknown, index: number, used: Set<string>): A2ASkill {
  const op: Record<string, unknown> = isObject(operation) ? operation : {};
  const method = typeof op.method === 'string' ? op.method : '';
  const pathTemplate = typeof op.pathTemplate === 'string' ? op.pathTemplate : '';
  const summary = typeof op.summary === 'string' && op.summary.trim() !== '' ? op.summary : '';
  const operationId = typeof op.operationId === 'string' ? op.operationId : '';
  const semantics: SemanticsLike = isObject(op.semantics)
    ? { entity: op.semantics.entity, action: op.semantics.action }
    : deriveSemantics(op);
  let name = summary;
  if (name === '') name = operationId;
  if (name === '') name = `${method} ${pathTemplate}`.trim();
  if (name === '') name = `Skill ${index + 1}`;
  let description = typeof op.description === 'string' ? op.description : '';
  if (description === '') description = summary;
  if (description === '') description = name;
  const rawAuth = op.auth;
  const auth = isObject(rawAuth) ? { type: rawAuth.type, ref: rawAuth.secretRef } : null;
  const skill: A2ASkill = {
    id: a2aSkillId(operationId, index, used),
    name,
    description,
    tags: tagsOf(op, method, semantics),
    inputModes: ['application/json'],
    outputModes: ['application/json'],
    xOperon: {
      operationId,
      method,
      pathTemplate,
      auth,
      semantics: { entity: semantics.entity, action: semantics.action },
    },
  };
  const examples = examplesOf(op);
  if (examples !== null) skill.examples = examples;
  return skill;
}

/**
 * Export an API catalog as an A2A agent card. Options: `name`, `description`,
 * `version`, `endpoint` (all optional strings).
 */
export function toA2ASkills(catalog: unknown, options: unknown = {}): A2AExport {
  if (!isObject(catalog)) throw inputError('toA2ASkills needs an API catalog');
  const operations = catalog.operations;
  if (!Array.isArray(operations)) throw inputError('toA2ASkills needs an API catalog');
  if (!isObject(options)) throw inputError('toA2ASkills options must be an object');
  const operationList: unknown[] = operations;
  const name = optionText(options.name, 'name') ?? 'operon-api-skills';
  const description = optionText(options.description, 'description')
    ?? `Operon API skills for ${operationList.length} operations`;
  const version = optionText(options.version, 'version') ?? '0.1.0';
  const endpoint = optionText(options.endpoint, 'endpoint');
  const rawSigner = options.signer === undefined ? null : options.signer;
  if (rawSigner !== null && !isObject(rawSigner)) throw inputError('toA2ASkills signer must be an object');
  const signer: Record<string, unknown> | null = isObject(rawSigner) ? rawSigner : null;
  const used = new Set<string>();
  const skills = operationList.map((operation, index) => skillOf(operation, index, used));
  const agentCard: A2AAgentCard = {
    name,
    description,
    version,
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    capabilities: { streaming: false, pushNotifications: false },
    skills,
  };
  if (endpoint !== null) {
    agentCard.supportedInterfaces = [{
      url: endpoint, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION,
    }];
  }
  const frozen = deepFreeze({ schema: API_SKILL_A2A_SCHEMA, protocolVersion: A2A_PROTOCOL_VERSION, agentCard });
  if (signer === null) return frozen;
  return deepFreeze({
    ...frozen,
    agentCard: signA2AAgentCard(agentCard, signer),
  });
}
