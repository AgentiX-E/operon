// Open Workflow Specification 1.1.0 document runtime for a documented subset.
//
// Official Open Workflow documents use named task maps (`do: [{ taskName: { ... } }]`)
// and jq-style runtime expressions (`${ .field }`). This module validates those
// documents, compiles them into a typed plan, and executes the plan
// deterministically against an injected function registry. Constructs outside
// the supported subset are reported with `E_WORKFLOW_OWS_UNSUPPORTED` and a
// stable feature tag, so conformance coverage is counted rather than guessed:
//
//   supported kinds : call, do, emit, for, raise, set, switch, try
//   flow directives : continue, exit, end, <task name in the same scope>
//   expressions     : paths, literals, comparisons, `and`/`or`/`not`, parentheses
//   data flow       : task input chaining, `output.as` transforms, context writes
//
// Expressions evaluate with jq null-on-missing semantics: a missing member or
// out-of-range index yields JSON null rather than a fault. Every task is
// counted against a step budget so a jump cycle fails with a named error.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { setOwn } from './own.js';
import type { FunctionRegistry, GlobalFunction } from './types.js';

export const OWS_VERSION = '1.1.0';
export const OWS_SCHEMA = 'operon.workflow.ows-document/v1';
export const OWS_DEFAULTS = Object.freeze({ maxSteps: 10000 });
export const OWS_SUPPORTED_KINDS = Object.freeze(['call', 'do', 'emit', 'for', 'raise', 'set', 'switch', 'try'] as const);
export const OWS_UNSUPPORTED_KINDS = Object.freeze(['fork', 'listen', 'run', 'wait'] as const);

export interface OwsIssue {
  readonly path: string;
  readonly code: string;
  readonly feature: string | null;
  readonly message: string;
}

export interface OwsValidation {
  readonly ok: boolean;
  readonly issues: readonly OwsIssue[];
  readonly unsupported: readonly string[];
}

export type OwsBinaryOp = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'and' | 'or';
export type OwsPathBase = 'input' | 'context';

export interface OwsLiteralExpr {
  readonly kind: 'literal';
  readonly value: unknown;
}
export interface OwsPathExpr {
  readonly kind: 'path';
  readonly base: OwsPathBase;
  readonly segments: readonly (string | number)[];
}
export interface OwsNotExpr {
  readonly kind: 'not';
  readonly operand: OwsExpr;
}
export interface OwsBinaryExpr {
  readonly kind: 'binary';
  readonly op: OwsBinaryOp;
  readonly left: OwsExpr;
  readonly right: OwsExpr;
}
export type OwsExpr = OwsLiteralExpr | OwsPathExpr | OwsNotExpr | OwsBinaryExpr;

export interface OwsObjectValue {
  readonly kind: 'object';
  readonly entries: readonly (readonly [string, OwsValue])[];
}
export interface OwsArrayValue {
  readonly kind: 'array';
  readonly items: readonly OwsValue[];
}
export type OwsValue = OwsExpr | OwsObjectValue | OwsArrayValue;

export type OwsFlow =
  | { readonly kind: 'continue' }
  | { readonly kind: 'exit' }
  | { readonly kind: 'end' }
  | { readonly kind: 'jump'; readonly target: string };

export interface OwsTaskBase {
  readonly name: string;
  readonly when: OwsExpr | null;
  readonly then: OwsFlow | null;
  readonly output: OwsValue | null;
}

export interface OwsSetTask extends OwsTaskBase {
  readonly kind: 'set';
  readonly bindings: readonly (readonly [string, OwsValue])[];
}
export interface OwsCallTask extends OwsTaskBase {
  readonly kind: 'call';
  readonly target: string;
  readonly args: readonly (readonly [string, OwsValue])[];
}
export interface OwsDoTask extends OwsTaskBase {
  readonly kind: 'do';
  readonly tasks: readonly OwsTask[];
}
export interface OwsSwitchCase {
  readonly when: OwsExpr;
  readonly then: OwsFlow;
}
export interface OwsSwitchTask extends OwsTaskBase {
  readonly kind: 'switch';
  readonly cases: readonly OwsSwitchCase[];
  readonly fallback: OwsFlow | null;
}
export interface OwsCatch {
  readonly bind: string;
  readonly filterType: string | null;
  readonly filterStatus: number | null;
  readonly tasks: readonly OwsTask[];
  readonly then: OwsFlow | null;
}
export interface OwsTryTask extends OwsTaskBase {
  readonly kind: 'try';
  readonly tasks: readonly OwsTask[];
  readonly catcher: OwsCatch | null;
}
export interface OwsForTask extends OwsTaskBase {
  readonly kind: 'for';
  readonly each: string;
  readonly at: string | null;
  readonly items: OwsValue;
  readonly guard: OwsExpr | null;
  readonly tasks: readonly OwsTask[];
}
export interface OwsEmitTask extends OwsTaskBase {
  readonly kind: 'emit';
  readonly eventType: OwsValue;
  readonly eventSource: OwsValue | null;
  readonly eventData: OwsValue | null;
}
export interface OwsRaiseTask extends OwsTaskBase {
  readonly kind: 'raise';
  readonly errorType: string;
  readonly status: number;
  readonly title: string;
  readonly detail: OwsValue | null;
}
export type OwsTask =
  | OwsSetTask | OwsCallTask | OwsDoTask | OwsSwitchTask
  | OwsTryTask | OwsForTask | OwsEmitTask | OwsRaiseTask;

