// Host-side adapter from generic evaluator artifacts and microglia evaluator
// programs to an Operon JudgePort, plus a preference-record bridge.
//
// The artifact is a digest-addressed, host-owned document; Operon never imports
// this module and never couples to the host's evaluator implementation. The
// adapter validates the digest, renders the prompt with a candidate and
// reference payload, maps model output to a structured JudgeDecision, and
// returns a frozen port whose descriptor digest follows the same canonical-JSON
// SHA-256 convention as the product package. The port only produces verdicts;
// Operon gates and the audit record remain the release authority.
//
// `microglia.evaluator-program/1` is a data-defined evaluator: observation
// fields, utility rules and a retired ledger, addressed by microglia's own
// content key. The adapter normalises and validates that document exactly like
// the producer, asks the host model for observations of both sides, scores the
// rules deterministically and only then maps the comparison to a verdict. A
// malformed reply or an out-of-domain observation becomes `unresolved` rather
// than a guessed binary answer.

import { createHash } from 'node:crypto';

export const EVALUATOR_ARTIFACT_SCHEMA = 'operon.host.evaluator-artifact/v1';
export const MICROGLIA_EVALUATOR_PROGRAM_SCHEMA = 'microglia.evaluator-program/1';
export const MICROGLIA_PREFERENCE_PAIR_SCHEMA = 'microglia.preference-pair/1';
export const SKILL_PREFERENCE_SCHEMA = 'operon.skill-preference/1';
export const JUDGE_PORT_VERSION = 'operon.apiskill.judge-port/1';
export const JUDGE_PORT_VERDICTS = Object.freeze(['correct', 'incorrect', 'unresolved']);

const DECISIVE_MULTIPLIER = 1000;
const MAX_ID = 128;
const MAX_TEXT = 500;
const MAX_CRITERION = 120;
const MAX_TASK = 200;
const PREFERENCE_OUTCOMES = Object.freeze(['a', 'b', 'tie', 'abstain']);

export class EvaluatorAdapterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'EvaluatorAdapterError';
    this.code = code;
    this.details = details;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

const sha256 = (value) => createHash('sha256')
  .update(typeof value === 'string' ? value : canonical(value))
  .digest('hex');

const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

/** Digest of an evaluator artifact over its canonical content without `digest`. */
export function evaluatorArtifactDigest(artifact) {
  if (!isObject(artifact)) {
    throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'evaluator artifact must be an object');
  }
  const { digest: _digest, ...content } = artifact;
  return sha256(content);
}

// ── microglia canonical JSON and content key ─────────────────────────────

/** Canonical JSON matching microglia's recursive key-sorted encoding. */
function microgliaCanonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'cannot canonicalize a non-finite number');
    }
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(microgliaCanonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${microgliaCanonicalJson(value[key])}`).join(',')}}`;
}

/** Microglia's 16-hex content key over canonical JSON (not a cryptographic digest). */
export function microgliaContentKey(value) {
  const input = microgliaCanonicalJson(value);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')).slice(0, 16);
}

// ── microglia.evaluator-program/1 validation and canonical form ──────────

