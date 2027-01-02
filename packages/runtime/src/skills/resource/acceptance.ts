// Resource2Skill front-end, stage 3: the five deterministic acceptance gates.
//
// The gate order is fixed: completeness -> provenance -> deduplication ->
// modality-consistency -> structural-executability. The first four refuse
// with their own code; the fifth never refuses (unless the caller explicitly
// forbids a downgrade): a candidate whose code or operations cannot be
// verified is downgraded to `reference` with verification `unverified-code`
// and only the read op allowed.

import {
  RESOURCE2SKILL_ERRORS, SKILL_ACCEPT_ERRORS, SKILL_ACCEPT_GATES,
} from '@agentix-e/operon-specs';
import type {
  SkillAcceptGate, SkillDistillCandidate, SkillDistillCodeBlock, SkillDistillKind,
  SkillDistillVerification,
} from '@agentix-e/operon-specs';
import { hash } from '../hash.js';
import { classifyOp } from '../normalize.js';
import { Resource2SkillError } from './evidence.js';
import type { ResourceEvidence } from './evidence.js';

export type { SkillAcceptGate, SkillDistillKind, SkillDistillVerification };

export interface ResourceAcceptanceGateResult {
  readonly gate: SkillAcceptGate;
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail: string | null;
}

export interface ResourceDuplicateRef {
  readonly digest: string | null;
  readonly name: string | null;
  readonly path: readonly string[] | null;
}

export interface ResourceAcceptanceOutcome {
  readonly ok: boolean;
  readonly gate: SkillAcceptGate | null;
  readonly code: string | null;
  readonly detail: string | null;
  readonly gates: readonly ResourceAcceptanceGateResult[];
  readonly candidate: SkillDistillCandidate;
  readonly kind: SkillDistillKind;
  readonly verification: SkillDistillVerification;
  readonly allowedOps: readonly string[];
  readonly duplicate: ResourceDuplicateRef | null;
}

export type ResourceWikiNode = Readonly<Record<string, unknown>>;

export interface ResourceWikiListing {
  list(): readonly ResourceWikiNode[];
}

export interface ResourceAcceptanceInput {
  readonly candidate: SkillDistillCandidate;
  readonly evidence: ResourceEvidence;
  readonly wiki?: ResourceWikiListing | null;
  readonly requireExecutable?: boolean;
}