export interface OwsDocumentInfo {
  readonly dsl: string;
  readonly namespace: string;
  readonly name: string;
  readonly version: string;
}

export interface OwsCompiled {
  readonly schema: typeof OWS_SCHEMA;
  readonly document: OwsDocumentInfo;
  readonly tasks: readonly OwsTask[];
  readonly digest: string;
}

export interface OwsRunOptions {
  readonly functions?: FunctionRegistry;
  readonly maxSteps?: number;
}

export interface OwsFault {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: unknown;
}

export interface OwsEvent {
  readonly type: string;
  readonly source: string;
  readonly data: unknown;
}

export interface OwsTraceEntry {
  readonly task: string;
  readonly kind: string;
  readonly status: 'completed' | 'skipped' | 'failed';
  readonly path: string;
}

export interface OwsRunResult {
  readonly status: 'completed' | 'failed';
  readonly output: unknown;
  readonly context: Readonly<Record<string, unknown>>;
  readonly events: readonly OwsEvent[];
  readonly trace: readonly OwsTraceEntry[];
  readonly fault: OwsFault | null;
}

interface ParseContext {
  readonly issues: OwsIssue[];
}

class ExprSyntax extends Error {}

class RaisedFault extends Error {
  readonly fault: OwsFault;

  constructor(fault: OwsFault) {
    super(fault.title);
    this.fault = fault;
  }
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function issue(
  ctx: ParseContext,
  path: string,
  code: string,
  feature: string | null,
  message: string,
): void {
  ctx.issues.push({ path, code, feature, message });
}

function invalid(ctx: ParseContext, path: string, message: string): void {
  issue(ctx, path, WORKFLOW_ERRORS.OWS_INVALID, null, message);
}

function unsupported(ctx: ParseContext, path: string, feature: string, message: string): void {
  issue(ctx, path, WORKFLOW_ERRORS.OWS_UNSUPPORTED, feature, message);
}

function expressionIssue(ctx: ParseContext, path: string, message: string): void {
  issue(ctx, path, WORKFLOW_ERRORS.OWS_EXPRESSION, 'expression', message);
}

// ── Expression parser ────────────────────────────────────────────────────

const IDENT_START = /[A-Za-z_]/;
const IDENT_CHAR = /[A-Za-z0-9_-]/;

class ExprParser {
  private pos = 0;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  parse(): OwsExpr {
    const expr = this.parseOr();
    this.skipSpace();
    if (this.pos !== this.text.length) {
      throw new ExprSyntax(`unsupported trailing input ${this.text.slice(this.pos)}`);
    }
    return expr;
  }

  private peek(): string {
    return this.text[this.pos] ?? '';
  }

  private skipSpace(): void {
    while (this.pos < this.text.length && /\s/.test(this.text[this.pos]!)) this.pos += 1;
  }

  private keyword(word: string): boolean {
    if (!this.text.startsWith(word, this.pos)) return false;
    const after = this.text[this.pos + word.length];
    if (after !== undefined && /[A-Za-z0-9_$]/.test(after)) return false;
    this.pos += word.length;
    return true;
  }

  private parseOr(): OwsExpr {
    let left = this.parseAnd();
    for (;;) {
      this.skipSpace();
      if (!this.keyword('or')) return left;
      left = { kind: 'binary', op: 'or', left, right: this.parseAnd() };
    }
  }

  private parseAnd(): OwsExpr {
    let left = this.parseCompare();
    for (;;) {
      this.skipSpace();
      if (!this.keyword('and')) return left;
      left = { kind: 'binary', op: 'and', left, right: this.parseCompare() };
    }
  }

  private parseCompare(): OwsExpr {
    const left = this.parseUnary();
    this.skipSpace();
    for (const op of ['==', '!=', '<=', '>=', '<', '>'] as const) {
      if (this.text.startsWith(op, this.pos)) {
        this.pos += op.length;
        return { kind: 'binary', op, left, right: this.parseUnary() };
      }
    }
    return left;
  }

  private parseUnary(): OwsExpr {
    this.skipSpace();
    if (this.peek() === '!' && !this.text.startsWith('!=', this.pos)) {
      this.pos += 1;
      return { kind: 'not', operand: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): OwsExpr {
    this.skipSpace();
    const ch = this.peek();
    if (ch === '') throw new ExprSyntax('unexpected end of expression');
    if (ch === '(') {
      this.pos += 1;
      const inner = this.parseOr();
      this.skipSpace();
      if (this.peek() !== ')') throw new ExprSyntax('expected closing parenthesis');
      this.pos += 1;
      return inner;
    }
    if (ch === '"' || ch === "'") return { kind: 'literal', value: this.readString() };
    if (ch === '.' || ch === '$') return this.parsePath();
    if (this.keyword('true')) return { kind: 'literal', value: true };
    if (this.keyword('false')) return { kind: 'literal', value: false };
    if (this.keyword('null')) return { kind: 'literal', value: null };
    const number = /^-?\d+(?:\.\d+)?/.exec(this.text.slice(this.pos));
    if (number !== null) {
      this.pos += number[0].length;
      return { kind: 'literal', value: Number(number[0]) };
    }
    throw new ExprSyntax(`unsupported token at ${ch}`);
  }

  private readString(): string {
    const quote = this.text[this.pos]!;
    this.pos += 1;
    let out = '';
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]!;
      this.pos += 1;
      if (ch === quote) return out;
      if (ch === '\\') {
        if (this.pos >= this.text.length) throw new ExprSyntax('unterminated escape');
        const escaped = this.text[this.pos]!;
        if (escaped === '(') throw new ExprSyntax('string interpolation is not supported');
        out += escaped;
        this.pos += 1;
        continue;
      }
      out += ch;
    }
    throw new ExprSyntax('unterminated string literal');
  }

