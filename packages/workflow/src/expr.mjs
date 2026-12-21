// A deliberately tiny expression language.
//
// Path reads, literals, equality, comparison, boolean composition, length,
// addition and coalesce. Anything else is rejected at evaluation time with a
// named fault: an expression language that can do everything is one whose
// determinism nobody can prove.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.mjs';
import { hash } from './hash.mjs';
import { getOwn, setOwn } from './own.mjs';

const PATH = /^\$(\.[A-Za-z_][\w-]*|\[\d+\])*$/;

const fail = (message, path) => {
  throw new WorkflowError(WORKFLOW_ERRORS.EXPRESSION_FAILED, message, { path });
};

export function evaluate(expr, ctx, path = '') {
  if (typeof expr !== 'string') return expr;
  let text = expr.trim();
  const wrapped = /^\$\{([\s\S]*)\}$/.exec(text);
  if (wrapped) text = wrapped[1].trim();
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
    const [, name, args] = call;
    const parts = splitArgs(args).map((a) => evaluateArg(a, ctx, path));
    switch (name) {
      case 'eq': return deepEqual(parts[0], parts[1]);
      case 'ne': return !deepEqual(parts[0], parts[1]);
      case 'lt': return parts[0] < parts[1];
      case 'gt': return parts[0] > parts[1];
      case 'and': return parts.every(Boolean);
      case 'or': return parts.some(Boolean);
      case 'not': return !parts[0];
      case 'len': return Array.isArray(parts[0]) || typeof parts[0] === 'string' ? parts[0].length : 0;
      case 'add': return parts.reduce((a, b) => a + b, 0);
      case 'coalesce': return parts.find((p) => p !== null && p !== undefined) ?? null;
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

export function evaluateArg(token, ctx, path) {
  const t = token.trim();
  if (/^'.*'$/.test(t) || /^".*"$/.test(t)) return t.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  return evaluate(t, ctx, path);
}

export function evaluationOrLiteral(value, ctx, path = '') {
  if (typeof value === 'string') return evaluate(value, ctx, path);
  if (Array.isArray(value)) return value.map((v) => evaluationOrLiteral(v, ctx, path));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) setOwn(out, k, evaluationOrLiteral(v, ctx, path));
    return out;
  }
  return value;
}

function splitArgs(text) {
  const out = [];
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

const deepEqual = (a, b) => hash(a) === hash(b);

function readPath(expr, ctx, path) {
  const tokens = expr.match(/\.[A-Za-z_][\w-]*|\[\d+\]/g) ?? [];
  let value = ctx;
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