function validateProgramField(raw, path, issues, seen) {
  if (!isObject(raw)) {
    issues.push(`${path} must be an object`);
    return undefined;
  }
  if (!nonEmpty(raw.id) || raw.id.length > MAX_ID) {
    issues.push(`${path}.id must be a non-empty string of at most ${MAX_ID} characters`);
  }
  if (typeof raw.definition !== 'string' || raw.definition.trim() === '' || raw.definition.length > MAX_TEXT) {
    issues.push(`${path}.definition must be a non-empty string of at most ${MAX_TEXT} characters`);
  }
  if (nonEmpty(raw.id)) {
    if (seen.has(raw.id)) issues.push(`duplicate field id ${raw.id}`);
    seen.add(raw.id);
  }
  if (raw.list !== undefined && raw.list !== true) issues.push(`${path}.list must be true when present`);
  let values;
  if (raw.list === true && raw.values !== undefined) {
    issues.push(`${path}: a list field cannot declare values`);
  } else if (raw.values !== undefined) {
    if (!Array.isArray(raw.values)) {
      issues.push(`${path}.values must be an array`);
    } else {
      const list = [];
      const seenValues = new Set();
      for (const entry of raw.values) {
        if (typeof entry !== 'string' || entry.length === 0) {
          issues.push(`${path}.values must contain non-empty strings`);
          continue;
        }
        if (seenValues.has(entry)) {
          issues.push(`${path}.values has duplicate ${entry}`);
          continue;
        }
        seenValues.add(entry);
        list.push(entry);
      }
      if (list.length === 0) issues.push(`${path}.values must not be empty`);
      values = list;
    }
  } else if (raw.list !== true) {
    issues.push(`${path}.values must be declared unless list is true`);
  }
  if (raw.ordered !== undefined && typeof raw.ordered !== 'boolean') {
    issues.push(`${path}.ordered must be a boolean`);
  }
  if (raw.ordered === true && (values === undefined || values.length < 2)) {
    issues.push(`${path}.ordered requires at least two values`);
  }
  if (raw.direction !== undefined) {
    if (raw.direction !== 'higher-better' && raw.direction !== 'lower-better') {
      issues.push(`${path}.direction must be higher-better or lower-better`);
    } else if (raw.ordered !== true) {
      issues.push(`${path}.direction requires ordered: true`);
    }
  }
  if (raw.na !== undefined && typeof raw.na !== 'boolean') issues.push(`${path}.na must be a boolean`);
  if (!nonEmpty(raw.id)) return undefined;
  return {
    id: raw.id,
    definition: typeof raw.definition === 'string' ? raw.definition : '',
    values,
    ordered: raw.ordered === true,
    direction: raw.direction === 'higher-better' || raw.direction === 'lower-better' ? raw.direction : undefined,
    list: raw.list === true,
    na: raw.na === true,
  };
}

function normalizeField(field) {
  return {
    id: field.id,
    definition: field.definition,
    ...(field.values === undefined ? {} : { values: [...field.values] }),
    ordered: field.ordered === true,
    ...(field.direction === undefined ? {} : { direction: field.direction }),
    list: field.list === true,
    na: field.na === true,
  };
}

function validateUtilities(path, target, raw, issues) {
  if (!isObject(raw)) {
    issues.push(`${path}.utilities must be an object`);
    return;
  }
  const keys = Object.keys(raw);
  if (keys.length === 0) issues.push(`${path}.utilities must declare at least one value`);
  for (const key of keys) {
    if (key.length === 0) issues.push(`${path}.utilities has an empty key`);
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key])) {
      issues.push(`${path}.utilities.${key} must be a finite number`);
    }
    if (target.values !== undefined && !target.values.includes(key)) {
      issues.push(`${path}.utilities has undeclared value ${key} for field ${target.id}`);
    }
  }
}

function validateWhen(path, raw, sheet, issues) {
  if (!isObject(raw)) {
    issues.push(`${path}.when must be an object`);
    return;
  }
  for (const key of Object.keys(raw)) {
    const condition = raw[key];
    const target = sheet.get(key);
    if (target === undefined) {
      issues.push(`${path}.when.${key} is not a declared sheet field`);
      continue;
    }
    if (target.values === undefined) {
      issues.push(`${path}.when.${key} requires an enumerated sheet field`);
      continue;
    }
    if (!Array.isArray(condition) || condition.length === 0) {
      issues.push(`${path}.when.${key} must be a non-empty array of values`);
      continue;
    }
    for (const value of condition) {
      if (typeof value !== 'string' || !target.values.includes(value)) {
        issues.push(`${path}.when.${key} has undeclared value ${String(value)}`);
      }
    }
  }
}