  private readIdent(): string {
    if (!IDENT_START.test(this.peek())) return '';
    let out = this.peek();
    this.pos += 1;
    while (this.pos < this.text.length && IDENT_CHAR.test(this.text[this.pos]!)) {
      out += this.text[this.pos]!;
      this.pos += 1;
    }
    return out;
  }

  private parsePath(): OwsExpr {
    if (this.peek() === '.') {
      this.pos += 1;
      if (this.text.startsWith('.', this.pos)) throw new ExprSyntax('descendant paths are not supported');
      const ch = this.peek();
      if (ch !== '[' && !IDENT_START.test(ch)) {
        return { kind: 'path', base: 'input', segments: [] };
      }
      return { kind: 'path', base: 'input', segments: this.parseSegments(true) };
    }
    this.pos += 1;
    const name = this.readIdent();
    if (name === '') throw new ExprSyntax('expected identifier after $');
    if (name === 'workflow' || name === 'secrets' || name === 'task' || name === 'runtime'
      || name === 'authorization' || name === 'output') {
      throw new ExprSyntax(`unsupported runtime argument $${name}`);
    }
    const suffix = this.parseSegments(false);
    if (name === 'input') return { kind: 'path', base: 'input', segments: suffix };
    if (name === 'context') return { kind: 'path', base: 'context', segments: suffix };
    return { kind: 'path', base: 'context', segments: [name, ...suffix] };
  }

  private parseSegments(start: boolean): (string | number)[] {
    const segments: (string | number)[] = [];
    let expectName = start;
    for (;;) {
      const ch = this.peek();
      if (ch === '.') {
        this.pos += 1;
        expectName = true;
        continue;
      }
      if (ch === '[') {
        this.pos += 1;
        const index = /^\d+/.exec(this.text.slice(this.pos));
        if (index === null) throw new ExprSyntax('unsupported bracket selector');
        this.pos += index[0].length;
        if (this.peek() !== ']') throw new ExprSyntax('expected closing bracket');
        this.pos += 1;
        segments.push(Number(index[0]));
        expectName = false;
        continue;
      }
      if (expectName) {
        const ident = this.readIdent();
        if (ident === '') throw new ExprSyntax('expected path segment');
        segments.push(ident);
        expectName = false;
        continue;
      }
      return segments;
    }
  }
}

function parseOwsExprText(raw: string, path: string, ctx: ParseContext): OwsExpr | null {
  const trimmed = raw.trim();
  const wrapped = /^\$\{([\s\S]*)\}$/.exec(trimmed);
  const text = (wrapped === null ? trimmed : wrapped[1]!).trim();
  if (text === '') {
    expressionIssue(ctx, path, 'expression is empty');
    return null;
  }
  try {
    return new ExprParser(text).parse();
  } catch (err) {
    expressionIssue(ctx, path, (err as ExprSyntax).message);
    return null;
  }
}

function parseExpressionField(raw: unknown, path: string, ctx: ParseContext): OwsExpr | null {
  if (typeof raw !== 'string') {
    invalid(ctx, path, 'expression must be a string');
    return null;
  }
  return parseOwsExprText(raw, path, ctx);
}

function parseValue(raw: unknown, path: string, ctx: ParseContext): OwsValue | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\$\{[\s\S]*\}$/.test(trimmed) || trimmed.startsWith('.') || trimmed.startsWith('$')) {
      return parseOwsExprText(trimmed, path, ctx);
    }
    if (trimmed.includes('${') || trimmed.includes('\\(')) {
      expressionIssue(ctx, path, 'string interpolation is not supported');
      return null;
    }
    return { kind: 'literal', value: raw };
  }
  if (raw === null || typeof raw === 'number' || typeof raw === 'boolean') {
    return { kind: 'literal', value: raw };
  }
  if (Array.isArray(raw)) {
    const items: OwsValue[] = [];
    raw.forEach((item, index) => {
      const value = parseValue(item, `${path}/${index}`, ctx);
      if (value !== null) items.push(value);
    });
    return { kind: 'array', items };
  }
  if (isPlain(raw)) {
    const entries: Array<readonly [string, OwsValue]> = [];
    for (const [key, item] of Object.entries(raw)) {
      const value = parseValue(item, `${path}/${key}`, ctx);
      if (value !== null) entries.push([key, value]);
    }
    return { kind: 'object', entries };
  }
  invalid(ctx, path, 'value must be JSON data');
  return null;
}

function parseValueMap(raw: unknown, path: string, ctx: ParseContext): Array<readonly [string, OwsValue]> {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'expected an object of named values');
    return [];
  }
  const entries: Array<readonly [string, OwsValue]> = [];
  for (const [key, value] of Object.entries(raw)) {
    const parsed = parseValue(value, `${path}/${key}`, ctx);
    if (parsed !== null) entries.push([key, parsed]);
  }
  return entries;
}

function parseFlow(raw: unknown, path: string, names: ReadonlySet<string>, ctx: ParseContext): OwsFlow | null {
  if (typeof raw !== 'string' || raw === '') {
    invalid(ctx, path, 'flow directive must be a non-empty string');
    return null;
  }
  if (raw === 'continue' || raw === 'exit' || raw === 'end') return { kind: raw };
  if (names.has(raw)) return { kind: 'jump', target: raw };
  invalid(ctx, path, `flow directive ${raw} is not a task in this scope`);
  return null;
}

