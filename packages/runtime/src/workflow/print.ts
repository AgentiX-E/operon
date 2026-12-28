// Deterministic pretty printer for validated workflow definitions.
//
// Object keys are sorted and indentation is fixed, so two structurally equal
// documents print byte-identically regardless of insertion order. The output
// is valid JSON and round-trips through validation and compilation unchanged.

import { validateDefinition } from './definition.js';
import { WorkflowError } from './errors.js';
import { canonical } from './hash.js';

function render(value: unknown, depth: number): string {
  if (value === null || typeof value !== 'object') return canonical(value);
  const pad = '  '.repeat(depth);
  const childPad = '  '.repeat(depth + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((item) => `${childPad}${render(item, depth + 1)}`);
    return `[\n${items.join(',\n')}\n${pad}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length === 0) return '{}';
  const entries = keys.map((key) => `${childPad}${JSON.stringify(key)}: ${render(record[key], depth + 1)}`);
  return `{\n${entries.join(',\n')}\n${pad}}`;
}

export function printDefinition(definition: unknown): string {
  const checked = validateDefinition(definition);
  if (!checked.ok) {
    const first = checked.errors[0]!;
    throw new WorkflowError(first.code, `${first.path}: ${first.message}`, {
      errors: checked.errors,
      path: first.path,
    });
  }
  return `${render(definition, 0)}\n`;
}