const JS_LANGUAGES: readonly string[] = Object.freeze(['js', 'javascript', 'ts', 'typescript']);
const SHELL_LANGUAGES: readonly string[] = Object.freeze(['sh', 'bash', 'shell']);
const BUILTIN_MODULES: readonly string[] = Object.freeze([
  'assert', 'buffer', 'crypto', 'events', 'fs', 'http', 'https', 'os', 'path',
  'process', 'stream', 'timers', 'url', 'util', 'zlib',
]);
const IMPORT_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bfrom\s+['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g,
]);
const FORBIDDEN_CODE_PATTERNS: ReadonlyArray<{ readonly id: string; readonly pattern: RegExp }> = Object.freeze([
  { id: 'eval', pattern: /(?:^|[^\w$])eval\s*\(/ },
  { id: 'function-constructor', pattern: /new\s+Function\s*\(/ },
  { id: 'child-process', pattern: /\bchild_process\b/ },
  { id: 'curl-pipe-shell', pattern: /\bcurl\b[^|\n]*\|\s*(?:sh|bash)\b/ },
  { id: 'rm-recursive-force', pattern: /\brm\s+-[a-z]*(?:r[a-z]*f|f[a-z]*r)\b/ },
  {
    id: 'credential',
    pattern: /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/,
  },
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function acceptanceFail(message: string): never {
  throw new Resource2SkillError(RESOURCE2SKILL_ERRORS.CANDIDATE, message);
}

function normalizedLine(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
}

// Imported skills store gate-vocabulary steps (one step per op), so the dedup
// digest projects both the candidate and a wiki node onto that same canonical
// form before hashing: otherwise a candidate with two `read` steps would never
// match the single gate step the wiki kept for the same resource.
function canonicalGateSteps(rawSteps: readonly unknown[]): readonly string[] {
  const seen = new Set<string>();
  const canonical: string[] = [];
  for (const step of rawSteps) {
    const record = isRecord(step) ? step : null;
    const description = normalizedLine(record === null ? step : record.description);
    const rawOp = record === null ? undefined : record.op;
    const op = typeof rawOp === 'string' && rawOp.length > 0
      ? rawOp
      : (classifyOp(description)?.op ?? 'run');
    if (seen.has(op)) continue;
    seen.add(op);
    canonical.push(`${op}:${description}`);
  }
  return canonical.sort();
}

/** Digest of the normalized body, title and operation set used by the dedup gate. */
export function candidateDedupDigest(candidate: SkillDistillCandidate): string {
  return hash({
    variant: 'operon.resource2skill.dedup/1',
    name: candidate.name,
    description: normalizedLine(candidate.description),
    steps: canonicalGateSteps(candidate.steps),
    operations: [...(candidate.operations ?? [])].sort(),
  });
}

function nodeDedupDigest(node: ResourceWikiNode): string {
  const rawSteps = Array.isArray(node.steps) ? node.steps : [];
  const rawOperations = Array.isArray(node.operations) ? node.operations : [];
  return hash({
    variant: 'operon.resource2skill.dedup/1',
    name: typeof node.name === 'string' ? node.name : '',
    description: normalizedLine(node.description),
    steps: canonicalGateSteps(rawSteps),
    operations: rawOperations.filter((item): item is string => typeof item === 'string').sort(),
  });
}

function jsonParses(source: string): boolean {
  try {
    JSON.parse(source);
    return true;
  } catch {
    return false;
  }
}

/** Lexical bracket, quote and comment balance check; never executes code. */
function lexicallyBalanced(source: string): boolean {
  const pairs: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };
  const stack: string[] = [];
  let quote: string | null = null;
  let escaped = false;
  let index = 0;
  while (index < source.length) {
    const ch = source[index] as string;
    const next = source[index + 1];
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      index += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      const newline = source.indexOf('\n', index);
      if (newline < 0) break;
      index = newline + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const close = source.indexOf('*/', index + 2);
      if (close < 0) return false;
      index = close + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      index += 1;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push(ch);
      index += 1;
      continue;
    }
    if (pairs[ch] !== undefined) {
      if (stack.pop() !== pairs[ch]) return false;
      index += 1;
      continue;
    }
    index += 1;
  }
  return quote === null && stack.length === 0;
}

function undeclaredImport(source: string): string | null {
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
      const specifier = match[1] as string;
      if (specifier.startsWith('.') || specifier.startsWith('/')) continue;
      if (specifier.startsWith('node:')) continue;
      if (BUILTIN_MODULES.includes(specifier)) continue;
      return specifier;
    }
  }
  return null;
}

function codeBlockProblem(block: SkillDistillCodeBlock): string | null {
  for (const entry of FORBIDDEN_CODE_PATTERNS) {
    if (entry.pattern.test(block.source)) return `contains forbidden pattern ${entry.id}`;
  }
  const language = block.language.toLowerCase();
  if (language === 'json') {
    if (!jsonParses(block.source)) return 'is not valid JSON';
  } else if (JS_LANGUAGES.includes(language)) {
    if (!lexicallyBalanced(block.source)) return 'has unbalanced brackets or quotes';
    const missing = undeclaredImport(block.source);
    if (missing !== null) return `imports undeclared dependency ${missing}`;
  } else if (!SHELL_LANGUAGES.includes(language)) {
    return `uses unverifiable language ${block.language}`;
  }
  return null;
}

function evidenceLocators(evidence: ResourceEvidence): Set<string> {
  const locators = new Set<string>();
  for (const segment of evidence.segments) locators.add(segment.locator);
  for (const file of evidence.files) locators.add(file.locator);
  for (const frame of evidence.frames) locators.add(frame.locator);
  for (const annotation of evidence.annotations) locators.add(annotation.locator);
  for (const operation of evidence.operations) locators.add(operation.locator);
  return locators;
}