// ── Document compiler ───────────────────────────────────────────────────

interface TaskItem {
  readonly name: string;
  readonly body: Record<string, unknown>;
  readonly path: string;
}

const SHARED_FIELDS = new Set<string>(['if', 'then', 'output']);
const UNSUPPORTED_FIELDS: Readonly<Record<string, string>> = {
  input: 'task-input',
  export: 'export',
  metadata: 'metadata',
};

function placeholder(name: string): OwsTask {
  return { kind: 'do', name, when: null, then: null, output: null, tasks: [] };
}

function parseOutput(raw: unknown, path: string, ctx: ParseContext): OwsValue | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'output must be an object with an as expression');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'as') invalid(ctx, `${path}/${key}`, `unknown output field ${key}`);
  }
  if (!('as' in raw)) {
    invalid(ctx, path, 'output must declare as');
    return null;
  }
  return parseValue(raw.as, `${path}/as`, ctx);
}

function parseCommon(item: TaskItem, names: ReadonlySet<string>, ctx: ParseContext): {
  when: OwsExpr | null;
  then: OwsFlow | null;
  output: OwsValue | null;
} {
  const { body, path } = item;
  let when: OwsExpr | null = null;
  if (body.if !== undefined) when = parseExpressionField(body.if, `${path}/if`, ctx);
  let then: OwsFlow | null = null;
  if (body.then !== undefined) then = parseFlow(body.then, `${path}/then`, names, ctx);
  let output: OwsValue | null = null;
  if (body.output !== undefined) output = parseOutput(body.output, `${path}/output`, ctx);
  return { when, then, output };
}

function parseSwitch(body: Record<string, unknown>, path: string, names: ReadonlySet<string>, ctx: ParseContext): OwsSwitchTask {
  const raw = body.switch;
  const cases: OwsSwitchCase[] = [];
  let fallback: OwsFlow | null = null;
  if (!Array.isArray(raw) || raw.length === 0) {
    invalid(ctx, `${path}/switch`, 'switch must be a non-empty array of cases');
    return { kind: 'switch', name: '', when: null, then: null, output: null, cases, fallback };
  }
  raw.forEach((item, index) => {
    const at = `${path}/switch/${index}`;
    if (!isPlain(item) || Object.keys(item).length !== 1) {
      invalid(ctx, at, 'switch case must name exactly one case');
      return;
    }
    const caseName = Object.keys(item)[0]!;
    const caseBody = item[caseName];
    const casePath = `${at}/${caseName}`;
    if (!isPlain(caseBody)) {
      invalid(ctx, casePath, 'switch case must be an object');
      return;
    }
    for (const key of Object.keys(caseBody)) {
      if (key !== 'when' && key !== 'then') invalid(ctx, `${casePath}/${key}`, `unknown switch case field ${key}`);
    }
    const then = caseBody.then === undefined ? null : parseFlow(caseBody.then, `${casePath}/then`, names, ctx);
    if (caseBody.when === undefined) {
      if (caseBody.then === undefined) invalid(ctx, casePath, 'default switch case needs then');
      if (fallback !== null) {
        invalid(ctx, `${casePath}/when`, 'switch declares more than one default case');
        return;
      }
      if (then !== null) fallback = then;
      return;
    }
    const when = parseExpressionField(caseBody.when, `${casePath}/when`, ctx);
    if (then === null) {
      if (caseBody.then === undefined) invalid(ctx, `${casePath}/then`, 'switch case needs then');
      return;
    }
    if (when !== null) cases.push({ when, then });
  });
  return { kind: 'switch', name: '', when: null, then: null, output: null, cases, fallback };
}

function parseCatch(raw: unknown, path: string, names: ReadonlySet<string>, ctx: ParseContext): OwsCatch | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'try.catch must be an object');
    return null;
  }
  const UNSUPPORTED_CATCH: Readonly<Record<string, string>> = {
    retry: 'catch-retry',
    when: 'catch-when',
    exceptWhen: 'catch-exceptWhen',
  };
  for (const key of Object.keys(raw)) {
    if (['errors', 'as', 'do', 'then'].includes(key)) continue;
    const tag = UNSUPPORTED_CATCH[key];
    if (tag !== undefined) unsupported(ctx, `${path}/${key}`, tag, `catch.${key} is not supported`);
    else invalid(ctx, `${path}/${key}`, `unknown catch field ${key}`);
  }
  let filterType: string | null = null;
  let filterStatus: number | null = null;
  if (raw.errors !== undefined) {
    if (!isPlain(raw.errors)) invalid(ctx, `${path}/errors`, 'errors must be an object');
    else {
      for (const key of Object.keys(raw.errors)) {
        if (key !== 'with') invalid(ctx, `${path}/errors/${key}`, `unknown error filter field ${key}`);
      }
      if (raw.errors.with !== undefined) {
        if (!isPlain(raw.errors.with)) invalid(ctx, `${path}/errors/with`, 'errors.with must be an object');
        else {
          for (const key of Object.keys(raw.errors.with)) {
            if (key !== 'type' && key !== 'status') invalid(ctx, `${path}/errors/with/${key}`, `unknown error filter field ${key}`);
          }
          if (raw.errors.with.type !== undefined) {
            if (typeof raw.errors.with.type !== 'string') invalid(ctx, `${path}/errors/with/type`, 'error filter type must be a string');
            else filterType = raw.errors.with.type;
          }
          if (raw.errors.with.status !== undefined) {
            if (typeof raw.errors.with.status !== 'number') invalid(ctx, `${path}/errors/with/status`, 'error filter status must be a number');
            else filterStatus = raw.errors.with.status;
          }
        }
      }
    }
  }
  const bind = raw.as === undefined ? 'error' : raw.as;
  if (typeof bind !== 'string' || bind === '') {
    invalid(ctx, `${path}/as`, 'catch.as must be a non-empty string');
  }
  const tasks = raw.do === undefined ? [] : parseTasks(raw.do, `${path}/do`, ctx);
  const then = raw.then === undefined ? null : parseFlow(raw.then, `${path}/then`, names, ctx);
  return { bind: typeof bind === 'string' ? bind : 'error', filterType, filterStatus, tasks, then };
}