function normalizeEvaluatorProgram(input) {
  const fail = (messages) => {
    throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', `microglia evaluator program is invalid: ${messages.join('; ')}`);
  };
  if (!isObject(input)) fail(['program must be an object']);
  const issues = [];
  if (input.schema !== MICROGLIA_EVALUATOR_PROGRAM_SCHEMA) {
    issues.push(`schema must be ${MICROGLIA_EVALUATOR_PROGRAM_SCHEMA}`);
  }
  if (!nonEmpty(input.id) || input.id.length > MAX_ID) {
    issues.push(`id must be a non-empty string of at most ${MAX_ID} characters`);
  }
  if (!nonEmpty(input.promptVersion) || input.promptVersion.length > 64) {
    issues.push('promptVersion must be a non-empty string of at most 64 characters');
  }
  const seenFieldIds = new Set();
  const sheet = new Map();
  const normalizedSheet = [];
  if (!Array.isArray(input.sheet)) {
    issues.push('sheet must be an array');
  } else {
    input.sheet.forEach((raw, index) => {
      if (isObject(raw) && raw.list === true) issues.push(`sheet[${index}]: a sheet field cannot be a list`);
      const field = validateProgramField(raw, `sheet[${index}]`, issues, seenFieldIds);
      if (field !== undefined) {
        sheet.set(field.id, field);
        normalizedSheet.push(normalizeField(field));
      }
    });
  }
  const fields = new Map();
  const normalizedGroups = [];
  const groupIds = new Set();
  if (!Array.isArray(input.groups)) {
    issues.push('groups must be an array');
  } else {
    input.groups.forEach((rawGroup, index) => {
      const path = `groups[${index}]`;
      if (!isObject(rawGroup)) {
        issues.push(`${path} must be an object`);
        return;
      }
      if (!nonEmpty(rawGroup.id) || rawGroup.id.length > MAX_ID) {
        issues.push(`${path}.id must be a non-empty string of at most ${MAX_ID} characters`);
      } else if (groupIds.has(rawGroup.id)) {
        issues.push(`duplicate group id ${rawGroup.id}`);
      } else {
        groupIds.add(rawGroup.id);
      }
      if (!Array.isArray(rawGroup.fields)) {
        issues.push(`${path}.fields must be an array`);
        return;
      }
      const normalizedFields = [];
      rawGroup.fields.forEach((rawField, fieldIndex) => {
        const field = validateProgramField(rawField, `${path}.fields[${fieldIndex}]`, issues, seenFieldIds);
        if (field !== undefined) {
          fields.set(field.id, field);
          normalizedFields.push(normalizeField(field));
        }
      });
      normalizedGroups.push({ id: typeof rawGroup.id === 'string' ? rawGroup.id : '', fields: normalizedFields });
    });
  }
  const normalizedRules = [];
  const ruleFields = new Set();
  if (!Array.isArray(input.rules)) {
    issues.push('rules must be an array');
  } else {
    input.rules.forEach((raw, index) => {
      const path = `rules[${index}]`;
      if (!isObject(raw)) {
        issues.push(`${path} must be an object`);
        return;
      }
      if (!nonEmpty(raw.field)) {
        issues.push(`${path}.field must be a non-empty string`);
        return;
      }
      if (ruleFields.has(raw.field)) issues.push(`duplicate rule for field ${raw.field}`);
      ruleFields.add(raw.field);
      const target = fields.get(raw.field);
      if (target === undefined) {
        issues.push(`${path}.field ${raw.field} is not a declared field`);
      } else {
        validateUtilities(path, target, raw.utilities, issues);
      }
      if (raw.when !== undefined) validateWhen(path, raw.when, sheet, issues);
      if (raw.tier !== undefined && raw.tier !== 'decisive' && raw.tier !== 'additive') {
        issues.push(`${path}.tier must be decisive or additive`);
      }
      if (isObject(raw.utilities)) {
        const utilities = {};
        for (const key of Object.keys(raw.utilities).sort()) utilities[key] = raw.utilities[key];
        const when = {};
        if (isObject(raw.when)) {
          for (const key of Object.keys(raw.when).sort()) {
            when[key] = Array.isArray(raw.when[key]) ? [...raw.when[key]] : raw.when[key];
          }
        }
        normalizedRules.push({
          field: raw.field,
          utilities,
          ...(raw.when === undefined ? {} : { when }),
          tier: raw.tier ?? 'additive',
        });
      }
    });
  }
  const liveIds = new Set([...sheet.keys(), ...fields.keys(), ...ruleFields]);
  const normalizedRetired = [];
  if (!Array.isArray(input.retired)) {
    issues.push('retired must be an array');
  } else {
    const retiredIds = new Set();
    input.retired.forEach((raw, index) => {
      const path = `retired[${index}]`;
      if (!isObject(raw)) {
        issues.push(`${path} must be an object`);
        return;
      }
      if (!nonEmpty(raw.id) || raw.id.length > MAX_ID) {
        issues.push(`${path}.id must be a non-empty string of at most ${MAX_ID} characters`);
      } else {
        if (retiredIds.has(raw.id)) issues.push(`duplicate retired id ${raw.id}`);
        retiredIds.add(raw.id);
        if (liveIds.has(raw.id)) issues.push(`retired id ${raw.id} is still live`);
      }
      if (raw.kind !== 'field' && raw.kind !== 'rule') {
        issues.push(`${path}.kind must be field or rule`);
      }
      if (typeof raw.reason !== 'string' || raw.reason.trim() === '' || raw.reason.length > MAX_TEXT) {
        issues.push(`${path}.reason must be a non-empty string of at most ${MAX_TEXT} characters`);
      }
      normalizedRetired.push({ id: raw.id, kind: raw.kind, reason: raw.reason });
    });
  }
  if (issues.length > 0) fail(issues);
  normalizedRetired.sort((left, right) => left.id.localeCompare(right.id));
  const program = {
    schema: input.schema,
    id: input.id,
    promptVersion: input.promptVersion,
    sheet: normalizedSheet,
    groups: normalizedGroups,
    rules: normalizedRules,
    retired: normalizedRetired,
  };
  return { program, digest: microgliaContentKey(program) };
}

