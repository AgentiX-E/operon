// A deliberately tiny expression language.
//
// Path reads, literals, equality, comparison, boolean composition, length,
// addition and coalesce. Anything else is rejected at evaluation time with a
// named fault: an expression language that can do everything is one whose
// determinism nobody can prove.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { getOwn, setOwn } from './own.js';

const PATH = /^\$(\.[A-Za-z_][\w-]*|\[\d+\])*$/;

function fail(message: string, path: string): never {
  throw new WorkflowError(WORKFLOW_ERRORS.EXPRESSION_FAILED, message, { path });
}

export function evaluate(expr: unknown, ctx: Record<string, unknown>, path = ''): unknown {
  if (typeof expr !== 'string') return expr;
  let text = expr.trim();
  const wrapped = /^\$\{([\s\S]*)\}$/.exec(text);
  if (wrapped) text = wrapped[1]!.trim();
  if (text.startsWith('.')) text = `$${text}`;
  const isExpression = wrapped !== null || text.startsWith('$') || /^[a-z]+\(.*\)$/.test(text);
  if (!isExpression) {
    if (text === 'true') return true;
    if (text === 'false') return false;
    if (text === 'null') return null;
    if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
    return expr;
  }

  const call = /^([a-z]+)\((.*)\)$/.exec(text);
  if (call) {
    const name = call[1]!;
    const args = call[2]!;
    const parts = splitArgs(args).map((a) => evaluateArg(a, ctx, path));
    switch (name) {
      case 'eq': return deepEqual(parts[0], parts[1]);
      case 'ne': return !deepEqual(parts[0], parts[1]);
      case 'lt': return compare('<', parts[0], parts[1]);
      case 'gt': return compare('>', parts[0], parts[1]);
      case 'and': return parts.every(Boolean);
      case 'or': return parts.some(Boolean);
      case 'not': return !parts[0];
      case 'len': {
        const value = parts[0];
        return Array.isArray(value) || typeof value === 'string' ? value.length : 0;
      }
      case 'add': return parts.reduce<unknown>((a, b) => addValues(a, b), 0);
      case 'coalesce': {
        const present = parts.find((p) => p !== null && p !== undefined);
        return present ?? null;
      }
      default: return fail(`unknown function ${name}`, path);
    }
  }

  if (!text.startsWith('$')) {
    if (text === 'null' || text === 'empty') return null;
    return fail(`unsupported expression: ${text}`, path);
  }
  if (!PATH.test(text)) return fail(`unsupported expression: ${text}`, path);
  return readPath(text, ctx, path);
}


// Static roots of every `$` path in an expression. Compilation uses this to
// refuse a wrong root (for example `${ .query }` instead of `${ .input.query }`)
// before a run exists; evaluation keeps the same normalization rules.
export function expressionRoots(expr: unknown): string[] {
  if (typeof expr !== 'string') return [];
  let text = expr.trim();
  const wrapped = /^\$\{([\s\S]*)\}$/.exec(text);
  if (wrapped) text = wrapped[1]!.trim();
  if (text.startsWith('.')) text = `$${text}`;
  const isExpression = wrapped !== null || text.startsWith('$') || /^[a-z]+\(.*\)$/.test(text);
  if (!isExpression) return [];
  const roots: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== ch) i += 1;
      i += 1;
      continue;
    }
    if (ch === '$' || ch === '.') {
      const match = (ch === '$'
        ? /^\$((?:\.[A-Za-z_][\w-]*|\[\d+\])*)/.exec(text.slice(i))
        : /^((?:\.[A-Za-z_][\w-]*|\[\d+\])+)/.exec(text.slice(i)));
      if (match) {
        const rest = ch === '$' ? match[1]! : match[0];
        const first = /^(?:\.[A-Za-z_][\w-]*|\[\d+\])/.exec(rest);
        roots.push(first ? first[0]!.replace(/^\./, '') : '$');
        i += match[0].length;
        continue;
      }
    }
    i += 1;
  }
  return roots;
}

export function evaluateArg(token: string, ctx: Record<string, unknown>, path = ''): unknown {
  const t = token.trim();
  if (/^'.*'$/.test(t) || /^".*"$/.test(t)) return t.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  return evaluate(t, ctx, path);
}

export function evaluationOrLiteral(value: unknown, ctx: Record<string, unknown>, path = ''): unknown {
  if (typeof value === 'string') return evaluate(value, ctx, path);
  if (Array.isArray(value)) return value.map((v) => evaluationOrLiteral(v, ctx, path));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      setOwn(out, k, evaluationOrLiteral(v, ctx, path));
    }
    return out;
  }
  return value;
}

function splitArgs(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current);
  return out;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return hash(a) === hash(b);
}

// JavaScript relational and additive operators define the expression language's
// coercions; the assertions only satisfy the static types, not change runtime.
function compare(op: '<' | '>', left: unknown, right: unknown): boolean {
  const a = left as number;
  const b = right as number;
  return op === '<' ? a < b : a > b;
}

function addValues(left: unknown, right: unknown): unknown {
  return (left as number) + (right as number);
}

function readPath(expr: string, ctx: Record<string, unknown>, path: string): unknown {
  const tokens = expr.match(/\.[A-Za-z_][\w-]*|\[\d+\]/g) ?? [];
  let value: unknown = ctx;
  for (const token of tokens) {
    if (token.startsWith('[')) {
      const index = Number(token.slice(1, -1));
      if (!Array.isArray(value)) return fail(`index into non-array at ${token}`, path);
      value = value[index];
    } else {
      const key = token.slice(1);
      if (value === null || typeof value !== 'object') return fail(`path into non-object at ${token}`, path);
      value = getOwn(value, key);
    }
    if (value === undefined) return fail(`missing path ${expr}`, path);
  }
  return value;
}