function parseTask(item: TaskItem, names: ReadonlySet<string>, ctx: ParseContext): OwsTask {
  const { name, body, path } = item;
  const detected = [...OWS_SUPPORTED_KINDS, ...OWS_UNSUPPORTED_KINDS].filter((kind) => kind in body);
  // A `for` task carries its loop body in a sibling `do` field, so `do` is not
  // a competing task kind there.
  const kinds = detected.length > 1 && detected.includes('for')
    ? detected.filter((kind) => kind !== 'do')
    : detected;
  if (kinds.length === 0) {
    invalid(ctx, path, 'task has no recognised kind');
    return placeholder(name);
  }
  if (kinds.length > 1) {
    invalid(ctx, path, `task declares multiple kinds: ${kinds.join(', ')}`);
    return placeholder(name);
  }
  const kind = kinds[0] as (typeof OWS_SUPPORTED_KINDS)[number] | (typeof OWS_UNSUPPORTED_KINDS)[number];
  if ((OWS_UNSUPPORTED_KINDS as readonly string[]).includes(kind)) {
    unsupported(ctx, `${path}/${kind}`, kind, `task kind ${kind} is not supported`);
    return placeholder(name);
  }
  const supported = kind as (typeof OWS_SUPPORTED_KINDS)[number];
  const common = parseCommon(item, names, ctx);
  for (const key of Object.keys(body)) {
    if (key === kind || SHARED_FIELDS.has(key)) continue;
    if (supported === 'call' && key === 'with') continue;
    if (supported === 'for' && (key === 'while' || key === 'do')) continue;
    if (supported === 'try' && key === 'catch') continue;
    const tag = UNSUPPORTED_FIELDS[key];
    if (tag !== undefined) unsupported(ctx, `${path}/${key}`, tag, `task field ${key} is not supported`);
    else invalid(ctx, `${path}/${key}`, `unknown task field ${key}`);
  }
  const base = { name, ...common };
  switch (supported) {
    case 'set': {
      if (typeof body.set === 'string') {
        unsupported(ctx, `${path}/set`, 'set-expression', 'set with a direct expression is not supported');
        return placeholder(name);
      }
      if (!isPlain(body.set)) {
        invalid(ctx, `${path}/set`, 'set must be an object of bindings');
        return placeholder(name);
      }
      return { kind: 'set', ...base, bindings: parseValueMap(body.set, `${path}/set`, ctx) };
    }
    case 'call': {
      if (typeof body.call !== 'string' || body.call === '') {
        invalid(ctx, `${path}/call`, 'call must name a function');
        return placeholder(name);
      }
      const args = body.with === undefined ? [] : parseValueMap(body.with, `${path}/with`, ctx);
      return { kind: 'call', ...base, target: body.call, args };
    }
    case 'do':
      return { kind: 'do', ...base, tasks: parseTasks(body.do, `${path}/do`, ctx) };
    case 'switch':
      return { ...parseSwitch(body, path, names, ctx), ...base };
    case 'try': {
      const tasks = parseTasks(body.try, `${path}/try`, ctx);
      const catcher = body.catch === undefined ? null : parseCatch(body.catch, `${path}/catch`, names, ctx);
      return { kind: 'try', ...base, tasks, catcher };
    }
    case 'for': {
      const spec = body.for;
      if (!isPlain(spec)) {
        invalid(ctx, `${path}/for`, 'for must be an object');
        return placeholder(name);
      }
      for (const key of Object.keys(spec)) {
        if (!['each', 'in', 'at', 'while'].includes(key)) invalid(ctx, `${path}/for/${key}`, `unknown for field ${key}`);
      }
      if (typeof spec.each !== 'string' || spec.each === '') {
        invalid(ctx, `${path}/for/each`, 'for.each must be a non-empty string');
        return placeholder(name);
      }
      if (spec.in === undefined) {
        invalid(ctx, `${path}/for/in`, 'for.in is required');
        return placeholder(name);
      }
      if (spec.at !== undefined && (typeof spec.at !== 'string' || spec.at === '')) {
        invalid(ctx, `${path}/for/at`, 'for.at must be a non-empty string');
      }
      const items = parseValue(spec.in, `${path}/for/in`, ctx);
      let guard: OwsExpr | null = null;
      if (spec.while !== undefined) guard = parseExpressionField(spec.while, `${path}/for/while`, ctx);
      else if (body.while !== undefined) guard = parseExpressionField(body.while, `${path}/while`, ctx);
      return {
        kind: 'for', ...base,
        each: spec.each,
        at: typeof spec.at === 'string' && spec.at !== '' ? spec.at : null,
        items: items ?? { kind: 'literal', value: null },
        guard,
        tasks: parseTasks(body.do, `${path}/do`, ctx),
      };
    }
    case 'emit': {
      const spec = body.emit;
      if (!isPlain(spec) || !isPlain(spec.event)) {
        invalid(ctx, `${path}/emit/event`, 'emit must declare an event object');
        return placeholder(name);
      }
      const event = spec.event;
      const props = isPlain(event.with) ? event.with : event;
      for (const key of Object.keys(props)) {
        if (!['type', 'source', 'data'].includes(key)) invalid(ctx, `${path}/emit/event/${key}`, `unknown event field ${key}`);
      }
      if (props.type === undefined) {
        invalid(ctx, `${path}/emit/event/type`, 'emit event type is required');
        return placeholder(name);
      }
      const eventType = parseValue(props.type, `${path}/emit/event/type`, ctx);
      if (eventType === null) return placeholder(name);
      const eventSource = props.source !== undefined ? parseValue(props.source, `${path}/emit/event/source`, ctx) : null;
      const eventData = props.data !== undefined ? parseValue(props.data, `${path}/emit/event/data`, ctx) : null;
      return { kind: 'emit', ...base, eventType, eventSource, eventData };
    }
    case 'raise': {
      const spec = body.raise;
      if (!isPlain(spec) || !isPlain(spec.error)) {
        invalid(ctx, `${path}/raise/error`, 'raise must declare an error object');
        return placeholder(name);
      }
      const error = spec.error;
      for (const key of Object.keys(error)) {
        if (!['type', 'status', 'title', 'detail'].includes(key)) invalid(ctx, `${path}/raise/error/${key}`, `unknown error field ${key}`);
      }
      if (typeof error.type !== 'string' || error.type === '') {
        invalid(ctx, `${path}/raise/error/type`, 'error type must be a non-empty string');
        return placeholder(name);
      }
      let status = 500;
      if (error.status !== undefined) {
        if (typeof error.status !== 'number') invalid(ctx, `${path}/raise/error/status`, 'error status must be a number');
        else status = error.status;
      }
      let title = error.type;
      if (error.title !== undefined) {
        if (typeof error.title !== 'string') invalid(ctx, `${path}/raise/error/title`, 'error title must be a string');
        else title = error.title;
      }
      const detail = error.detail !== undefined ? parseValue(error.detail, `${path}/raise/error/detail`, ctx) : null;
      return { kind: 'raise', ...base, errorType: error.type, status, title, detail };
    }
  }
}

