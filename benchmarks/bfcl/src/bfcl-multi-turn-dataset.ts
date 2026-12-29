// Official BFCL v4 multi-turn dataset loader.
//
// Reads the raw pinned JSONL files of the official BFCL v4 multi-turn release
// (category files at the root, possible answers under `possible_answer/`, tool
// documents under `multi_turn_func_doc/`) and resolves every entry into the
// `BfclMultiTurnRunItem` shape `runBfclMultiTurnArm` consumes. The tool list is
// built from `involved_classes` through the pinned function documents and
// holdout tools from `missed_function` are moved out until their turn, exactly
// like upstream `populate_test_cases_with_predefined_functions`. Row counts,
// answer counts, document counts and id prefixes are checked against the
// pinned release so a drifted snapshot is refused before any model call.

import fs from 'node:fs';
import path from 'node:path';
import { BFCL_MULTI_TURN_CATEGORIES } from './bfcl-multi-turn.js';
import { parsePyJsonLines } from './py-runtime.js';
import type { BfclMultiTurnCategory, BfclMultiTurnRunItem } from './types.js';

export const BFCL_MULTI_TURN_DATASET_FILES: Readonly<Record<BfclMultiTurnCategory, { file: string; count: number }>> =
  Object.freeze({
    multi_turn_base: { file: 'BFCL_v4_multi_turn_base.json', count: 200 },
    multi_turn_long_context: { file: 'BFCL_v4_multi_turn_long_context.json', count: 200 },
    multi_turn_miss_func: { file: 'BFCL_v4_multi_turn_miss_func.json', count: 200 },
    multi_turn_miss_param: { file: 'BFCL_v4_multi_turn_miss_param.json', count: 200 },
  });

export const BFCL_MULTI_TURN_FUNCTION_DOCS: Readonly<Record<string, { file: string; count: number }>> = Object.freeze({
  GorillaFileSystem: { file: 'gorilla_file_system.json', count: 18 },
  MathAPI: { file: 'math_api.json', count: 17 },
  MessageAPI: { file: 'message_api.json', count: 10 },
  TwitterAPI: { file: 'posting_api.json', count: 14 },
  TicketAPI: { file: 'ticket_api.json', count: 9 },
  TradingBot: { file: 'trading_bot.json', count: 20 },
  TravelAPI: { file: 'travel_booking.json', count: 18 },
  VehicleControlAPI: { file: 'vehicle_control.json', count: 22 },
});

export interface BfclMultiTurnDataset {
  readonly items: readonly BfclMultiTurnRunItem[];
  readonly counts: Readonly<Record<BfclMultiTurnCategory, number>>;
  readonly functionDocs: Readonly<Record<string, number>>;
}