/** Canonical microglia content key of a validated evaluator program. */
export function evaluatorProgramDigest(program) {
  return normalizeEvaluatorProgram(program).digest;
}

// ── deterministic scoring matching microglia's evaluator semantics ────────

function scoreResultError(code, detail) {
  return { ok: false, code, detail };
}

function checkCandidateSheet(candidate, raw, sheet) {
  if (!isObject(raw)) return `candidate ${candidate} sheet must be an object`;
  for (const key of Object.keys(raw)) {
    const field = sheet.get(key);
    if (field === undefined) return `candidate ${candidate} has an undeclared sheet field ${key}`;
    if (typeof raw[key] !== 'string') return `candidate ${candidate} sheet field ${key} must be a string`;
    if (!field.values.includes(raw[key])) {
      return `candidate ${candidate} sheet field ${key} value ${raw[key]} is not declared`;
    }
  }
  return null;
}

function checkObservationValue(candidate, field, value) {
  if (value === null) {
    return field.na === true ? null : `candidate ${candidate} field ${field.id} does not allow null`;
  }
  if (field.list) {
    if (!Array.isArray(value)) return `candidate ${candidate} field ${field.id} expects a list of strings`;
    for (const item of value) {
      if (typeof item !== 'string') return `candidate ${candidate} field ${field.id} expects a list of strings`;
    }
    return null;
  }
  if (typeof value !== 'string') return `candidate ${candidate} field ${field.id} expects a single value`;
  if (field.values !== undefined && !field.values.includes(value)) {
    return `candidate ${candidate} field ${field.id} value ${value} is not declared`;
  }
  return null;
}

function ruleApplies(rule, sheetValues) {
  if (rule.when === undefined) return true;
  for (const key of Object.keys(rule.when)) {
    const actual = sheetValues[key];
    if (actual === undefined || !rule.when[key].includes(actual)) return false;
  }
  return true;
}

function contributionOf(rule, value, list) {
  if (value === null) return 0;
  if (list) {
    const seen = new Set();
    let total = 0;
    for (const item of value) {
      if (seen.has(item)) continue;
      seen.add(item);
      total += rule.utilities[item] ?? 0;
    }
    return total;
  }
  return rule.utilities[value] ?? 0;
}