function parseTasks(raw: unknown, path: string, ctx: ParseContext): OwsTask[] {
  if (!Array.isArray(raw)) {
    invalid(ctx, path, 'task list must be an array');
    return [];
  }
  const names = new Set<string>();
  const items: TaskItem[] = [];
  raw.forEach((entry, index) => {
    const at = `${path}/${index}`;
    if (!isPlain(entry)) {
      invalid(ctx, at, 'task entry must be an object');
      return;
    }
    const keys = Object.keys(entry);
    if (keys.length !== 1) {
      invalid(ctx, at, 'task entry must map exactly one task name');
      return;
    }
    const name = keys[0]!;
    if (names.has(name)) {
      invalid(ctx, at, `duplicate task name ${name}`);
      return;
    }
    const body = entry[name];
    if (!isPlain(body)) {
      invalid(ctx, `${at}/${name}`, 'task body must be an object');
      return;
    }
    names.add(name);
    items.push({ name, body, path: `${at}/${name}` });
  });
  return items.map((entry) => parseTask(entry, names, ctx));
}

function parseDocument(raw: unknown, ctx: ParseContext): OwsCompiled | null {
  if (!isPlain(raw)) {
    invalid(ctx, '/', 'document must be an object');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (key === 'document' || key === 'do' || key === 'input') continue;
    if (key === 'use' || key === 'schedule' || key === 'timeout') {
      unsupported(ctx, `/${key}`, key, `workflow-level ${key} is not supported`);
    } else {
      invalid(ctx, `/${key}`, `unknown top-level field ${key}`);
    }
  }
  let document: OwsDocumentInfo | null = null;
  const doc = raw.document;
  if (!isPlain(doc)) {
    invalid(ctx, '/document', 'document header must be an object');
  } else {
    for (const key of Object.keys(doc)) {
      if (!['dsl', 'namespace', 'name', 'version'].includes(key)) {
        invalid(ctx, `/document/${key}`, `unknown document field ${key}`);
      }
    }
    if (doc.dsl !== OWS_VERSION) invalid(ctx, '/document/dsl', `document.dsl must be ${OWS_VERSION}`);
    for (const key of ['namespace', 'name', 'version'] as const) {
      if (typeof doc[key] !== 'string' || doc[key] === '') {
        invalid(ctx, `/document/${key}`, `document.${key} must be a non-empty string`);
      }
    }
    document = {
      dsl: String(doc.dsl),
      namespace: String(doc.namespace),
      name: String(doc.name),
      version: String(doc.version),
    };
  }
  if (raw.do === undefined) {
    invalid(ctx, '/do', 'do is required');
  }
  const tasks = raw.do === undefined ? [] : parseTasks(raw.do, '/do', ctx);
  if (ctx.issues.length > 0 || document === null) return null;
  return {
    schema: OWS_SCHEMA,
    document,
    tasks,
    digest: hash({ schema: OWS_SCHEMA, document, tasks }),
  };
}

export function validateOpenWorkflowDocument(raw: unknown): OwsValidation {
  const ctx: ParseContext = { issues: [] };
  parseDocument(raw, ctx);
  const unsupportedTags = new Set<string>();
  for (const entry of ctx.issues) {
    if (entry.feature !== null) unsupportedTags.add(entry.feature);
  }
  return {
    ok: ctx.issues.length === 0,
    issues: ctx.issues,
    unsupported: [...unsupportedTags].sort(),
  };
}