// The pinned JSONL files are parsed with Python JSON typing (`parsePyJsonLines`)
// so a float literal such as `30.0` stays a `PyFloat` instead of collapsing to
// the JS number `30`. Upstream `json.loads` keeps that distinction, and the
// API executors print scenario floats back with a `.0` suffix
// (`{"fuelLevel": 30.0}`), which the model sees as tool output and which the
// response checker compares as exact strings.
function readJsonLines(file: string): unknown[] {
  return parsePyJsonLines(fs.readFileSync(file, 'utf8'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function loadFunctionDocs(root: string): {
  docs: Record<string, unknown[]>;
  counts: Record<string, number>;
} {
  const docs: Record<string, unknown[]> = {};
  const counts: Record<string, number> = {};
  for (const [className, spec] of Object.entries(BFCL_MULTI_TURN_FUNCTION_DOCS)) {
    const rows = readJsonLines(path.join(root, 'multi_turn_func_doc', spec.file));
    if (rows.length !== spec.count) {
      throw new Error(`${spec.file}: expected ${spec.count} function docs, got ${rows.length}`);
    }
    for (const row of rows) {
      if (!isRecord(row) || typeof row.name !== 'string' || row.name === '') {
        throw new Error(`${spec.file}: function doc without a name`);
      }
    }
    docs[className] = rows;
    counts[className] = rows.length;
  }
  return { docs, counts };
}

function loadCategory(
  root: string,
  category: BfclMultiTurnCategory,
  docs: Record<string, unknown[]>,
): BfclMultiTurnRunItem[] {
  const spec = BFCL_MULTI_TURN_DATASET_FILES[category];
  const rows = readJsonLines(path.join(root, spec.file));
  if (rows.length !== spec.count) {
    throw new Error(`${category}: expected ${spec.count} rows, got ${rows.length}`);
  }
  const answerRows = readJsonLines(path.join(root, 'possible_answer', spec.file));
  if (answerRows.length !== spec.count) {
    throw new Error(`${category}: expected ${spec.count} answers, got ${answerRows.length}`);
  }
  const answers = new Map<string, unknown>();
  for (const row of answerRows) {
    if (!isRecord(row) || !Array.isArray(row.ground_truth) || typeof row.id !== 'string') {
      throw new Error(`${category}: answer row must carry an id and a ground_truth array`);
    }
    answers.set(row.id, row.ground_truth);
  }
  return rows.map((row) => {
    if (!isRecord(row)) throw new Error(`${category}: dataset row must be an object`);
    if (typeof row.id !== 'string' || !row.id.startsWith(`${category}_`)) {
      throw new Error(`${category}: row id ${String(row.id)} does not belong to the category`);
    }
    if (!Array.isArray(row.question) || row.question.length === 0) {
      throw new Error(`${category}:${row.id}: question has no turn list`);
    }
    if (!Array.isArray(row.involved_classes) || row.involved_classes.length === 0) {
      throw new Error(`${category}:${row.id}: involved_classes is missing`);
    }
    const functions: unknown[] = [];
    for (const className of row.involved_classes) {
      if (typeof className !== 'string' || docs[className] === undefined) {
        throw new Error(`${category}:${row.id}: unknown class ${String(className)}`);
      }
      functions.push(...docs[className]);
    }
    let missedFunction: Record<string, unknown[]> | undefined;
    if (row.missed_function !== undefined) {
      if (!isRecord(row.missed_function)) {
        throw new Error(`${category}:${row.id}: missed_function must be an object`);
      }
      missedFunction = {};
      for (const [turn, names] of Object.entries(row.missed_function)) {
        if (!Array.isArray(names)) {
          throw new Error(`${category}:${row.id}: missed_function turn ${turn} must be an array`);
        }
        const holdout: unknown[] = [];
        for (const name of names) {
          const index = functions.findIndex((doc) => isRecord(doc) && doc.name === name);
          if (index === -1) {
            throw new Error(`${category}:${row.id}: holdout function ${String(name)} is not in the tool list`);
          }
          const [doc] = functions.splice(index, 1);
          holdout.push(doc);
        }
        missedFunction[turn] = holdout;
      }
    }
    const groundTruth = answers.get(row.id);
    if (!Array.isArray(groundTruth) || groundTruth.length !== row.question.length) {
      const found = Array.isArray(groundTruth) ? groundTruth.length : 0;
      throw new Error(`${category}:${row.id}: ground truth has ${found} turns for ${row.question.length} question turns`);
    }
    const item: Record<string, unknown> = {
      id: row.id,
      category,
      question: row.question,
      involvedClasses: row.involved_classes,
      initialConfig: isRecord(row.initial_config) ? row.initial_config : {},
      functions,
      groundTruth,
    };
    if (missedFunction !== undefined) item.missedFunction = missedFunction;
    return item as unknown as BfclMultiTurnRunItem;
  });
}

/**
 * Load the pinned BFCL v4 multi-turn dataset from `root`.
 *
 * All four categories are read in the canonical `BFCL_MULTI_TURN_CATEGORIES`
 * order; the returned `counts` and `functionDocs` echo what the embedded
 * checks accepted. Any count, id-prefix, answer or holdout drift throws.
 */
export function loadBfclMultiTurnDataset(root: string): BfclMultiTurnDataset {
  const { docs, counts: functionDocs } = loadFunctionDocs(root);
  const items: BfclMultiTurnRunItem[] = [];
  const counts = {} as Record<BfclMultiTurnCategory, number>;
  for (const category of BFCL_MULTI_TURN_CATEGORIES) {
    const rows = loadCategory(root, category, docs);
    counts[category] = rows.length;
    items.push(...rows);
  }
  return Object.freeze({ items, counts: Object.freeze(counts), functionDocs: Object.freeze(functionDocs) });
}