function scoreOneCandidate(raw, program, sheetFields, groupFields) {
  if (!isObject(raw)) return 'candidate observation must be an object';
  const candidate = raw.candidate;
  if (typeof candidate !== 'string' || candidate.length === 0) return 'candidate must be a non-empty string';
  const sheetError = checkCandidateSheet(candidate, raw.sheet, sheetFields);
  if (sheetError !== null) return sheetError;
  if (!Array.isArray(raw.observations)) return `candidate ${candidate} observations must be an array`;
  const supplied = new Map();
  for (const entry of raw.observations) {
    if (!isObject(entry)) return `candidate ${candidate} observation must be an object`;
    const fieldName = entry.field;
    if (typeof fieldName !== 'string' || fieldName.length === 0) {
      return `candidate ${candidate} observation field must be a non-empty string`;
    }
    const field = groupFields.get(fieldName);
    if (field === undefined) return `candidate ${candidate} observes an undeclared field ${fieldName}`;
    if (supplied.has(fieldName)) return `candidate ${candidate} observes ${fieldName} twice`;
    const valueError = checkObservationValue(candidate, field, entry.value);
    if (valueError !== null) return valueError;
    supplied.set(fieldName, entry.value);
  }
  const missing = [];
  for (const name of groupFields.keys()) {
    const value = supplied.get(name);
    if (value === undefined || value === null) missing.push(name);
  }
  let decisive = 0;
  let additive = 0;
  const byRule = [];
  for (const rule of program.rules) {
    if (!ruleApplies(rule, raw.sheet)) continue;
    const field = groupFields.get(rule.field);
    const value = supplied.get(rule.field) ?? null;
    const tier = rule.tier ?? 'additive';
    const base = contributionOf(rule, value, field.list === true);
    const contribution = tier === 'decisive' ? base * DECISIVE_MULTIPLIER : base;
    if (tier === 'decisive') decisive += contribution;
    else additive += contribution;
    byRule.push({ field: rule.field, value, contribution, tier });
  }
  return {
    candidate,
    total: decisive + additive,
    decisive,
    additive,
    byRule,
    missing,
  };
}

/**
 * Score candidate observations against a declarative evaluator program.
 * Invalid programs and malformed observations return a typed error result;
 * a zero-rule program is valid and reports `scoring: false`.
 */
export function scoreEvaluatorProgram(program, observations) {
  let normalized;
  try {
    normalized = normalizeEvaluatorProgram(program).program;
  } catch (error) {
    return scoreResultError('E_EVALUATOR_PROGRAM', error.message);
  }
  return scoreNormalizedProgram(normalized, observations);
}

function scoreNormalizedProgram(normalized, observations) {
  if (!Array.isArray(observations)) return scoreResultError('E_EVALUATOR_INPUT', 'observation must be an array');
  const sheetFields = new Map(normalized.sheet.map((field) => [field.id, field]));
  const groupFields = new Map();
  for (const group of normalized.groups) {
    for (const field of group.fields) groupFields.set(field.id, field);
  }
  const seenCandidates = new Set();
  const scores = [];
  for (const raw of observations) {
    const scored = scoreOneCandidate(raw, normalized, sheetFields, groupFields);
    if (typeof scored === 'string') return scoreResultError('E_EVALUATOR_INPUT', scored);
    if (seenCandidates.has(scored.candidate)) {
      return scoreResultError('E_EVALUATOR_INPUT', `duplicate candidate ${scored.candidate}`);
    }
    seenCandidates.add(scored.candidate);
    scores.push(scored);
  }
  return { ok: true, scoring: normalized.rules.length > 0, scores };
}

/** Compare scored candidates: highest total wins; a gap within tolerance ties. */
export function compareScoredCandidates(scores, tieTolerance = 0) {
  if (typeof tieTolerance !== 'number' || !Number.isFinite(tieTolerance) || tieTolerance < 0) {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'tieTolerance must be a finite number >= 0');
  }
  if (scores.length === 0) return { winner: null, margin: 0, tie: true };
  const sorted = [...scores].sort((left, right) => right.total - left.total);
  const top = sorted[0];
  if (sorted.length === 1) return { winner: top.candidate, margin: 0, tie: false };
  const margin = top.total - sorted[1].total;
  if (margin <= tieTolerance) return { winner: null, margin, tie: true };
  return { winner: top.candidate, margin, tie: false };
}

function renderProgramPrompt(program) {
  return [
    'You are an evaluator observing a reference output and a candidate output for one task.',
    'Fill in the declarative evaluator program below for BOTH sides. Do not pick a winner yourself and do not add commentary.',
    '',
    `Evaluator program: ${JSON.stringify(program)}`,
    '',
    'Reply with one JSON object only, using exactly this shape:',
    '{"reference":{"sheet":{},"observations":[{"field":"...","value":...}]},"candidate":{"sheet":{},"observations":[{"field":"...","value":...}]}}',
    'Every observation field must be one of the declared group fields, every sheet value must come from its declared sheet field,',
    'and every observation value must be one of the declared values, a string list for list fields, or null when the field allows null.',
  ].join('\n');
}

/** Deterministic observation-extraction prompt for a validated program. */
export function evaluatorProgramPrompt(program) {
  return renderProgramPrompt(normalizeEvaluatorProgram(program).program);
}