export function compileOpenWorkflowDocument(raw: unknown): OwsCompiled {
  const ctx: ParseContext = { issues: [] };
  const plan = parseDocument(raw, ctx);
  if (plan === null) {
    const first = ctx.issues[0]!;
    throw new WorkflowError(first.code, `${first.path}: ${first.message}`, { issues: ctx.issues, path: first.path });
  }
  return plan;
}

// ── Expression evaluation ───────────────────────────────────────────────

interface EvalScope {
  readonly input: unknown;
  readonly context: Record<string, unknown>;
}

function truthy(value: unknown): boolean {
  return value !== false && value !== null && value !== undefined;
}

function rel(left: unknown, right: unknown, op: string): boolean {
  const bothNumbers = typeof left === 'number' && typeof right === 'number';
  const bothStrings = typeof left === 'string' && typeof right === 'string';
  if (!bothNumbers && !bothStrings) return false;
  const a = left as number | string;
  const b = right as number | string;
  if (op === '<') return a < b;
  if (op === '<=') return a <= b;
  if (op === '>') return a > b;
  return a >= b;
}

function evalExpr(expr: OwsExpr, scope: EvalScope): unknown {
  switch (expr.kind) {
    case 'literal':
      return expr.value;
    case 'path': {
      let current: unknown = expr.base === 'input' ? scope.input : scope.context;
      for (const segment of expr.segments) {
        if (typeof segment === 'number') {
          if (!Array.isArray(current) || segment >= current.length) return null;
          current = current[segment];
        } else {
          if (!isPlain(current) || !Object.hasOwn(current, segment)) return null;
          current = current[segment];
        }
        if (current === undefined) return null;
      }
      return current === undefined ? null : current;
    }
    case 'not':
      return !truthy(evalExpr(expr.operand, scope));
    case 'binary': {
      if (expr.op === 'and') return truthy(evalExpr(expr.left, scope)) && truthy(evalExpr(expr.right, scope));
      if (expr.op === 'or') return truthy(evalExpr(expr.left, scope)) || truthy(evalExpr(expr.right, scope));
      const left = evalExpr(expr.left, scope);
      const right = evalExpr(expr.right, scope);
      if (expr.op === '==') return hash(left) === hash(right);
      if (expr.op === '!=') return hash(left) !== hash(right);
      return rel(left, right, expr.op);
    }
  }
}

function evalValue(value: OwsValue, scope: EvalScope): unknown {
  if (value.kind === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of value.entries) setOwn(out, key, evalValue(item, scope));
    return out;
  }
  if (value.kind === 'array') return value.items.map((item) => evalValue(item, scope));
  return evalExpr(value, scope);
}

// ── Runtime ─────────────────────────────────────────────────────────────

interface RunInternal {
  readonly context: Record<string, unknown>;
  readonly events: OwsEvent[];
  readonly trace: OwsTraceEntry[];
  readonly functions: FunctionRegistry;
  readonly maxSteps: number;
  steps: number;
}

interface ScopeOutcome {
  readonly output: unknown;
  readonly flow: 'return' | 'end';
}

function handlerFor(functions: FunctionRegistry, name: string): GlobalFunction | null {
  const entry = functions[name];
  if (typeof entry === 'function') return entry;
  if (typeof entry === 'object' && entry !== null && typeof entry.handler === 'function') return entry.handler;
  return null;
}

function toFault(err: unknown): OwsFault {
  if (err instanceof RaisedFault) return err.fault;
  if (err instanceof WorkflowError) {
    return {
      type: err.code,
      title: err.message,
      status: typeof err.status === 'number' ? err.status : 500,
      detail: null,
    };
  }
  const title = err instanceof Error ? err.message : 'open workflow runtime failure';
  return { type: WORKFLOW_ERRORS.OWS_RUNTIME, title, status: 500, detail: null };
}

function catchMatches(catcher: OwsCatch, fault: OwsFault): boolean {
  if (catcher.filterType !== null && catcher.filterType !== fault.type) return false;
  if (catcher.filterStatus !== null && catcher.filterStatus !== fault.status) return false;
  return true;
}