function provenanceFailure(candidate: SkillDistillCandidate, locators: ReadonlySet<string>): string | null {
  const check = (ordinal: number, what: string, refs: readonly string[] | undefined): string | null => {
    if (refs === undefined || refs.length === 0) return `${what} ${String(ordinal)} has no evidence locator`;
    for (const ref of refs) {
      if (!locators.has(ref)) return `${what} ${String(ordinal)} cites unknown locator ${ref}`;
    }
    return null;
  };
  for (let index = 0; index < candidate.steps.length; index += 1) {
    const failure = check(index + 1, 'step', candidate.steps[index]?.evidence);
    if (failure !== null) return failure;
  }
  const blocks = candidate.codeBlocks ?? [];
  for (let index = 0; index < blocks.length; index += 1) {
    const failure = check(index + 1, 'codeBlock', blocks[index]?.evidence);
    if (failure !== null) return failure;
  }
  return null;
}

/**
 * Run the five acceptance gates in their fixed order over one normalized
 * candidate and its evidence. Returns the frozen outcome with the candidate
 * either intact, downgraded to reference, or refused with the gate's code.
 */
export function evaluateResourceAcceptance(input: unknown): ResourceAcceptanceOutcome {
  if (!isRecord(input)) acceptanceFail('acceptance input must be an object');
  const candidateRaw = input.candidate;
  if (!isRecord(candidateRaw) || !Array.isArray(candidateRaw.steps)) {
    acceptanceFail('acceptance needs a normalized candidate');
  }
  const evidenceRaw = input.evidence;
  if (!isRecord(evidenceRaw) || !Array.isArray(evidenceRaw.segments)
    || !Array.isArray(evidenceRaw.files) || !Array.isArray(evidenceRaw.frames)
    || !Array.isArray(evidenceRaw.annotations) || !Array.isArray(evidenceRaw.operations)) {
    acceptanceFail('acceptance needs resource evidence');
  }
  const wikiRaw = input.wiki;
  if (wikiRaw !== undefined && wikiRaw !== null) {
    if (!isRecord(wikiRaw) || typeof wikiRaw.list !== 'function') {
      acceptanceFail('acceptance wiki must expose list()');
    }
  }
  const candidate = candidateRaw as unknown as SkillDistillCandidate;
  const evidence = evidenceRaw as unknown as ResourceEvidence;
  const wiki = (wikiRaw ?? null) as ResourceWikiListing | null;
  const requireExecutable = input.requireExecutable === true;

  const gateLog: ResourceAcceptanceGateResult[] = [];
  const record = (gate: SkillAcceptGate, ok: boolean, code: string | null, detail: string | null): void => {
    gateLog.push(Object.freeze({ gate, ok, code, detail }));
  };
  const refuse = (
    gate: SkillAcceptGate, code: string, detail: string,
    duplicate: ResourceDuplicateRef | null = null,
  ): ResourceAcceptanceOutcome => {
    record(gate, false, code, detail);
    return Object.freeze({
      ok: false,
      gate,
      code,
      detail,
      gates: Object.freeze([...gateLog]),
      candidate,
      kind: candidate.kind,
      verification: 'unverified-code' as SkillDistillVerification,
      allowedOps: Object.freeze(['read']),
      duplicate,
    });
  };

  // 1. completeness: name, description, whenToUse, steps, at least one source
  // reference; an api candidate needs at least one operation.
  if (candidate.whenToUse === undefined) {
    return refuse('completeness', SKILL_ACCEPT_ERRORS.COMPLETENESS, 'candidate has no whenToUse');
  }
  let referenceCount = 0;
  for (const step of candidate.steps) referenceCount += step.evidence?.length ?? 0;
  for (const block of candidate.codeBlocks ?? []) referenceCount += block.evidence?.length ?? 0;
  if (referenceCount === 0) {
    return refuse('completeness', SKILL_ACCEPT_ERRORS.COMPLETENESS, 'candidate cites no source evidence');
  }
  if (evidence.kind === 'api' && (candidate.operations ?? []).length === 0) {
    return refuse('completeness', SKILL_ACCEPT_ERRORS.COMPLETENESS,
      'api candidate needs at least one validated operation');
  }
  record('completeness', true, null,
    `${String(candidate.steps.length)} step(s), ${String(referenceCount)} evidence reference(s)`);

  // 2. provenance: every step and code block names locators that exist in the
  // evidence; one missing reference refuses the candidate.
  const locators = evidenceLocators(evidence);
  const provenance = provenanceFailure(candidate, locators);
  if (provenance !== null) {
    return refuse('provenance', SKILL_ACCEPT_ERRORS.PROVENANCE, provenance);
  }
  record('provenance', true, null, `${String(locators.size)} locator(s) resolved`);

  // 3. deduplication: normalized body, title and operation set against the
  // wiki's existing nodes; a duplicate reports the existing reference.
  if (wiki !== null) {
    const digest = candidateDedupDigest(candidate);
    const nodes = wiki.list();
    for (const node of nodes) {
      if (nodeDedupDigest(node) !== digest) continue;
      const duplicate: ResourceDuplicateRef = Object.freeze({
        digest: typeof node.digest === 'string' ? node.digest : null,
        name: node.name as string,
        path: Array.isArray(node.path) && node.path.every((part) => typeof part === 'string')
          ? Object.freeze(node.path.map(String))
          : null,
      });
      return refuse('deduplication', SKILL_ACCEPT_ERRORS.DEDUPLICATION,
        `candidate duplicates wiki node ${duplicate.name as string}`, duplicate);
    }
    record('deduplication', true, null, `checked ${String(nodes.length)} wiki node(s)`);
  } else {
    record('deduplication', true, null, 'no wiki supplied');
  }

  // 4. modality-consistency: a visual declaration needs visual evidence and
  // visual evidence needs the declaration; api operations must be validated.
  const hasVisual = evidence.frames.length > 0 || evidence.annotations.length > 0;
  if (candidate.visual === true && !hasVisual) {
    return refuse('modality-consistency', SKILL_ACCEPT_ERRORS.MODALITY,
      'candidate declares visual without frame or annotation evidence');
  }
  if (hasVisual && candidate.visual !== true) {
    return refuse('modality-consistency', SKILL_ACCEPT_ERRORS.MODALITY,
      'visual evidence requires visual: true');
  }
  if (evidence.kind === 'api') {
    const ids = new Set(evidence.operations.map((operation) => operation.id));
    for (const id of candidate.operations ?? []) {
      if (!ids.has(id)) {
        return refuse('modality-consistency', SKILL_ACCEPT_ERRORS.MODALITY,
          `operation ${id} is not in the validated catalog`);
      }
    }
  } else if ((candidate.operations ?? []).length > 0) {
    return refuse('modality-consistency', SKILL_ACCEPT_ERRORS.MODALITY,
      'non-api candidate must not declare operations');
  }
  record('modality-consistency', true, null, hasVisual ? 'visual evidence matched' : 'text modality matched');

  // 5. structural-executability: verify or downgrade, never refuse silently.
  if (requireExecutable && candidate.kind !== 'executable') {
    return refuse('structural-executability', SKILL_ACCEPT_ERRORS.EXECUTABILITY,
      'candidate is not executable and downgrade is refused');
  }
  const problems: string[] = [];
  const blocks = candidate.codeBlocks ?? [];
  for (let index = 0; index < blocks.length; index += 1) {
    const problem = codeBlockProblem(blocks[index] as SkillDistillCodeBlock);
    if (problem !== null) problems.push(`codeBlocks[${String(index + 1)}] ${problem}`);
  }
  if (problems.length === 0) {
    record('structural-executability', true, null, 'code blocks are structurally verified');
    return Object.freeze({
      ok: true,
      gate: null,
      code: null,
      detail: null,
      gates: Object.freeze([...gateLog]),
      candidate,
      kind: candidate.kind,
      verification: 'verified' as SkillDistillVerification,
      allowedOps: Object.freeze(candidate.kind === 'executable' ? ['read', 'act'] : ['read']),
      duplicate: null,
    });
  }
  const detail = `degraded to reference: ${problems.join('; ')}`;
  if (requireExecutable) {
    return refuse('structural-executability', SKILL_ACCEPT_ERRORS.EXECUTABILITY, detail);
  }
  record('structural-executability', true, null, detail);
  const downgraded = Object.freeze({ ...candidate, kind: 'reference' as const });
  return Object.freeze({
    ok: true,
    gate: null,
    code: null,
    detail: null,
    gates: Object.freeze([...gateLog]),
    candidate: downgraded,
    kind: 'reference' as SkillDistillKind,
    verification: 'unverified-code' as SkillDistillVerification,
    allowedOps: Object.freeze(['read']),
    duplicate: null,
  });
}

export { SKILL_ACCEPT_GATES };