function parseJsonObject(content) {
  if (typeof content !== 'string') return null;
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(content.slice(start, end + 1));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseObservation(raw, candidate) {
  if (!isObject(raw) || !isObject(raw.sheet) || !Array.isArray(raw.observations)) return null;
  return { candidate, sheet: raw.sheet, observations: raw.observations };
}

function evidenceFrom(observation) {
  const evidence = [];
  for (const entry of observation.observations) {
    if (isObject(entry) && typeof entry.field === 'string') {
      evidence.push({ field: entry.field, value: entry.value });
    }
  }
  return evidence;
}

/**
 * Build a JudgePort from a `microglia.evaluator-program/1` program. The host
 * model only extracts observations for the reference and the candidate; the
 * program's rules score those observations deterministically in this adapter.
 * `options.expectedDigest` pins the program's content key, and invalid model
 * replies become `unresolved` instead of a guessed binary verdict.
 */
export function judgePortFromMicrogliaProgram(program, options = {}) {
  if (!isObject(options)) {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'adapter options must be an object');
  }
  const { program: normalized, digest: programDigest } = normalizeEvaluatorProgram(program);
  if (options.expectedDigest !== undefined && options.expectedDigest !== programDigest) {
    throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'evaluator program digest mismatch');
  }
  const chat = options.chat;
  if (!isObject(chat) || typeof chat.chat !== 'function') {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'adapter needs a chat port');
  }
  const promptVersion = options.promptVersion === undefined ? normalized.promptVersion : options.promptVersion;
  if (!nonEmpty(promptVersion)) {
    throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'promptVersion must be a non-empty string');
  }
  if (options.calibration !== undefined && !isObject(options.calibration)) {
    throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'calibration must be an object');
  }
  const tieTolerance = options.tieTolerance === undefined ? 0 : options.tieTolerance;
  if (typeof tieTolerance !== 'number' || !Number.isFinite(tieTolerance) || tieTolerance < 0) {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'tieTolerance must be a finite number >= 0');
  }
  const prompt = renderProgramPrompt(normalized);
  const descriptor = {
    schema: JUDGE_PORT_VERSION,
    id: normalized.id,
    promptVersion,
    promptTemplateHash: sha256(prompt),
    modes: ['path', 'answer'],
    outputs: [...JUDGE_PORT_VERDICTS],
  };
  const digest = sha256(descriptor);
  const judge = Object.freeze({
    id: normalized.id,
    digest,
    promptVersion,
    programSchema: MICROGLIA_EVALUATOR_PROGRAM_SCHEMA,
    programDigest,
    ...(options.calibration === undefined ? {} : { calibration: Object.freeze({ ...options.calibration }) }),
  });
  const port = {
    id: descriptor.id,
    promptVersion,
    promptTemplateHash: descriptor.promptTemplateHash,
    modes: Object.freeze([...descriptor.modes]),
    outputs: Object.freeze([...descriptor.outputs]),
    digest,
    async decide(task, prediction, context = {}) {
      if (!isObject(context)) {
        throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'judge context must be an object');
      }
      const mode = context.mode === undefined ? 'path' : context.mode;
      if (mode !== 'path' && mode !== 'answer') {
        throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', `judge mode ${String(context.mode)} is not path or answer`);
      }
      if (!isObject(task) || !nonEmpty(task.instruction)) {
        throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'evaluator task needs a non-empty instruction');
      }
      const originalReference = mode === 'answer'
        ? (task.answer === undefined ? null : task.answer)
        : (task.solution === undefined ? null : task.solution);
      const swapped = context.swap === true;
      const payload = {
        instruction: task.instruction,
        mode,
        reference: swapped ? prediction : originalReference,
        candidate: swapped ? originalReference : prediction,
      };
      const response = await chat.chat([
        { role: 'system', content: prompt },
        { role: 'user', content: JSON.stringify(payload) },
      ]);
      const unresolved = (reason) => Object.freeze({ verdict: 'unresolved', correct: null, reason, judge });
      const parsed = parseJsonObject(response?.content);
      if (parsed === null) return unresolved('invalid evaluator reply');
      const referenceObservation = parseObservation(parsed.reference, 'reference');
      const candidateObservation = parseObservation(parsed.candidate, 'candidate');
      if (referenceObservation === null || candidateObservation === null) {
        return unresolved('evaluator reply needs reference and candidate observations');
      }
      const scored = scoreNormalizedProgram(normalized, [referenceObservation, candidateObservation]);
      if (!scored.ok || !scored.scoring) {
        return unresolved('evaluator observations invalid');
      }
      const referenceTotal = scored.scores[0].total;
      const candidateTotal = scored.scores[1].total;
      const predictionTotal = swapped ? referenceTotal : candidateTotal;
      const goldTotal = swapped ? candidateTotal : referenceTotal;
      const correct = predictionTotal >= goldTotal - tieTolerance;
      const reason = `program ${normalized.id}: candidate ${predictionTotal} vs reference ${goldTotal}`;
      const predictionObservation = swapped ? referenceObservation : candidateObservation;
      const decision = {
        verdict: correct ? 'correct' : 'incorrect',
        correct,
        reason,
        evidence: evidenceFrom(predictionObservation),
        judge,
      };
      return Object.freeze(decision);
    },
  };
  return Object.freeze(port);
}

