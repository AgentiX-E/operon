// The host's decision authority: where the gateway records what the PDP said.
//
// The boundary carries only an `evaluationId`; the dispatcher reloads the
// record from here and re-checks effect, action and actor scope. This store
// keeps the decisions on disk so a dispatcher in a restarted process resolves
// the same ids instead of treating every reference as fabricated.

import { existsSync, readFileSync } from 'node:fs';
import { HOST_ERRORS, fail } from './errors.js';
import { writeAtomicJson } from './atomic.js';

export const DECISION_FILE_VERSION = 1;

export interface HostDecision {
  evaluationId: string;
  effect: string;
  [key: string]: unknown;
}

export interface FileDecisionStore {
  put(decision: unknown): Readonly<HostDecision>;
  get(evaluationId: unknown): Readonly<HostDecision> | null;
}

interface DecisionFile {
  version: number;
  decisions: Record<string, HostDecision>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function loadFile(file: string): DecisionFile {
  if (!existsSync(file)) return { version: DECISION_FILE_VERSION, decisions: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail(HOST_ERRORS.DECISION_STORE, 'the decision store file is not valid JSON', { file });
  }
  if (!isPlainObject(parsed) || parsed.version !== DECISION_FILE_VERSION || !isPlainObject(parsed.decisions)) {
    fail(HOST_ERRORS.DECISION_STORE, 'the decision store file has an unknown shape', { file });
  }
  for (const [id, decision] of Object.entries(parsed.decisions)) {
    if (!isPlainObject(decision) || decision.evaluationId !== id || !nonEmpty(decision.effect)) {
      fail(HOST_ERRORS.DECISION_STORE, 'the decision store file carries a malformed record', { file, id });
    }
  }
  return parsed as unknown as DecisionFile;
}

export function createFileDecisionStore(options: { file?: unknown } = {}): FileDecisionStore {
  const { file } = options;
  if (!nonEmpty(file)) fail(HOST_ERRORS.INPUT, 'a decision store needs a file path');
  const filePath = file as string;
  const data = loadFile(filePath);

  /** Record a decision by its evaluationId (the gateway's `decisions.put` port). */
  function put(decision: unknown): Readonly<HostDecision> {
    if (!isPlainObject(decision) || !nonEmpty(decision.evaluationId) || !nonEmpty(decision.effect)) {
      fail(HOST_ERRORS.INPUT, 'a decision carries an evaluationId and an effect');
    }
    const record = decision as HostDecision;
    data.decisions[record.evaluationId] = copy(record);
    writeAtomicJson(filePath, data);
    return Object.freeze(copy(record));
  }

  /** Reload a decision by id (the dispatcher's `decisions.get` port). */
  function get(evaluationId: unknown): Readonly<HostDecision> | null {
    if (!nonEmpty(evaluationId)) return null;
    const stored = data.decisions[evaluationId];
    return stored === undefined ? null : Object.freeze(copy(stored));
  }

  return Object.freeze({ put, get });
}