async function executeTask(
  task: OwsTask,
  input: unknown,
  run: RunInternal,
  path: string,
): Promise<{ readonly raw: unknown; readonly flow: OwsFlow | null }> {
  const scope: EvalScope = { input, context: run.context };
  switch (task.kind) {
    case 'set': {
      const out: Record<string, unknown> = {};
      for (const [key, value] of task.bindings) {
        const resolved = evalValue(value, scope);
        setOwn(out, key, resolved);
        setOwn(run.context, key, resolved);
      }
      return { raw: out, flow: null };
    }
    case 'call': {
      const handler = handlerFor(run.functions, task.target);
      if (handler === null) {
        throw new WorkflowError(WORKFLOW_ERRORS.TOOL_UNRESOLVED, `unknown function ${task.target}`, { name: task.target });
      }
      const args: Record<string, unknown> = {};
      for (const [key, value] of task.args) setOwn(args, key, evalValue(value, scope));
      const raw: unknown = await handler(args, { input, context: run.context });
      return { raw, flow: null };
    }
    case 'do': {
      const outcome = await runScope(task.tasks, input, run, `${path}/${task.name}`);
      return { raw: outcome.output, flow: outcome.flow === 'end' ? { kind: 'end' } : null };
    }
    case 'switch': {
      for (const branch of task.cases) {
        if (truthy(evalExpr(branch.when, scope))) return { raw: input, flow: branch.then };
      }
      return { raw: input, flow: task.fallback };
    }
    case 'try': {
      try {
        const outcome = await runScope(task.tasks, input, run, `${path}/${task.name}/try`);
        return { raw: outcome.output, flow: outcome.flow === 'end' ? { kind: 'end' } : null };
      } catch (err) {
        const fault = toFault(err);
        const catcher = task.catcher;
        if (catcher === null || !catchMatches(catcher, fault)) throw err;
        setOwn(run.context, catcher.bind, {
          type: fault.type, title: fault.title, status: fault.status, detail: fault.detail,
        });
        const outcome = await runScope(catcher.tasks, input, run, `${path}/${task.name}/catch`);
        return {
          raw: outcome.output,
          flow: outcome.flow === 'end' ? { kind: 'end' } : catcher.then,
        };
      }
    }
    case 'for': {
      const items = evalValue(task.items, scope);
      if (!Array.isArray(items)) {
        throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'for.in must evaluate to an array', { path });
      }
      let out: unknown = input;
      for (let index = 0; index < items.length; index += 1) {
        if (task.guard !== null) {
          const probe: Record<string, unknown> = { ...run.context };
          setOwn(probe, task.each, items[index]);
          if (task.at !== null) setOwn(probe, task.at, index);
          if (!truthy(evalExpr(task.guard, { input: out, context: probe }))) break;
        }
        setOwn(run.context, task.each, items[index]);
        if (task.at !== null) setOwn(run.context, task.at, index);
        const outcome = await runScope(task.tasks, out, run, `${path}/${task.name}`);
        out = outcome.output;
        if (outcome.flow === 'end') return { raw: out, flow: { kind: 'end' } };
      }
      return { raw: out, flow: null };
    }
    case 'emit': {
      const type = evalValue(task.eventType, scope);
      if (typeof type !== 'string' || type === '') {
        throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'emit event type must resolve to a non-empty string', { path });
      }
      const source = task.eventSource === null ? '' : evalValue(task.eventSource, scope);
      const data = task.eventData === null ? null : evalValue(task.eventData, scope);
      run.events.push({ type, source: typeof source === 'string' ? source : '', data });
      return { raw: input, flow: null };
    }
    case 'raise': {
      const detail = task.detail === null ? null : evalValue(task.detail, scope);
      throw new RaisedFault({ type: task.errorType, title: task.title, status: task.status, detail });
    }
  }
}

async function runScope(
  tasks: readonly OwsTask[],
  startInput: unknown,
  run: RunInternal,
  path: string,
): Promise<ScopeOutcome> {
  let input = startInput;
  let pc = 0;
  while (pc < tasks.length) {
    run.steps += 1;
    if (run.steps > run.maxSteps) {
      throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'open workflow step limit exceeded', {
        maxSteps: run.maxSteps,
      });
    }
    const task = tasks[pc]!;
    const skipped = task.when !== null && !truthy(evalExpr(task.when, { input, context: run.context }));
    if (skipped) {
      // A skipped task passes its input through and continues; its `then`
      // directive belongs to the executed path only.
      run.trace.push({ task: task.name, kind: task.kind, status: 'skipped', path });
      pc += 1;
      continue;
    }
    let result: { readonly raw: unknown; readonly flow: OwsFlow | null };
    try {
      result = await executeTask(task, input, run, path);
    } catch (err) {
      run.trace.push({ task: task.name, kind: task.kind, status: 'failed', path });
      throw err;
    }
    input = task.output === null
      ? result.raw
      : evalValue(task.output, { input: result.raw, context: run.context });
    run.trace.push({ task: task.name, kind: task.kind, status: 'completed', path });
    const directive = result.flow ?? task.then;
    if (directive === null || directive.kind === 'continue') {
      pc += 1;
    } else if (directive.kind === 'exit') {
      return { output: input, flow: 'return' };
    } else if (directive.kind === 'end') {
      return { output: input, flow: 'end' };
    } else {
      pc = tasks.findIndex((entry) => entry.name === directive.target);
    }
  }
  return { output: input, flow: 'return' };
}

export async function runOpenWorkflowDocument(
  compiled: OwsCompiled,
  input: unknown = null,
  options: OwsRunOptions = {},
): Promise<OwsRunResult> {
  if (!isPlain(compiled) || compiled.schema !== OWS_SCHEMA || !Array.isArray(compiled.tasks)) {
    throw new WorkflowError(
      WORKFLOW_ERRORS.OWS_INVALID,
      `compiled document must carry schema ${OWS_SCHEMA}`,
      {},
    );
  }
  const context: Record<string, unknown> = {};
  if (isPlain(input)) {
    for (const [key, value] of Object.entries(input)) setOwn(context, key, value);
  }
  const run: RunInternal = {
    context,
    events: [],
    trace: [],
    functions: options.functions ?? {},
    maxSteps: options.maxSteps ?? OWS_DEFAULTS.maxSteps,
    steps: 0,
  };
  try {
    const outcome = await runScope(compiled.tasks, input, run, '');
    return {
      status: 'completed',
      output: outcome.output,
      context,
      events: run.events,
      trace: run.trace,
      fault: null,
    };
  } catch (err) {
    return {
      status: 'failed',
      output: null,
      context,
      events: run.events,
      trace: run.trace,
      fault: toFault(err),
    };
  }
}