// ── operon.skill-preference/1 -> microglia.preference-pair/1 bridge ───────

/**
 * Resolve a digest-only skill preference record into a microglia preference
 * pair. The host owns the content resolvers; neither the record nor this
 * module stores text alongside digests. The pair identity is recomputed with
 * microglia's own content key over the resolved content.
 */
export function preferencePairFromSkillPreference(record, options = {}) {
  if (!isObject(options) || typeof options.resolveTask !== 'function' || typeof options.resolveSkill !== 'function') {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'preference bridge needs resolveTask and resolveSkill functions');
  }
  if (!isObject(record) || record.schema !== SKILL_PREFERENCE_SCHEMA) {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', `preference record needs schema ${SKILL_PREFERENCE_SCHEMA}`);
  }
  if (typeof record.pairId !== 'string' || !/^[0-9a-f]{64}$/.test(record.pairId)) {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'preference record pairId must be a 64-hex digest');
  }
  if (!nonEmpty(record.taskDigest)) {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'preference record taskDigest must be a non-empty string');
  }
  for (const key of ['aDigest', 'bDigest']) {
    if (typeof record[key] !== 'string' || !/^[0-9a-f]{64}$/.test(record[key])) {
      throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', `preference record ${key} must be a 64-hex digest`);
    }
  }
  if (!PREFERENCE_OUTCOMES.includes(record.outcome)) {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'preference record outcome must be a, b, tie or abstain');
  }
  let criterion;
  if (record.criterion !== undefined) {
    if (typeof record.criterion !== 'string') {
      throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'preference record criterion must be a string');
    }
    const cleaned = record.criterion.trim();
    if (cleaned.length > MAX_CRITERION) {
      throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', `criterion must be at most ${MAX_CRITERION} characters`);
    }
    if (cleaned.length > 0) criterion = cleaned;
  }
  const task = options.resolveTask(record.taskDigest);
  const a = options.resolveSkill(record.aDigest);
  const b = options.resolveSkill(record.bDigest);
  if (typeof task !== 'string' || task.trim() === '' || task.length > MAX_TASK) {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', `resolved task must be a non-empty string of at most ${MAX_TASK} characters`);
  }
  for (const [label, value] of [['a', a], ['b', b]]) {
    if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_ID) {
      throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', `resolved skill ${label} must be a non-empty string of at most ${MAX_ID} characters`);
    }
  }
  if (a === b) {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'a preference pair needs two distinct candidates');
  }
  let group;
  if (options.group !== undefined) {
    if (typeof options.group !== 'string' || options.group.trim() === '' || options.group.length > 64) {
      throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'group must be a non-empty string of at most 64 characters');
    }
    group = options.group;
  }
  const pairId = microgliaContentKey(criterion === undefined ? [task, a, b] : [task, a, b, criterion]);
  return Object.freeze({
    schema: MICROGLIA_PREFERENCE_PAIR_SCHEMA,
    pairId,
    task,
    a,
    b,
    outcome: record.outcome,
    ...(criterion === undefined ? {} : { criterion }),
    ...(group === undefined ? {} : { group }),
  });
}

function parseEvaluatorReply(content) {
  if (typeof content !== 'string') return null;
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!isObject(parsed) || typeof parsed.verdict !== 'string') return null;
  const verdict = parsed.verdict.trim().toLowerCase();
  if (!JUDGE_PORT_VERDICTS.includes(verdict)) return null;
  return { raw: parsed, verdict };
}

function mapDecision(parsed, judge) {
  const verdict = parsed.verdict;
  const correct = verdict === 'correct' ? true : verdict === 'incorrect' ? false : null;
  const reason = typeof parsed.raw.reason === 'string' ? parsed.raw.reason : '';
  const decision = { verdict, correct, reason, judge };
  const score = parsed.raw.score;
  if (typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1) {
    decision.score = score;
  }
  if (Array.isArray(parsed.raw.evidence)) decision.evidence = parsed.raw.evidence;
  return Object.freeze(decision);
}

/**
 * Build a JudgePort from a digest-verified evaluator artifact. The host owns
 * `chat`; `options` may override `promptVersion` and attach `calibration`
 * metadata to each decision's judge record.
 */
export function judgePortFromEvaluatorArtifact(artifact, options = {}) {
  if (!isObject(options)) {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'adapter options must be an object');
  }
  if (!isObject(artifact) || artifact.schema !== EVALUATOR_ARTIFACT_SCHEMA
    || !nonEmpty(artifact.id) || !nonEmpty(artifact.version) || !nonEmpty(artifact.promptTemplate)) {
    throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'evaluator artifact needs schema, id, version and promptTemplate');
  }
  if (artifact.digest !== evaluatorArtifactDigest(artifact)) {
    throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'evaluator artifact digest mismatch');
  }
  const chat = options.chat;
  if (!isObject(chat) || typeof chat.chat !== 'function') {
    throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'adapter needs a chat port');
  }
  const promptVersion = options.promptVersion === undefined ? artifact.version : options.promptVersion;
  if (!nonEmpty(promptVersion)) {
    throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'promptVersion must be a non-empty string');
  }
  if (options.calibration !== undefined && !isObject(options.calibration)) {
    throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'calibration must be an object');
  }
  const descriptor = {
    schema: JUDGE_PORT_VERSION,
    id: artifact.id,
    promptVersion,
    promptTemplateHash: sha256(artifact.promptTemplate),
    modes: ['path', 'answer'],
    outputs: [...JUDGE_PORT_VERDICTS],
  };
  const digest = sha256(descriptor);
  const judge = Object.freeze({
    id: artifact.id,
    digest,
    promptVersion,
    ...(options.calibration === undefined ? {} : { calibration: Object.freeze({ ...options.calibration }) }),
  });
  const port = {
    id: descriptor.id,
    promptVersion,
    promptTemplateHash: descriptor.promptTemplateHash,
    modes: Object.freeze([...descriptor.modes]),
    outputs: Object.freeze([...descriptor.outputs]),
    digest,
    async decide(task, prediction, context = {}) {
      if (!isObject(context)) {
        throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', 'judge context must be an object');
      }
      const mode = context.mode === undefined ? 'path' : context.mode;
      if (mode !== 'path' && mode !== 'answer') {
        throw new EvaluatorAdapterError('E_HOST_ADAPTER_INPUT', `judge mode ${String(context.mode)} is not path or answer`);
      }
      if (!isObject(task) || !nonEmpty(task.instruction)) {
        throw new EvaluatorAdapterError('E_JUDGE_PORT_INVALID', 'evaluator task needs a non-empty instruction');
      }
      const reference = mode === 'answer' ? (task.answer === undefined ? null : task.answer) : task.solution;
      const swapped = context.swap === true;
      const payload = {
        instruction: task.instruction,
        mode,
        reference: swapped ? prediction : (reference === undefined ? null : reference),
        candidate: swapped ? (reference === undefined ? null : reference) : prediction,
      };
      const response = await chat.chat([
        { role: 'system', content: artifact.promptTemplate },
        { role: 'user', content: JSON.stringify(payload) },
      ]);
      const parsed = parseEvaluatorReply(response?.content);
      if (parsed === null) {
        return Object.freeze({ verdict: 'unresolved', correct: null, reason: 'invalid evaluator reply', judge });
      }
      return mapDecision(parsed, judge);
    },
  };
  return Object.freeze(port);
}
