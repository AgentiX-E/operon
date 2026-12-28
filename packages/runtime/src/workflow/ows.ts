// Open Workflow Specification 1.1.0 document runtime for a documented subset.
//
// Official Open Workflow documents use named task maps (`do: [{ taskName: { ... } }]`)
// and jq-style runtime expressions (`${ .field }`). This module validates those
// documents, compiles them into a typed plan, and executes the plan
// deterministically against an injected function registry. Constructs outside
// the supported subset are reported with `E_WORKFLOW_OWS_UNSUPPORTED` and a
// stable feature tag, so conformance coverage is counted rather than guessed:
//
//   supported kinds : call, do, emit, for, fork, listen, raise, run, set, switch, try, wait
//   flow directives : continue, exit, end, <task name in the same scope>
//   expressions     : jq stream subset -- paths, `[]` iteration, literals,
//                     string interpolation, object/array constructors, pipes,
//                     comma, comparisons, `and`/`or`/`not`, `+`/`-`,
//                     length/error/startswith/endswith/contains
//   data flow       : input.from filters, output.as transforms, export context
//                     writes, direct-expression set, task input chaining
//   triggers        : workflow-level schedule (every/cron/after/on) and timeout,
//                     listen tasks with all/any/one strategies, until clauses and
//                     foreach iteration over an injected event bus
//   reusable        : use.retries, use.errors, use.functions, use.authentications,
//                     use.extensions and use.secrets (secret values resolve into
//                     call arguments only; use.catalogs/timeouts stay refused)
//
// Expressions evaluate with jq null-on-missing semantics: a missing member or
// out-of-range index yields JSON null rather than a fault. Every task is
// counted against a step budget so a jump cycle fails with a named error.

import { randomUUID } from 'node:crypto';
import { createProcessRuntime } from './ows-process.js';
import type {
  OwsContainerCleanup, OwsProcessOverrides, OwsProcessResult, OwsProcessRuntime, OwsPullPolicy,
  OwsScriptLanguage,
} from './ows-process.js';
import { isScriptArgumentName } from './ows-process.js';
import { createEventBus, readEventValue } from './ows-events.js';
import type { OwsEvent, OwsEventBus, OwsEventRead, OwsEventSubscription } from './ows-events.js';
import { isValidCronExpression } from './ows-schedule.js';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import { canonical, hash } from './hash.js';
import { getOwn, setOwn } from './own.js';
import type { FunctionRegistry, GlobalFunction } from './types.js';

export const OWS_VERSION = '1.1.0';
export const OWS_SCHEMA = 'operon.workflow.ows-document/v1';
export const OWS_DEFAULTS = Object.freeze({ maxSteps: 10000 });
export const OWS_SUPPORTED_KINDS = Object.freeze(['call', 'do', 'emit', 'for', 'fork', 'listen', 'raise', 'run', 'set', 'switch', 'try', 'wait'] as const);
/** Task kinds outside the supported subset; empty now that listener tasks are supported. */
export const OWS_UNSUPPORTED_KINDS = Object.freeze([] as string[]);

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

export type OwsBinaryOp = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'and' | 'or' | '+' | '-';
export type OwsPathBase = 'dot' | 'input' | 'context' | 'workflow' | 'task';
// `null` is a wildcard/iteration segment (`[]`); strings and numbers select members.
export type OwsPathSegment = string | number | null;

export interface OwsLiteralExpr {
  readonly kind: 'literal';
  readonly value: unknown;
}
export interface OwsPathExpr {
  readonly kind: 'path';
  readonly base: OwsPathBase;
  readonly segments: readonly OwsPathSegment[];
}
export interface OwsStringExpr {
  readonly kind: 'string';
  readonly parts: readonly (string | OwsExpr)[];
}
export interface OwsObjectExpr {
  readonly kind: 'object-expr';
  readonly entries: readonly (readonly [string, OwsExpr])[];
}
export interface OwsArrayExpr {
  readonly kind: 'array-expr';
  readonly items: readonly OwsExpr[];
}
export interface OwsCallExpr {
  readonly kind: 'call';
  readonly name: 'length' | 'error' | 'startswith' | 'endswith' | 'contains';
  readonly args: readonly OwsExpr[];
}
export interface OwsEmptyExpr {
  readonly kind: 'empty';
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
export interface OwsPipeExpr {
  readonly kind: 'pipe';
  readonly left: OwsExpr;
  readonly right: OwsExpr;
}
export interface OwsCommaExpr {
  readonly kind: 'comma';
  readonly left: OwsExpr;
  readonly right: OwsExpr;
}
export type OwsExpr =
  | OwsLiteralExpr | OwsPathExpr | OwsStringExpr | OwsObjectExpr | OwsArrayExpr
  | OwsCallExpr | OwsEmptyExpr | OwsNotExpr | OwsBinaryExpr | OwsPipeExpr | OwsCommaExpr;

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

export interface OwsInput {
  readonly schema: unknown;
  readonly from: OwsValue | null;
}
export interface OwsExport {
  readonly as: OwsValue;
  readonly merge: boolean;
}

export interface OwsTaskBase {
  readonly name: string;
  readonly when: OwsExpr | null;
  readonly then: OwsFlow | null;
  readonly output: OwsValue | null;
  readonly input: OwsInput | null;
  readonly export: OwsExport | null;
}

export interface OwsSetTask extends OwsTaskBase {
  readonly kind: 'set';
  readonly bindings: readonly (readonly [string, OwsValue])[];
  readonly direct: OwsExpr | null;
}
export interface OwsCatalogCall {
  readonly name: string;
  readonly args: readonly (readonly [string, OwsValue])[];
}
export interface OwsCallTask extends OwsTaskBase {
  readonly kind: 'call';
  readonly target: string;
  readonly args: readonly (readonly [string, OwsValue])[];
  readonly catalog: OwsCatalogCall | null;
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
export type OwsBackoff = 'constant' | 'exponential' | 'linear';

export interface OwsRetryPolicy {
  readonly delayMs: number | null;
  readonly backoff: OwsBackoff | null;
  readonly maxAttempts: number | null;
  readonly maxDurationMs: number | null;
  readonly jitterMs: readonly [number, number] | null;
  readonly when: OwsExpr | null;
  readonly exceptWhen: OwsExpr | null;
}

export interface OwsCatch {
  readonly bind: string;
  readonly filterType: string | null;
  readonly filterStatus: number | null;
  readonly retry: OwsRetryPolicy | null;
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
export interface OwsWaitTask extends OwsTaskBase {
  readonly kind: 'wait';
  readonly durationMs: number;
}
export interface OwsForkTask extends OwsTaskBase {
  readonly kind: 'fork';
  readonly compete: boolean;
  readonly branches: readonly OwsTask[];
}
export interface OwsRunContainerSpec {
  readonly image: string;
  readonly name: OwsValue | null;
  readonly command: string | null;
  readonly arguments: readonly string[];
  readonly stdin: OwsValue | null;
  readonly environment: readonly (readonly [string, OwsValue])[];
  readonly ports: readonly (readonly [string, string])[];
  readonly volumes: readonly (readonly [string, string])[];
  readonly pullPolicy: OwsPullPolicy;
  readonly cleanup: OwsContainerCleanup;
  readonly cleanupAfterMs: number;
}
export interface OwsRunScriptSpec {
  readonly language: OwsScriptLanguage;
  readonly code: string;
  readonly stdin: OwsValue | null;
  readonly arguments: readonly (readonly [string, OwsValue])[];
  readonly environment: readonly (readonly [string, OwsValue])[];
}
export interface OwsRunShellSpec {
  readonly command: string;
  readonly stdin: OwsValue | null;
  readonly arguments: readonly string[];
  readonly directory: string | null;
  readonly environment: readonly (readonly [string, OwsValue])[];
}
export interface OwsRunWorkflowSpec {
  readonly namespace: string;
  readonly name: string;
  readonly version: string;
  readonly input: OwsValue | null;
}
export type OwsRunReturn = 'stdout' | 'stderr' | 'code' | 'all' | 'none';
export interface OwsRunTask extends OwsTaskBase {
  readonly kind: 'run';
  readonly form: 'container' | 'script' | 'shell' | 'workflow';
  readonly container: OwsRunContainerSpec | null;
  readonly script: OwsRunScriptSpec | null;
  readonly shell: OwsRunShellSpec | null;
  readonly workflow: OwsRunWorkflowSpec | null;
  readonly awaitCompletion: boolean;
  readonly returnMode: OwsRunReturn;
}
export interface OwsCorrelation {
  /** Runtime expression extracting the correlation value from the event data. */
  readonly from: OwsExpr;
  /** Constant or runtime expression the extracted value must equal. */
  readonly expect: OwsValue | null;
}
export interface OwsEventFilter {
  readonly with: readonly (readonly [string, OwsValue])[];
  readonly correlate: readonly (readonly [string, OwsCorrelation])[];
}
export interface OwsEventConsumptionStrategy {
  readonly mode: 'all' | 'any' | 'one';
  readonly filters: readonly OwsEventFilter[];
  readonly untilExpression: OwsExpr | null;
  readonly untilStrategy: OwsEventConsumptionStrategy | null;
}
export interface OwsSubscriptionIterator {
  readonly item: string;
  readonly at: string;
  readonly tasks: readonly OwsTask[];
  readonly output: OwsValue | null;
  readonly export: OwsExport | null;
}
export interface OwsListenTask extends OwsTaskBase {
  readonly kind: 'listen';
  readonly strategy: OwsEventConsumptionStrategy;
  readonly read: OwsEventRead;
  readonly foreach: OwsSubscriptionIterator | null;
}
export type OwsSchedule =
  | { readonly kind: 'every'; readonly durationMs: number }
  | { readonly kind: 'after'; readonly durationMs: number }
  | { readonly kind: 'on'; readonly strategy: OwsEventConsumptionStrategy; readonly read: OwsEventRead }
  | { readonly kind: 'cron'; readonly expression: string };
export type OwsExtendTarget =
  | 'call' | 'composite' | 'emit' | 'for' | 'listen' | 'raise' | 'run'
  | 'set' | 'switch' | 'try' | 'wait' | 'all';
export interface OwsExtensionDef {
  readonly name: string;
  readonly extend: OwsExtendTarget;
  readonly when: OwsExpr | null;
  readonly before: readonly OwsTask[];
  readonly after: readonly OwsTask[];
}
export type OwsTask =
  | OwsSetTask | OwsCallTask | OwsDoTask | OwsSwitchTask
  | OwsTryTask | OwsForTask | OwsEmitTask | OwsRaiseTask
  | OwsWaitTask | OwsForkTask | OwsRunTask | OwsListenTask;

export interface OwsDocumentInfo {
  readonly dsl: string;
  readonly namespace: string;
  readonly name: string;
  readonly version: string;
}

export interface OwsErrorDef {
  readonly type: string;
  readonly status: number;
  readonly title: string;
  readonly detail: OwsValue | null;
}
export interface OwsFunctionDef {
  readonly call: string;
  readonly args: readonly (readonly [string, OwsValue])[];
  readonly schema: unknown;
}
export interface OwsAuthenticationDef {
  readonly scheme: string;
  readonly secret: string | null;
  readonly config: readonly (readonly [string, OwsValue])[];
}
export interface OwsUse {
  readonly retries: Readonly<Record<string, OwsRetryPolicy>>;
  readonly errors: Readonly<Record<string, OwsErrorDef>>;
  readonly functions: Readonly<Record<string, OwsFunctionDef>>;
  readonly authentications: Readonly<Record<string, OwsAuthenticationDef>>;
  readonly extensions: readonly OwsExtensionDef[];
  readonly secrets: readonly string[];
}

const OWS_EMPTY_USE: OwsUse = Object.freeze({
  retries: Object.freeze({}),
  errors: Object.freeze({}),
  functions: Object.freeze({}),
  authentications: Object.freeze({}),
  extensions: Object.freeze([]),
  secrets: Object.freeze([]),
});

export interface OwsCompiled {
  readonly schema: typeof OWS_SCHEMA;
  readonly document: OwsDocumentInfo;
  readonly use: OwsUse;
  readonly schedule: OwsSchedule | null;
  readonly timeoutMs: number | null;
  readonly tasks: readonly OwsTask[];
  readonly digest: string;
}

export interface OwsRunOptions {
  readonly functions?: FunctionRegistry;
  readonly maxSteps?: number;
  /** Wait seam for retry and backoff delays; defaults to a real timer. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
  /** Clock seam for event timestamps and retry durations; defaults to `new Date()`. */
  readonly now?: () => Date;
  /** Random source for retry jitter in `[0, 1)`; defaults to `Math.random`. */
  readonly random?: () => number;
  /**
   * Values for secrets declared in `use.secrets`. Secret values are resolved
   * only into the arguments of the host function that performs the call and
   * never enter the workflow context, trace, events, output or faults.
   */
  readonly secrets?: Readonly<Record<string, unknown>>;
  /** Process runtime overrides for `run` tasks; defaults to host shell/scripts and Docker. */
  readonly processes?: OwsProcessOverrides;
  /** Resolver for `run.workflow` child documents; absent means child workflows are unresolved. */
  readonly resolveWorkflow?: (reference: OwsWorkflowReference) => OwsCompiled | unknown;
  /**
   * Event bus supplying events to `listen` tasks. Defaults to a private
   * in-process bus that receives no external events, so a listener waits
   * until its timeout or abort signal unless the host injects a bus.
   */
  readonly eventBus?: OwsEventBus;
}

export interface OwsWorkflowReference {
  readonly namespace: string;
  readonly name: string;
  readonly version: string;
}

export interface OwsFault {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  /** RFC 6901 JSON Pointer of the task that raised or escalated the fault. */
  readonly instance: string;
  readonly detail: unknown;
}

export type { OwsEvent, OwsEventBus, OwsEventRead, OwsEventSubscription } from './ows-events.js';

export interface OwsTraceEntry {
  readonly task: string;
  readonly kind: string;
  readonly status: 'completed' | 'skipped' | 'failed' | 'retried';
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
  use: OwsUse;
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
const BUILTIN_NAMES = new Set(['length', 'error', 'startswith', 'endswith', 'contains']);
const RESERVED_ARGUMENTS = new Set(['secrets', 'runtime', 'authorization', 'output']);

class ExprParser {
  private pos = 0;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  parse(): OwsExpr {
    const expr = this.parsePipe();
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

  private parsePipe(): OwsExpr {
    let left = this.parseComma();
    for (;;) {
      this.skipSpace();
      if (this.peek() !== '|') return left;
      this.pos += 1;
      left = { kind: 'pipe', left, right: this.parseComma() };
    }
  }

  // Pipe-only expression used for object member values, where a comma separates
  // members instead of producing a stream.
  private parsePipeOnly(): OwsExpr {
    let left = this.parseOr();
    for (;;) {
      this.skipSpace();
      if (this.peek() !== '|') return left;
      this.pos += 1;
      left = { kind: 'pipe', left, right: this.parseOr() };
    }
  }

  private parseComma(): OwsExpr {
    let left = this.parseOr();
    for (;;) {
      this.skipSpace();
      if (this.peek() !== ',') return left;
      this.pos += 1;
      left = { kind: 'comma', left, right: this.parseOr() };
    }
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
    const left = this.parseAdd();
    this.skipSpace();
    for (const op of ['==', '!=', '<=', '>=', '<', '>'] as const) {
      if (this.text.startsWith(op, this.pos)) {
        this.pos += op.length;
        return { kind: 'binary', op, left, right: this.parseAdd() };
      }
    }
    return left;
  }

  private parseAdd(): OwsExpr {
    let left = this.parseUnary();
    for (;;) {
      this.skipSpace();
      const ch = this.peek();
      if (ch !== '+' && ch !== '-') return left;
      this.pos += 1;
      left = { kind: 'binary', op: ch, left, right: this.parseUnary() };
    }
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
      const inner = this.parsePipe();
      this.skipSpace();
      if (this.peek() !== ')') throw new ExprSyntax('expected closing parenthesis');
      this.pos += 1;
      return inner;
    }
    if (ch === '{') return this.parseObjectExpr();
    if (ch === '[') return this.parseArrayExpr();
    if (ch === '"' || ch === "'") return this.readStringExpr();
    if (ch === '.' || ch === '$') return this.parsePath();
    if (this.keyword('true')) return { kind: 'literal', value: true };
    if (this.keyword('false')) return { kind: 'literal', value: false };
    if (this.keyword('null')) return { kind: 'literal', value: null };
    if (this.keyword('empty')) return { kind: 'empty' };
    const number = /^-?\d+(?:\.\d+)?/.exec(this.text.slice(this.pos));
    if (number !== null) {
      this.pos += number[0].length;
      return { kind: 'literal', value: Number(number[0]) };
    }
    if (IDENT_START.test(ch)) return this.parseBuiltinCall();
    throw new ExprSyntax(`unsupported token at ${ch}`);
  }

  private parseBuiltinCall(): OwsExpr {
    const ch = this.peek();
    const name = this.readIdent();
    if (!BUILTIN_NAMES.has(name)) throw new ExprSyntax(`unsupported token at ${ch}`);
    this.skipSpace();
    const args: OwsExpr[] = [];
    if (this.peek() === '(') {
      this.pos += 1;
      this.skipSpace();
      if (this.peek() === ')') {
        this.pos += 1;
      } else {
        for (;;) {
          args.push(this.parseOr());
          this.skipSpace();
          if (this.peek() === ',') {
            this.pos += 1;
            continue;
          }
          if (this.peek() !== ')') throw new ExprSyntax('expected closing parenthesis');
          this.pos += 1;
          break;
        }
      }
    }
    if (name === 'length' && args.length !== 0) throw new ExprSyntax('length takes no arguments');
    if (name === 'error' && args.length > 1) throw new ExprSyntax('error takes at most one argument');
    if (name !== 'length' && name !== 'error' && args.length !== 1) throw new ExprSyntax(`${name} takes exactly one argument`);
    return { kind: 'call', name: name as 'length' | 'error' | 'startswith' | 'endswith' | 'contains', args };
  }

  private parseObjectExpr(): OwsExpr {
    this.pos += 1;
    this.skipSpace();
    if (this.peek() === '}') {
      this.pos += 1;
      return { kind: 'object-expr', entries: [] };
    }
    const entries: Array<readonly [string, OwsExpr]> = [];
    for (;;) {
      this.skipSpace();
      let key: string;
      if (this.peek() === '"' || this.peek() === "'") {
        const keyExpr = this.readStringExpr();
        if (keyExpr.kind !== 'literal' || typeof keyExpr.value !== 'string') {
          throw new ExprSyntax('object keys cannot use interpolation');
        }
        key = keyExpr.value;
      } else {
        key = this.readIdent();
        if (key === '') throw new ExprSyntax('expected object key');
      }
      this.skipSpace();
      if (this.peek() !== ':') throw new ExprSyntax('expected object key separator');
      this.pos += 1;
      entries.push([key, this.parsePipeOnly()]);
      this.skipSpace();
      const next = this.peek();
      if (next === ',') {
        this.pos += 1;
        continue;
      }
      if (next === '}') {
        this.pos += 1;
        break;
      }
      throw new ExprSyntax('expected closing brace');
    }
    return { kind: 'object-expr', entries };
  }

  private parseArrayExpr(): OwsExpr {
    this.pos += 1;
    this.skipSpace();
    if (this.peek() === ']') {
      this.pos += 1;
      return { kind: 'array-expr', items: [] };
    }
    const inner = this.parsePipe();
    this.skipSpace();
    if (this.peek() !== ']') throw new ExprSyntax('expected closing bracket');
    this.pos += 1;
    return { kind: 'array-expr', items: [inner] };
  }

  private readStringExpr(): OwsExpr {
    const quote = this.text[this.pos]!;
    this.pos += 1;
    const parts: Array<string | OwsExpr> = [];
    let buffer = '';
    const flush = (): void => {
      if (buffer !== '') {
        parts.push(buffer);
        buffer = '';
      }
    };
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]!;
      this.pos += 1;
      if (ch === quote) {
        flush();
        if (parts.length === 0) return { kind: 'literal', value: '' };
        if (parts.length === 1 && typeof parts[0] === 'string') {
          return { kind: 'literal', value: parts[0] };
        }
        return { kind: 'string', parts };
      }
      if (ch === '\\') {
        if (this.pos >= this.text.length) throw new ExprSyntax('unterminated escape');
        if (this.text[this.pos] === '(') {
          this.pos += 1;
          const start = this.pos;
          let depth = 1;
          let innerQuote: string | null = null;
          while (this.pos < this.text.length) {
            const current = this.text[this.pos]!;
            if (innerQuote !== null) {
              if (current === '\\') {
                this.pos += 2;
                continue;
              }
              if (current === innerQuote) innerQuote = null;
              this.pos += 1;
              continue;
            }
            if (current === '"' || current === "'") {
              innerQuote = current;
              this.pos += 1;
              continue;
            }
            if (current === '(') depth += 1;
            if (current === ')') {
              depth -= 1;
              if (depth === 0) break;
            }
            this.pos += 1;
          }
          if (depth !== 0) throw new ExprSyntax('unterminated string interpolation');
          const inner = this.text.slice(start, this.pos);
          this.pos += 1;
          if (inner.trim() === '') throw new ExprSyntax('empty string interpolation');
          flush();
          parts.push(new ExprParser(inner).parse());
          continue;
        }
        buffer += this.text[this.pos]!;
        this.pos += 1;
        continue;
      }
      buffer += ch;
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
        return { kind: 'path', base: 'dot', segments: [] };
      }
      return { kind: 'path', base: 'dot', segments: this.parseSegments(true) };
    }
    this.pos += 1;
    const name = this.readIdent();
    if (name === '') throw new ExprSyntax('expected identifier after $');
    if (RESERVED_ARGUMENTS.has(name)) {
      throw new ExprSyntax(`unsupported runtime argument $${name}`);
    }
    const suffix = this.parseSegments(false);
    if (name === 'input') return { kind: 'path', base: 'input', segments: suffix };
    if (name === 'context') return { kind: 'path', base: 'context', segments: suffix };
    if (name === 'workflow') return { kind: 'path', base: 'workflow', segments: suffix };
    if (name === 'task') return { kind: 'path', base: 'task', segments: suffix };
    return { kind: 'path', base: 'context', segments: [name, ...suffix] };
  }

  private parseSegments(start: boolean): OwsPathSegment[] {
    const segments: OwsPathSegment[] = [];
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
        if (this.peek() === ']') {
          this.pos += 1;
          segments.push(null);
          expectName = false;
          continue;
        }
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

const SHARED_FIELDS = new Set<string>(['if', 'then', 'output', 'input', 'export']);
const UNSUPPORTED_FIELDS: Readonly<Record<string, string>> = {
  metadata: 'metadata',
};

function baseDefaults(): OwsTaskBase {
  return { name: '', when: null, then: null, output: null, input: null, export: null };
}

function placeholder(name: string): OwsTask {
  return { kind: 'do', ...baseDefaults(), name, tasks: [] };
}

function parseAsFilter(raw: unknown, path: string, ctx: ParseContext): OwsValue | null {
  if (typeof raw === 'string') return parseOwsExprText(raw, path, ctx);
  if (isPlain(raw)) return { kind: 'object', entries: parseValueMap(raw, path, ctx) };
  invalid(ctx, path, 'as filter must be a string or object');
  return null;
}

function parseOutput(raw: unknown, path: string, ctx: ParseContext): OwsValue | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'output must be an object with an as expression');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'as' && key !== 'schema') invalid(ctx, `${path}/${key}`, `unknown output field ${key}`);
  }
  if ('schema' in raw && !isPlain(raw.schema)) invalid(ctx, `${path}/schema`, 'output schema must be an object');
  if (!('as' in raw)) {
    invalid(ctx, path, 'output must declare as');
    return null;
  }
  return parseAsFilter(raw.as, `${path}/as`, ctx);
}

function parseInputField(raw: unknown, path: string, ctx: ParseContext): OwsInput | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'input must be an object');
    return null;
  }
  let schema: unknown = null;
  for (const key of Object.keys(raw)) {
    if (key === 'schema') {
      if (!isPlain(raw.schema)) invalid(ctx, `${path}/schema`, 'input schema must be an object');
      else schema = raw.schema;
    } else if (key !== 'from') {
      invalid(ctx, `${path}/${key}`, `unknown input field ${key}`);
    }
  }
  const from = raw.from === undefined ? null : parseAsFilter(raw.from, `${path}/from`, ctx);
  return { schema, from };
}

function parseExportField(raw: unknown, path: string, ctx: ParseContext): OwsExport | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'export must be an object');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'as' && key !== 'schema') invalid(ctx, `${path}/${key}`, `unknown export field ${key}`);
  }
  if ('schema' in raw && !isPlain(raw.schema)) invalid(ctx, `${path}/schema`, 'export schema must be an object');
  if (!('as' in raw)) {
    invalid(ctx, path, 'export must declare as');
    return null;
  }
  if (typeof raw.as === 'string') {
    const as = parseOwsExprText(raw.as, `${path}/as`, ctx);
    return as === null ? null : { as, merge: false };
  }
  if (isPlain(raw.as)) {
    return {
      as: { kind: 'object', entries: parseValueMap(raw.as, `${path}/as`, ctx) },
      merge: true,
    };
  }
  invalid(ctx, `${path}/as`, 'export.as must be a string or object');
  return null;
}

function parseCommon(item: TaskItem, names: ReadonlySet<string>, ctx: ParseContext): Omit<OwsTaskBase, 'name'> {
  const { body, path } = item;
  let when: OwsExpr | null = null;
  if (body.if !== undefined) when = parseExpressionField(body.if, `${path}/if`, ctx);
  let then: OwsFlow | null = null;
  if (body.then !== undefined) then = parseFlow(body.then, `${path}/then`, names, ctx);
  let output: OwsValue | null = null;
  if (body.output !== undefined) output = parseOutput(body.output, `${path}/output`, ctx);
  let input: OwsInput | null = null;
  if (body.input !== undefined) input = parseInputField(body.input, `${path}/input`, ctx);
  let exported: OwsExport | null = null;
  if (body.export !== undefined) exported = parseExportField(body.export, `${path}/export`, ctx);
  return { when, then, output, input, export: exported };
}

function parseSwitch(body: Record<string, unknown>, path: string, names: ReadonlySet<string>, ctx: ParseContext): OwsSwitchTask {
  const raw = body.switch;
  const cases: OwsSwitchCase[] = [];
  let fallback: OwsFlow | null = null;
  if (!Array.isArray(raw) || raw.length === 0) {
    invalid(ctx, `${path}/switch`, 'switch must be a non-empty array of cases');
    return { ...baseDefaults(), kind: 'switch', cases, fallback };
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
  return { ...baseDefaults(), kind: 'switch', cases, fallback };
}

const DURATION_SCALE: Readonly<Record<string, number>> = Object.freeze({
  days: 86_400_000,
  hours: 3_600_000,
  minutes: 60_000,
  seconds: 1_000,
  milliseconds: 1,
});

/** Resolve a spec `duration` object into milliseconds. */
function parseDurationField(raw: unknown, path: string, ctx: ParseContext): number | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'duration must be an object of time fields');
    return null;
  }
  let total = 0;
  let failed = false;
  for (const [key, value] of Object.entries(raw)) {
    const scale = DURATION_SCALE[key];
    if (scale === undefined) {
      invalid(ctx, `${path}/${key}`, `unknown duration field ${key}`);
      failed = true;
      continue;
    }
    if (!Number.isInteger(value) || (value as number) < 0) {
      invalid(ctx, `${path}/${key}`, 'duration field must be a non-negative integer');
      failed = true;
      continue;
    }
    total += (value as number) * scale;
  }
  return failed ? null : total;
}

function checkFields(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  ctx: ParseContext,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) invalid(ctx, `${path}/${key}`, `unknown field ${key}`);
  }
}

function parseRetryPolicy(raw: unknown, path: string, ctx: ParseContext): OwsRetryPolicy | null {
  if (typeof raw === 'string') {
    if (raw === '') {
      invalid(ctx, path, 'retry policy name must be a non-empty string');
      return null;
    }
    const policy = getOwn(ctx.use.retries, raw) as OwsRetryPolicy | undefined;
    if (policy === undefined) {
      invalid(ctx, path, `retry policy ${raw} is not defined in use.retries`);
      return null;
    }
    return policy;
  }
  if (!isPlain(raw)) {
    invalid(ctx, path, 'catch.retry must be a retry policy object');
    return null;
  }
  checkFields(raw, ['when', 'exceptWhen', 'delay', 'limit', 'backoff', 'jitter'], path, ctx);
  const delayMs = raw.delay === undefined ? null : parseDurationField(raw.delay, `${path}/delay`, ctx);
  let backoff: OwsBackoff | null = null;
  if (raw.backoff !== undefined) {
    if (!isPlain(raw.backoff)) invalid(ctx, `${path}/backoff`, 'backoff must be an object');
    else {
      const strategies = Object.keys(raw.backoff);
      for (const key of strategies) {
        if (!['constant', 'exponential', 'linear'].includes(key)) {
          invalid(ctx, `${path}/backoff/${key}`, `unknown backoff strategy ${key}`);
        } else if (!isPlain(raw.backoff[key])) {
          invalid(ctx, `${path}/backoff/${key}`, 'backoff strategy must be an object');
        }
      }
      const chosen = strategies.filter((key) => ['constant', 'exponential', 'linear'].includes(key));
      if (chosen.length !== 1) invalid(ctx, `${path}/backoff`, 'backoff must declare exactly one strategy');
      else backoff = chosen[0] as OwsBackoff;
    }
  }
  let maxAttempts: number | null = null;
  let maxDurationMs: number | null = null;
  if (raw.limit !== undefined) {
    if (!isPlain(raw.limit)) invalid(ctx, `${path}/limit`, 'limit must be an object');
    else {
      checkFields(raw.limit, ['attempt', 'duration'], `${path}/limit`, ctx);
      if (raw.limit.attempt !== undefined) {
        if (!isPlain(raw.limit.attempt)) invalid(ctx, `${path}/limit/attempt`, 'limit.attempt must be an object');
        else {
          checkFields(raw.limit.attempt, ['count', 'duration'], `${path}/limit/attempt`, ctx);
          if (raw.limit.attempt.count !== undefined) {
            const count = raw.limit.attempt.count;
            if (!Number.isInteger(count) || (count as number) < 1) {
              invalid(ctx, `${path}/limit/attempt/count`, 'attempt.count must be a positive integer');
            } else maxAttempts = count as number;
          }
          if (raw.limit.attempt.duration !== undefined) {
            const ms = parseDurationField(raw.limit.attempt.duration, `${path}/limit/attempt/duration`, ctx);
            if (ms !== null) maxDurationMs = ms;
          }
        }
      }
      if (raw.limit.duration !== undefined) {
        const ms = parseDurationField(raw.limit.duration, `${path}/limit/duration`, ctx);
        if (ms !== null && (maxDurationMs === null || ms < maxDurationMs)) maxDurationMs = ms;
      }
    }
  }
  let jitterMs: readonly [number, number] | null = null;
  if (raw.jitter !== undefined) {
    if (!isPlain(raw.jitter)) invalid(ctx, `${path}/jitter`, 'jitter must be an object');
    else {
      checkFields(raw.jitter, ['from', 'to'], `${path}/jitter`, ctx);
      if (raw.jitter.from === undefined) invalid(ctx, `${path}/jitter/from`, 'jitter.from is required');
      if (raw.jitter.to === undefined) invalid(ctx, `${path}/jitter/to`, 'jitter.to is required');
      const from = raw.jitter.from === undefined ? null : parseDurationField(raw.jitter.from, `${path}/jitter/from`, ctx);
      const to = raw.jitter.to === undefined ? null : parseDurationField(raw.jitter.to, `${path}/jitter/to`, ctx);
      if (from !== null && to !== null) {
        if (from > to) invalid(ctx, `${path}/jitter`, 'jitter.from must not exceed jitter.to');
        else jitterMs = [from, to];
      }
    }
  }
  const when = raw.when === undefined ? null : parseExpressionField(raw.when, `${path}/when`, ctx);
  const exceptWhen = raw.exceptWhen === undefined ? null : parseExpressionField(raw.exceptWhen, `${path}/exceptWhen`, ctx);
  return { delayMs, backoff, maxAttempts, maxDurationMs, jitterMs, when, exceptWhen };
}

function parseCatch(raw: unknown, path: string, names: ReadonlySet<string>, ctx: ParseContext): OwsCatch | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'try.catch must be an object');
    return null;
  }
  const UNSUPPORTED_CATCH: Readonly<Record<string, string>> = {
    when: 'catch-when',
    exceptWhen: 'catch-exceptWhen',
  };
  for (const key of Object.keys(raw)) {
    if (['errors', 'as', 'do', 'then', 'retry'].includes(key)) continue;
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
  const retry = raw.retry === undefined ? null : parseRetryPolicy(raw.retry, `${path}/retry`, ctx);
  const tasks = raw.do === undefined ? [] : parseTasks(raw.do, `${path}/do`, ctx);
  const then = raw.then === undefined ? null : parseFlow(raw.then, `${path}/then`, names, ctx);
  return { bind: typeof bind === 'string' ? bind : 'error', filterType, filterStatus, retry, tasks, then };
}

const ISO_DURATION = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

function parseWaitDuration(raw: unknown, path: string, ctx: ParseContext): number | null {
  if (raw === undefined) {
    invalid(ctx, path, 'wait duration is required');
    return null;
  }
  if (typeof raw === 'string') {
    const match = ISO_DURATION.exec(raw);
    if (match === null) {
      invalid(ctx, path, 'wait duration must be an ISO 8601 duration');
      return null;
    }
    const [, weeks, days, hours, minutes, seconds] = match;
    if (weeks === undefined && days === undefined && hours === undefined && minutes === undefined && seconds === undefined) {
      invalid(ctx, path, 'wait duration must be an ISO 8601 duration');
      return null;
    }
    return (
      (weeks === undefined ? 0 : Number(weeks) * 7 * 86_400_000) +
      (days === undefined ? 0 : Number(days) * 86_400_000) +
      (hours === undefined ? 0 : Number(hours) * 3_600_000) +
      (minutes === undefined ? 0 : Number(minutes) * 60_000) +
      (seconds === undefined ? 0 : Math.round(Number(seconds) * 1000))
    );
  }
  return parseDurationField(raw, path, ctx);
}

const RUN_FORMS = ['container', 'script', 'shell', 'workflow'] as const;
const RUN_RETURNS: readonly string[] = ['stdout', 'stderr', 'code', 'all', 'none'];

function stringList(raw: unknown, path: string, ctx: ParseContext): string[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    invalid(ctx, path, 'expected an array of strings');
    return [];
  }
  return raw as string[];
}

function stringMap(raw: unknown, path: string, ctx: ParseContext): Array<readonly [string, string]> {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'expected an object of strings');
    return [];
  }
  const entries: Array<readonly [string, string]> = [];
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') invalid(ctx, `${path}/${key}`, 'expected a string value');
    else entries.push([key, value]);
  }
  return entries;
}

function parseRunContainer(raw: unknown, path: string, ctx: ParseContext): OwsRunContainerSpec | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'run.container must be an object');
    return null;
  }
  checkFields(raw, [
    'image', 'name', 'command', 'ports', 'volumes', 'environment', 'stdin', 'arguments', 'lifetime', 'pullPolicy',
  ], path, ctx);
  if (typeof raw.image !== 'string' || raw.image === '') {
    invalid(ctx, `${path}/image`, 'run.container.image must be a non-empty string');
    return null;
  }
  const name = raw.name === undefined ? null : parseValue(raw.name, `${path}/name`, ctx);
  let command: string | null = null;
  if (raw.command !== undefined) {
    if (typeof raw.command !== 'string') invalid(ctx, `${path}/command`, 'run.container.command must be a string');
    else command = raw.command;
  }
  const stdin = raw.stdin === undefined ? null : parseValue(raw.stdin, `${path}/stdin`, ctx);
  const args = raw.arguments === undefined ? [] : stringList(raw.arguments, `${path}/arguments`, ctx);
  const environment = raw.environment === undefined ? [] : parseValueMap(raw.environment, `${path}/environment`, ctx);
  const ports = raw.ports === undefined ? [] : stringMap(raw.ports, `${path}/ports`, ctx);
  const volumes = raw.volumes === undefined ? [] : stringMap(raw.volumes, `${path}/volumes`, ctx);
  let cleanup: OwsContainerCleanup = 'never';
  let cleanupAfterMs = 0;
  if (raw.lifetime !== undefined) {
    if (!isPlain(raw.lifetime)) {
      invalid(ctx, `${path}/lifetime`, 'run.container.lifetime must be an object');
    } else {
      const lifetime = raw.lifetime;
      checkFields(lifetime, ['cleanup', 'after'], `${path}/lifetime`, ctx);
      if (lifetime.cleanup !== undefined) {
        if (lifetime.cleanup === 'always' || lifetime.cleanup === 'never' || lifetime.cleanup === 'eventually') {
          cleanup = lifetime.cleanup;
        } else {
          invalid(ctx, `${path}/lifetime/cleanup`, 'run.container.lifetime.cleanup must be one of always, never, eventually');
        }
      }
      if (lifetime.after !== undefined) {
        const after = parseDurationField(lifetime.after, `${path}/lifetime/after`, ctx);
        if (after !== null) cleanupAfterMs = after;
      }
      if (cleanup === 'eventually' && lifetime.after === undefined) {
        invalid(ctx, `${path}/lifetime/after`, 'run.container.lifetime.after is required when cleanup is eventually');
      }
    }
  }
  let pullPolicy: OwsPullPolicy = 'ifNotPresent';
  if (raw.pullPolicy !== undefined) {
    if (raw.pullPolicy === 'ifNotPresent' || raw.pullPolicy === 'always' || raw.pullPolicy === 'never') {
      pullPolicy = raw.pullPolicy;
    } else {
      invalid(ctx, `${path}/pullPolicy`, 'run.container.pullPolicy must be one of ifNotPresent, always, never');
    }
  }
  return {
    image: raw.image, name, command, arguments: args, stdin, environment, ports, volumes,
    pullPolicy, cleanup, cleanupAfterMs,
  };
}

function parseRunScript(raw: unknown, path: string, ctx: ParseContext): OwsRunScriptSpec | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'run.script must be an object');
    return null;
  }
  checkFields(raw, ['language', 'code', 'source', 'stdin', 'arguments', 'environment'], path, ctx);
  if (raw.source !== undefined) {
    unsupported(ctx, `${path}/source`, 'script-source', 'run.script.source is not supported');
    return null;
  }
  if (raw.language !== 'js' && raw.language !== 'python') {
    invalid(ctx, `${path}/language`, 'run.script.language must be js or python');
    return null;
  }
  if (typeof raw.code !== 'string' || raw.code === '') {
    invalid(ctx, `${path}/code`, 'run.script.code must be a non-empty string');
    return null;
  }
  const stdin = raw.stdin === undefined ? null : parseValue(raw.stdin, `${path}/stdin`, ctx);
  const args = raw.arguments === undefined ? [] : parseValueMap(raw.arguments, `${path}/arguments`, ctx);
  for (const [key] of args) {
    if (!isScriptArgumentName(key)) invalid(ctx, `${path}/arguments/${key}`, 'script argument must be a portable variable name');
  }
  const environment = raw.environment === undefined ? [] : parseValueMap(raw.environment, `${path}/environment`, ctx);
  return { language: raw.language, code: raw.code, stdin, arguments: args, environment };
}

function parseRunShell(raw: unknown, path: string, ctx: ParseContext): OwsRunShellSpec | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'run.shell must be an object');
    return null;
  }
  checkFields(raw, ['command', 'stdin', 'arguments', 'directory', 'environment'], path, ctx);
  if (typeof raw.command !== 'string' || raw.command === '') {
    invalid(ctx, `${path}/command`, 'run.shell.command must be a non-empty string');
    return null;
  }
  const stdin = raw.stdin === undefined ? null : parseValue(raw.stdin, `${path}/stdin`, ctx);
  const args = raw.arguments === undefined ? [] : stringList(raw.arguments, `${path}/arguments`, ctx);
  let directory: string | null = null;
  if (raw.directory !== undefined) {
    if (typeof raw.directory !== 'string' || raw.directory === '') {
      invalid(ctx, `${path}/directory`, 'run.shell.directory must be a non-empty string');
    } else {
      directory = raw.directory;
    }
  }
  const environment = raw.environment === undefined ? [] : parseValueMap(raw.environment, `${path}/environment`, ctx);
  return { command: raw.command, stdin, arguments: args, directory, environment };
}

function parseRunWorkflow(raw: unknown, path: string, ctx: ParseContext): OwsRunWorkflowSpec | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'run.workflow must be an object');
    return null;
  }
  checkFields(raw, ['namespace', 'name', 'version', 'input'], path, ctx);
  for (const key of ['namespace', 'name'] as const) {
    if (typeof raw[key] !== 'string' || raw[key] === '') {
      invalid(ctx, `${path}/${key}`, `run.workflow.${key} must be a non-empty string`);
      return null;
    }
  }
  let version = 'latest';
  if (raw.version !== undefined) {
    if (typeof raw.version !== 'string' || raw.version === '') {
      invalid(ctx, `${path}/version`, 'run.workflow.version must be a non-empty string');
    } else {
      version = raw.version;
    }
  }
  const input = raw.input === undefined ? null : parseValue(raw.input, `${path}/input`, ctx);
  return {
    namespace: raw.namespace as string,
    name: raw.name as string,
    version,
    input,
  };
}

function parseRunTask(
  body: Record<string, unknown>,
  path: string,
  base: Omit<OwsTaskBase, 'name'>,
  name: string,
  ctx: ParseContext,
): OwsRunTask {
  const run = body.run;
  if (!isPlain(run)) {
    invalid(ctx, `${path}/run`, 'run must be an object');
    return { kind: 'run', ...base, name, form: 'shell', container: null, script: null, shell: null, workflow: null, awaitCompletion: true, returnMode: 'stdout' };
  }
  checkFields(run, ['container', 'script', 'shell', 'workflow', 'await', 'return'], `${path}/run`, ctx);
  const forms = RUN_FORMS.filter((form) => run[form] !== undefined);
  if (forms.length !== 1) {
    invalid(ctx, `${path}/run`, 'run must declare exactly one of container, script, shell or workflow');
    return { kind: 'run', ...base, name, form: 'shell', container: null, script: null, shell: null, workflow: null, awaitCompletion: true, returnMode: 'stdout' };
  }
  let awaitCompletion = true;
  if (run.await !== undefined) {
    if (typeof run.await !== 'boolean') invalid(ctx, `${path}/run/await`, 'run.await must be a boolean');
    else awaitCompletion = run.await;
  }
  let returnMode: OwsRunReturn = 'stdout';
  if (run.return !== undefined) {
    if (typeof run.return !== 'string' || !RUN_RETURNS.includes(run.return)) {
      invalid(ctx, `${path}/run/return`, 'run.return must be one of stdout, stderr, code, all, none');
    } else {
      returnMode = run.return as OwsRunReturn;
    }
  }
  const form = forms[0]!;
  if (form === 'container') {
    const container = parseRunContainer(run.container, `${path}/run/container`, ctx);
    return { kind: 'run', ...base, name, form, container, script: null, shell: null, workflow: null, awaitCompletion, returnMode };
  }
  if (form === 'script') {
    const script = parseRunScript(run.script, `${path}/run/script`, ctx);
    return { kind: 'run', ...base, name, form, container: null, script, shell: null, workflow: null, awaitCompletion, returnMode };
  }
  if (form === 'shell') {
    const shell = parseRunShell(run.shell, `${path}/run/shell`, ctx);
    return { kind: 'run', ...base, name, form, container: null, script: null, shell, workflow: null, awaitCompletion, returnMode };
  }
  const workflow = parseRunWorkflow(run.workflow, `${path}/run/workflow`, ctx);
  return { kind: 'run', ...base, name, form, container: null, script: null, shell: null, workflow, awaitCompletion, returnMode };
}

const EVENT_READS: readonly OwsEventRead[] = ['data', 'envelope', 'raw'];
const EXTEND_TARGETS: readonly OwsExtendTarget[] = [
  'call', 'composite', 'emit', 'for', 'listen', 'raise', 'run', 'set', 'switch', 'try', 'wait', 'all',
];
const EMPTY_STRATEGY: OwsEventConsumptionStrategy = Object.freeze({
  mode: 'any', filters: Object.freeze([]), untilExpression: null, untilStrategy: null,
});

function regexLiteralParts(text: string): { readonly source: string; readonly flags: string } | null {
  if (text.length < 2 || !text.startsWith('/')) return null;
  const last = text.lastIndexOf('/');
  if (last <= 0) return null;
  const flags = text.slice(last + 1);
  if (!/^[a-z]*$/.test(flags)) return null;
  return { source: text.slice(1, last), flags };
}

function parseEventFilter(raw: unknown, path: string, ctx: ParseContext): OwsEventFilter | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'event filter must be an object');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'with' && key !== 'correlate') invalid(ctx, `${path}/${key}`, `unknown event filter field ${key}`);
  }
  if (!isPlain(raw.with) || Object.keys(raw.with).length === 0) {
    invalid(ctx, `${path}/with`, 'event filter must declare at least one with property');
    return null;
  }
  const entries = parseValueMap(raw.with, `${path}/with`, ctx);
  for (const [key, value] of entries) {
    if (value.kind !== 'literal' || typeof value.value !== 'string') continue;
    const parts = regexLiteralParts(value.value);
    if (parts === null) continue;
    try {
      new RegExp(parts.source, parts.flags);
    } catch {
      invalid(ctx, `${path}/with/${key}`, 'invalid regular expression');
    }
  }
  const correlate: Array<readonly [string, OwsCorrelation]> = [];
  if (raw.correlate !== undefined) {
    if (!isPlain(raw.correlate)) {
      invalid(ctx, `${path}/correlate`, 'correlate must be an object');
    } else {
      for (const [name, entry] of Object.entries(raw.correlate)) {
        const at = `${path}/correlate/${name}`;
        if (!isPlain(entry)) {
          invalid(ctx, at, 'correlation must be an object');
          continue;
        }
        for (const key of Object.keys(entry)) {
          if (key !== 'from' && key !== 'expect') invalid(ctx, `${at}/${key}`, `unknown correlation field ${key}`);
        }
        if (typeof entry.from !== 'string' || entry.from === '') {
          invalid(ctx, `${at}/from`, 'correlation.from must be a non-empty expression');
          continue;
        }
        const from = parseOwsExprText(entry.from, `${at}/from`, ctx);
        if (from === null) continue;
        const expect = entry.expect === undefined ? null : parseValue(entry.expect, `${at}/expect`, ctx);
        correlate.push([name, { from, expect }]);
      }
    }
  }
  return { with: entries, correlate };
}

function parseEventConsumptionStrategy(
  raw: unknown,
  path: string,
  ctx: ParseContext,
  nested: boolean,
): OwsEventConsumptionStrategy | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'event consumption strategy must be an object');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!['all', 'any', 'one', 'until'].includes(key)) {
      invalid(ctx, `${path}/${key}`, `unknown event consumption field ${key}`);
    }
  }
  const modes = (['all', 'any', 'one'] as const).filter((mode) => raw[mode] !== undefined);
  if (modes.length !== 1) {
    invalid(ctx, path, 'event consumption strategy must declare exactly one of all, any or one');
    return null;
  }
  const mode = modes[0]!;
  const filters: OwsEventFilter[] = [];
  if (mode === 'one') {
    const filter = parseEventFilter(raw.one, `${path}/one`, ctx);
    if (filter !== null) filters.push(filter);
  } else {
    const list = raw[mode];
    if (!Array.isArray(list)) {
      invalid(ctx, `${path}/${mode}`, `event consumption ${mode} must be an array`);
    } else {
      if (mode === 'all' && list.length === 0) invalid(ctx, `${path}/all`, 'event consumption all must not be empty');
      list.forEach((entry, index) => {
        const filter = parseEventFilter(entry, `${path}/${mode}/${index}`, ctx);
        if (filter !== null) filters.push(filter);
      });
    }
  }
  let untilExpression: OwsExpr | null = null;
  let untilStrategy: OwsEventConsumptionStrategy | null = null;
  if (mode === 'any' && raw.until !== undefined) {
    if (nested) {
      invalid(ctx, `${path}/until`, 'nested until strategy is not allowed');
    } else if (typeof raw.until === 'string') {
      untilExpression = parseOwsExprText(raw.until, `${path}/until`, ctx);
    } else if (isPlain(raw.until)) {
      untilStrategy = parseEventConsumptionStrategy(raw.until, `${path}/until`, ctx, true);
    } else {
      invalid(ctx, `${path}/until`, 'until must be an expression string or an event consumption strategy');
    }
  }
  return { mode, filters, untilExpression, untilStrategy };
}

function parseSubscriptionIterator(
  raw: unknown,
  path: string,
  ctx: ParseContext,
): OwsSubscriptionIterator | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'listen.foreach must be an object');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!['item', 'at', 'do', 'output', 'export'].includes(key)) {
      invalid(ctx, `${path}/${key}`, `unknown foreach field ${key}`);
    }
  }
  let item = 'item';
  if (raw.item !== undefined) {
    if (typeof raw.item !== 'string' || raw.item === '') invalid(ctx, `${path}/item`, 'foreach.item must be a non-empty string');
    else item = raw.item;
  }
  let at = 'index';
  if (raw.at !== undefined) {
    if (typeof raw.at !== 'string' || raw.at === '') invalid(ctx, `${path}/at`, 'foreach.at must be a non-empty string');
    else at = raw.at;
  }
  const tasks = raw.do === undefined ? [] : parseTasks(raw.do, `${path}/do`, ctx);
  const output = raw.output === undefined ? null : parseOutput(raw.output, `${path}/output`, ctx);
  const exported = raw.export === undefined ? null : parseExportField(raw.export, `${path}/export`, ctx);
  return { item, at, tasks, output, export: exported };
}

function parseListenTask(
  body: Record<string, unknown>,
  path: string,
  base: OwsTaskBase,
  ctx: ParseContext,
): OwsListenTask {
  const raw = body.listen;
  const fallback: OwsListenTask = { kind: 'listen', ...base, strategy: EMPTY_STRATEGY, read: 'data', foreach: null };
  if (!isPlain(raw)) {
    invalid(ctx, `${path}/listen`, 'listen must be an object');
    return fallback;
  }
  for (const key of Object.keys(raw)) {
    if (!['to', 'read', 'foreach'].includes(key)) invalid(ctx, `${path}/listen/${key}`, `unknown listen field ${key}`);
  }
  let strategy: OwsEventConsumptionStrategy | null = null;
  if (raw.to === undefined) {
    invalid(ctx, `${path}/listen/to`, 'listen.to is required');
  } else {
    strategy = parseEventConsumptionStrategy(raw.to, `${path}/listen/to`, ctx, false);
  }
  let read: OwsEventRead = 'data';
  if (raw.read !== undefined) {
    if (typeof raw.read !== 'string' || !EVENT_READS.includes(raw.read as OwsEventRead)) {
      invalid(ctx, `${path}/listen/read`, 'listen.read must be data, envelope or raw');
    } else {
      read = raw.read as OwsEventRead;
    }
  }
  let foreach: OwsSubscriptionIterator | null = null;
  if (raw.foreach !== undefined && body.foreach !== undefined) {
    invalid(ctx, `${path}/foreach`, 'listen foreach must be declared once');
  } else if (body.foreach !== undefined) {
    foreach = parseSubscriptionIterator(body.foreach, `${path}/foreach`, ctx);
  } else if (raw.foreach !== undefined) {
    foreach = parseSubscriptionIterator(raw.foreach, `${path}/foreach`, ctx);
  }
  return { kind: 'listen', ...base, strategy: strategy ?? EMPTY_STRATEGY, read, foreach };
}

function parseSchedule(raw: unknown, path: string, ctx: ParseContext): OwsSchedule | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'schedule must be an object');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!['every', 'cron', 'after', 'on', 'read'].includes(key)) {
      invalid(ctx, `${path}/${key}`, `unknown schedule field ${key}`);
    }
  }
  const triggers = (['every', 'cron', 'after', 'on'] as const).filter((key) => raw[key] !== undefined);
  if (triggers.length !== 1) {
    invalid(ctx, path, 'schedule must declare exactly one of every, cron, after or on');
    return null;
  }
  const trigger = triggers[0]!;
  let read: OwsEventRead = 'data';
  if (raw.read !== undefined) {
    if (trigger !== 'on') {
      invalid(ctx, `${path}/read`, 'schedule.read is only allowed with schedule.on');
    } else if (typeof raw.read !== 'string' || !EVENT_READS.includes(raw.read as OwsEventRead)) {
      invalid(ctx, `${path}/read`, 'schedule.read must be data, envelope or raw');
    } else {
      read = raw.read as OwsEventRead;
    }
  }
  if (trigger === 'cron') {
    if (typeof raw.cron !== 'string' || !isValidCronExpression(raw.cron)) {
      invalid(ctx, `${path}/cron`, 'schedule.cron must be a five-field cron expression');
      return null;
    }
    return { kind: 'cron', expression: raw.cron };
  }
  if (trigger === 'on') {
    const strategy = parseEventConsumptionStrategy(raw.on, `${path}/on`, ctx, false);
    return strategy === null ? null : { kind: 'on', strategy, read };
  }
  const durationMs = parseWaitDuration(raw[trigger], `${path}/${trigger}`, ctx);
  if (durationMs === null) return null;
  return trigger === 'every' ? { kind: 'every', durationMs } : { kind: 'after', durationMs };
}

function parseWorkflowTimeout(raw: unknown, path: string, ctx: ParseContext): number | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'timeout must be an object');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'after') invalid(ctx, `${path}/${key}`, `unknown timeout field ${key}`);
  }
  if (raw.after === undefined) {
    invalid(ctx, `${path}/after`, 'timeout.after is required');
    return null;
  }
  return parseWaitDuration(raw.after, `${path}/after`, ctx);
}

function parseExtendTarget(raw: unknown, path: string, ctx: ParseContext): OwsExtendTarget {
  if (typeof raw !== 'string' || !EXTEND_TARGETS.includes(raw as OwsExtendTarget)) {
    invalid(ctx, path, 'extend must name a supported task type or all');
    return 'all';
  }
  return raw as OwsExtendTarget;
}

function parseExtensionDef(raw: unknown, path: string, ctx: ParseContext): OwsExtensionDef | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'extension must be an object');
    return null;
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1) {
    invalid(ctx, path, 'extension entry must map exactly one extension name');
    return null;
  }
  const name = keys[0]!;
  const spec = raw[name];
  if (!isPlain(spec)) {
    invalid(ctx, `${path}/${name}`, 'extension body must be an object');
    return null;
  }
  const at = `${path}/${name}`;
  for (const key of Object.keys(spec)) {
    if (!['extend', 'when', 'before', 'after'].includes(key)) invalid(ctx, `${at}/${key}`, `unknown extension field ${key}`);
  }
  if (spec.extend === undefined) {
    invalid(ctx, `${at}/extend`, 'extension.extend is required');
    return null;
  }
  const extend = parseExtendTarget(spec.extend, `${at}/extend`, ctx);
  const when = spec.when === undefined ? null : parseExpressionField(spec.when, `${at}/when`, ctx);
  const before = spec.before === undefined ? [] : parseTasks(spec.before, `${at}/before`, ctx);
  const after = spec.after === undefined ? [] : parseTasks(spec.after, `${at}/after`, ctx);
  return { name, extend, when, before, after };
}

function parseExtensions(raw: unknown, path: string, ctx: ParseContext): OwsExtensionDef[] {
  if (!Array.isArray(raw)) {
    invalid(ctx, path, 'use.extensions must be an array');
    return [];
  }
  const names = new Set<string>();
  const out: OwsExtensionDef[] = [];
  raw.forEach((entry, index) => {
    const def = parseExtensionDef(entry, `${path}/${index}`, ctx);
    if (def === null) return;
    if (names.has(def.name)) {
      invalid(ctx, `${path}/${index}`, `duplicate extension ${def.name}`);
      return;
    }
    names.add(def.name);
    out.push(def);
  });
  return out;
}

function parseTask(item: TaskItem, names: ReadonlySet<string>, ctx: ParseContext): OwsTask {
  const { name, body, path } = item;
  const detected = OWS_SUPPORTED_KINDS.filter((kind) => kind in body);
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
  const supported = kinds[0]!;
  const common = parseCommon(item, names, ctx);
  for (const key of Object.keys(body)) {
    if (key === supported || SHARED_FIELDS.has(key)) continue;
    if (supported === 'call' && key === 'with') continue;
    if (supported === 'for' && (key === 'while' || key === 'do')) continue;
    if (supported === 'try' && key === 'catch') continue;
    if (supported === 'listen' && key === 'foreach') continue;
    const tag = UNSUPPORTED_FIELDS[key];
    if (tag !== undefined) unsupported(ctx, `${path}/${key}`, tag, `task field ${key} is not supported`);
    else invalid(ctx, `${path}/${key}`, `unknown task field ${key}`);
  }
  const base = { name, ...common };
  switch (supported) {
    case 'set': {
      if (typeof body.set === 'string') {
        const direct = parseOwsExprText(body.set, `${path}/set`, ctx);
        return { kind: 'set', ...base, bindings: [], direct };
      }
      if (!isPlain(body.set)) {
        invalid(ctx, `${path}/set`, 'set must be an object of bindings');
        return placeholder(name);
      }
      return { kind: 'set', ...base, bindings: parseValueMap(body.set, `${path}/set`, ctx), direct: null };
    }
    case 'call': {
      if (typeof body.call !== 'string' || body.call === '') {
        invalid(ctx, `${path}/call`, 'call must name a function');
        return placeholder(name);
      }
      const args = body.with === undefined ? [] : parseValueMap(body.with, `${path}/with`, ctx);
      const component = getOwn(ctx.use.functions, body.call) as OwsFunctionDef | undefined;
      if (component === undefined) return { kind: 'call', ...base, target: body.call, args, catalog: null };
      return {
        kind: 'call', ...base,
        target: component.call,
        args: component.args,
        catalog: { name: body.call, args },
      };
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
      if (!isPlain(spec)) {
        invalid(ctx, `${path}/raise/error`, 'raise must declare an error object');
        return placeholder(name);
      }
      for (const key of Object.keys(spec)) {
        if (key !== 'error') invalid(ctx, `${path}/raise/${key}`, `unknown raise field ${key}`);
      }
      if (typeof spec.error === 'string') {
        if (spec.error === '') {
          invalid(ctx, `${path}/raise/error`, 'error reference must be a non-empty string');
          return placeholder(name);
        }
        const def = getOwn(ctx.use.errors, spec.error) as OwsErrorDef | undefined;
        if (def === undefined) {
          invalid(ctx, `${path}/raise/error`, `error ${spec.error} is not defined in use.errors`);
          return placeholder(name);
        }
        return { kind: 'raise', ...base, errorType: def.type, status: def.status, title: def.title, detail: def.detail };
      }
      if (!isPlain(spec.error)) {
        invalid(ctx, `${path}/raise/error`, 'raise must declare an error object');
        return placeholder(name);
      }
      const def = parseErrorDef(spec.error, `${path}/raise/error`, ctx);
      if (def === null) return placeholder(name);
      return { kind: 'raise', ...base, errorType: def.type, status: def.status, title: def.title, detail: def.detail };
    }
    case 'wait': {
      const durationMs = parseWaitDuration(body.wait, `${path}/wait`, ctx);
      if (durationMs === null) return placeholder(name);
      return { kind: 'wait', ...base, durationMs };
    }
    case 'listen':
      return parseListenTask(body, path, base, ctx);
    case 'run':
      return parseRunTask(body, path, base, name, ctx);
    case 'fork': {
      const spec = body.fork;
      if (!isPlain(spec)) {
        invalid(ctx, `${path}/fork`, 'fork must be an object');
        return placeholder(name);
      }
      for (const key of Object.keys(spec)) {
        if (key !== 'compete' && key !== 'branches') {
          invalid(ctx, `${path}/fork/${key}`, `unknown fork field ${key}`);
        }
      }
      let compete = false;
      if (spec.compete !== undefined) {
        if (typeof spec.compete !== 'boolean') invalid(ctx, `${path}/fork/compete`, 'fork.compete must be a boolean');
        else compete = spec.compete;
      }
      if (spec.branches === undefined) {
        invalid(ctx, `${path}/fork/branches`, 'fork.branches is required');
        return placeholder(name);
      }
      const branches = parseTasks(spec.branches, `${path}/fork/branches`, ctx);
      if (Array.isArray(spec.branches) && spec.branches.length === 0) {
        invalid(ctx, `${path}/fork/branches`, 'fork.branches must not be empty');
      }
      return { kind: 'fork', ...base, compete, branches };
    }
  }
}

const AUTH_SCHEMES = ['basic', 'bearer', 'digest', 'oauth2', 'oidc'] as const;
const AUTH_SCHEME_FIELDS: Readonly<Record<string, readonly string[]>> = {
  basic: ['use', 'username', 'password'],
  bearer: ['use', 'token'],
  digest: ['use', 'username', 'password'],
  oauth2: [
    'use', 'authority', 'endpoints', 'grant', 'client', 'request', 'issuers',
    'scopes', 'audiences', 'username', 'password', 'subject', 'actor',
  ],
  oidc: [
    'use', 'authority', 'endpoints', 'grant', 'client', 'request', 'issuers',
    'scopes', 'audiences', 'username', 'password', 'subject', 'actor',
  ],
};

function parseErrorDef(raw: unknown, path: string, ctx: ParseContext): OwsErrorDef | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'error definition must be an object');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!['type', 'status', 'title', 'detail'].includes(key)) {
      invalid(ctx, `${path}/${key}`, `unknown error field ${key}`);
    }
  }
  if (typeof raw.type !== 'string' || raw.type === '') {
    invalid(ctx, `${path}/type`, 'error type must be a non-empty string');
    return null;
  }
  let status = 500;
  if (raw.status !== undefined) {
    if (typeof raw.status !== 'number') invalid(ctx, `${path}/status`, 'error status must be a number');
    else status = raw.status;
  }
  let title = raw.type;
  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string') invalid(ctx, `${path}/title`, 'error title must be a string');
    else title = raw.title;
  }
  const detail = raw.detail !== undefined ? parseValue(raw.detail, `${path}/detail`, ctx) : null;
  return { type: raw.type, status, title, detail };
}

function parseFunctionDef(raw: unknown, path: string, ctx: ParseContext): OwsFunctionDef | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'function definition must be an object');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'call' && key !== 'with' && key !== 'input') {
      invalid(ctx, `${path}/${key}`, `unknown function field ${key}`);
    }
  }
  if (typeof raw.call !== 'string' || raw.call === '') {
    invalid(ctx, `${path}/call`, 'function call must name a function');
    return null;
  }
  let schema: unknown = null;
  if (raw.input !== undefined) {
    if (!isPlain(raw.input)) invalid(ctx, `${path}/input`, 'function input must be an object');
    else {
      for (const key of Object.keys(raw.input)) {
        if (key !== 'schema') invalid(ctx, `${path}/input/${key}`, `unknown function input field ${key}`);
      }
      if (raw.input.schema !== undefined) {
        if (!isPlain(raw.input.schema)) invalid(ctx, `${path}/input/schema`, 'function input schema must be an object');
        else schema = raw.input.schema;
      }
    }
  }
  const args = raw.with === undefined ? [] : parseValueMap(raw.with, `${path}/with`, ctx);
  return { call: raw.call, args, schema };
}

function parseAuthenticationDef(
  raw: unknown,
  path: string,
  secrets: ReadonlySet<string>,
  ctx: ParseContext,
): OwsAuthenticationDef | null {
  if (!isPlain(raw)) {
    invalid(ctx, path, 'authentication definition must be an object');
    return null;
  }
  const schemes: string[] = [];
  for (const key of Object.keys(raw)) {
    if (key === 'use') {
      invalid(ctx, `${path}/use`, 'use is not allowed in top-level authentication definitions');
    } else if ((AUTH_SCHEMES as readonly string[]).includes(key)) {
      schemes.push(key);
    } else {
      invalid(ctx, `${path}/${key}`, `unknown authentication scheme ${key}`);
    }
  }
  if (schemes.length !== 1) {
    invalid(ctx, path, 'authentication must declare exactly one scheme');
    return null;
  }
  const scheme = schemes[0]!;
  const config = raw[scheme];
  if (!isPlain(config)) {
    invalid(ctx, `${path}/${scheme}`, 'authentication scheme must be an object');
    return null;
  }
  const allowed = AUTH_SCHEME_FIELDS[scheme]!;
  for (const key of Object.keys(config)) {
    if (!allowed.includes(key)) {
      invalid(ctx, `${path}/${scheme}/${key}`, `unknown ${scheme} authentication field ${key}`);
    }
  }
  let secret: string | null = null;
  if (config.use !== undefined) {
    if (typeof config.use !== 'string' || config.use === '') {
      invalid(ctx, `${path}/${scheme}/use`, 'authentication use must name a secret');
    } else if (!secrets.has(config.use)) {
      invalid(ctx, `${path}/${scheme}/use`, `secret ${config.use} is not declared in use.secrets`);
    } else {
      secret = config.use;
    }
  }
  if (secret === null) {
    if (scheme === 'bearer' && config.token === undefined) {
      invalid(ctx, `${path}/bearer/token`, 'bearer authentication requires token');
    }
    if (scheme === 'basic' || scheme === 'digest') {
      if (config.username === undefined) invalid(ctx, `${path}/${scheme}/username`, `${scheme} authentication requires username`);
      if (config.password === undefined) invalid(ctx, `${path}/${scheme}/password`, `${scheme} authentication requires password`);
    }
    if ((scheme === 'oauth2' || scheme === 'oidc') && config.authority === undefined) {
      invalid(ctx, `${path}/${scheme}/authority`, `${scheme} authentication requires authority`);
    }
  }
  const entries: Array<readonly [string, OwsValue]> = [];
  for (const [key, value] of Object.entries(config)) {
    if (key === 'use') continue;
    const parsed = parseValue(value, `${path}/${scheme}/${key}`, ctx);
    if (parsed !== null) entries.push([key, parsed]);
  }
  return { scheme, secret, config: entries };
}

function parseUse(raw: unknown, ctx: ParseContext): OwsUse {
  if (raw === undefined) return OWS_EMPTY_USE;
  if (!isPlain(raw)) {
    invalid(ctx, '/use', 'use must be an object');
    return OWS_EMPTY_USE;
  }
  for (const key of Object.keys(raw)) {
    if (['retries', 'errors', 'functions', 'authentications', 'secrets', 'extensions'].includes(key)) continue;
    if (key === 'catalogs' || key === 'timeouts') {
      unsupported(ctx, `/use/${key}`, key, `use.${key} is not supported`);
    } else {
      invalid(ctx, `/use/${key}`, `unknown use field ${key}`);
    }
  }
  const secrets: string[] = [];
  if (raw.secrets !== undefined) {
    if (!Array.isArray(raw.secrets)) {
      invalid(ctx, '/use/secrets', 'use.secrets must be an array of names');
    } else {
      const seen = new Set<string>();
      raw.secrets.forEach((entry, index) => {
        const at = `/use/secrets/${index}`;
        if (typeof entry !== 'string' || entry === '') {
          invalid(ctx, at, 'secret name must be a non-empty string');
        } else if (seen.has(entry)) {
          invalid(ctx, at, `duplicate secret ${entry}`);
        } else {
          seen.add(entry);
          secrets.push(entry);
        }
      });
    }
  }
  const retries: Record<string, OwsRetryPolicy> = {};
  if (raw.retries !== undefined) {
    if (!isPlain(raw.retries)) invalid(ctx, '/use/retries', 'use.retries must be a map of retry policies');
    else {
      for (const [name, value] of Object.entries(raw.retries)) {
        const policy = parseRetryPolicy(value, `/use/retries/${name}`, ctx);
        if (policy !== null) setOwn(retries, name, policy);
      }
    }
  }
  const errors: Record<string, OwsErrorDef> = {};
  if (raw.errors !== undefined) {
    if (!isPlain(raw.errors)) invalid(ctx, '/use/errors', 'use.errors must be a map of error definitions');
    else {
      for (const [name, value] of Object.entries(raw.errors)) {
        const def = parseErrorDef(value, `/use/errors/${name}`, ctx);
        if (def !== null) setOwn(errors, name, def);
      }
    }
  }
  const functions: Record<string, OwsFunctionDef> = {};
  if (raw.functions !== undefined) {
    if (!isPlain(raw.functions)) invalid(ctx, '/use/functions', 'use.functions must be a map of function definitions');
    else {
      for (const [name, value] of Object.entries(raw.functions)) {
        const def = parseFunctionDef(value, `/use/functions/${name}`, ctx);
        if (def !== null) setOwn(functions, name, def);
      }
    }
  }
  for (const [name, def] of Object.entries(functions)) {
    if (Object.hasOwn(functions, def.call)) {
      invalid(ctx, `/use/functions/${name}/call`, `function ${name} cannot reference another reusable function`);
    }
  }
  const authentications: Record<string, OwsAuthenticationDef> = {};
  if (raw.authentications !== undefined) {
    if (!isPlain(raw.authentications)) {
      invalid(ctx, '/use/authentications', 'use.authentications must be a map of authentication definitions');
    } else {
      const declared = new Set(secrets);
      for (const [name, value] of Object.entries(raw.authentications)) {
        const def = parseAuthenticationDef(value, `/use/authentications/${name}`, declared, ctx);
        if (def !== null) setOwn(authentications, name, def);
      }
    }
  }
  return { retries, errors, functions, authentications, extensions: [], secrets };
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
    if (['document', 'do', 'input', 'use', 'schedule', 'timeout'].includes(key)) continue;
    invalid(ctx, `/${key}`, `unknown top-level field ${key}`);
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
  const baseUse = parseUse(raw.use, ctx);
  ctx.use = baseUse;
  const extensions = isPlain(raw.use) && raw.use.extensions !== undefined
    ? parseExtensions(raw.use.extensions, '/use/extensions', ctx)
    : [];
  const use: OwsUse = { ...baseUse, extensions };
  ctx.use = use;
  const schedule = raw.schedule === undefined ? null : parseSchedule(raw.schedule, '/schedule', ctx);
  const timeoutMs = raw.timeout === undefined ? null : parseWorkflowTimeout(raw.timeout, '/timeout', ctx);
  if (raw.do === undefined) {
    invalid(ctx, '/do', 'do is required');
  }
  const tasks = raw.do === undefined ? [] : parseTasks(raw.do, '/do', ctx);
  if (ctx.issues.length > 0 || document === null) return null;
  return {
    schema: OWS_SCHEMA,
    document,
    use,
    schedule,
    timeoutMs,
    tasks,
    digest: hash({ schema: OWS_SCHEMA, document, use, schedule, timeoutMs, tasks }),
  };
}

export function validateOpenWorkflowDocument(raw: unknown): OwsValidation {
  const ctx: ParseContext = { issues: [], use: OWS_EMPTY_USE };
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
  const ctx: ParseContext = { issues: [], use: OWS_EMPTY_USE };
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
  readonly dot: unknown;
  readonly context: Record<string, unknown>;
  readonly workflow: Record<string, unknown>;
  /** Descriptor of the task being extended, present only in extension guards. */
  readonly task?: unknown;
}

function exprError(message: string): never {
  const err = new WorkflowError(WORKFLOW_ERRORS.OWS_EXPRESSION, message);
  err.status = 400;
  throw err;
}

function truthy(value: unknown): boolean {
  return value !== false && value !== null && value !== undefined;
}

function collapse(values: readonly unknown[]): unknown {
  if (values.length === 0) return null;
  if (values.length === 1) return values[0];
  return [...values];
}

function jqToString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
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

function plus(left: unknown, right: unknown): unknown {
  if (left === null) return right;
  if (right === null) return left;
  if (typeof left === 'number' && typeof right === 'number') return left + right;
  if (typeof left === 'string' && typeof right === 'string') return left + right;
  if (Array.isArray(left) && Array.isArray(right)) return [...left, ...right];
  if (isPlain(left) && isPlain(right)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(left)) setOwn(out, key, value);
    for (const [key, value] of Object.entries(right)) setOwn(out, key, value);
    return out;
  }
  return exprError('operator + requires matching numbers, strings, arrays, objects or null');
}

function minus(left: unknown, right: unknown): unknown {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  return exprError('operator - requires numbers');
}

function pathBase(base: OwsPathBase, scope: EvalScope): unknown {
  switch (base) {
    case 'dot': return scope.dot;
    case 'input': return scope.input;
    case 'context': return scope.context;
    case 'workflow': return scope.workflow;
    case 'task': return scope.task ?? null;
  }
}

function evalPathStream(expr: OwsPathExpr, scope: EvalScope): unknown[] {
  const initial = pathBase(expr.base, scope);
  let values: unknown[] = [initial === undefined ? null : initial];
  for (const segment of expr.segments) {
    const next: unknown[] = [];
    for (const value of values) {
      if (segment === null) {
        if (Array.isArray(value)) next.push(...value);
        else if (isPlain(value)) next.push(...Object.values(value));
        else exprError(`cannot iterate over ${value === null ? 'null' : typeof value}`);
      } else if (typeof segment === 'number') {
        if (Array.isArray(value) && segment < value.length) next.push(value[segment] ?? null);
        else next.push(null);
      } else if (isPlain(value) && Object.hasOwn(value, segment)) {
        const member = value[segment];
        next.push(member === undefined ? null : member);
      } else {
        next.push(null);
      }
    }
    values = next;
  }
  return values;
}

function evalStream(expr: OwsExpr, scope: EvalScope): unknown[] {
  switch (expr.kind) {
    case 'literal':
      return [expr.value];
    case 'path':
      return evalPathStream(expr, scope);
    case 'empty':
      return [];
    case 'string': {
      let out = '';
      for (const part of expr.parts) {
        out += typeof part === 'string' ? part : jqToString(evalExpr(part, scope));
      }
      return [out];
    }
    case 'object-expr': {
      const out: Record<string, unknown> = {};
      for (const [key, item] of expr.entries) setOwn(out, key, evalExpr(item, scope));
      return [out];
    }
    case 'array-expr': {
      const out: unknown[] = [];
      for (const item of expr.items) out.push(...evalStream(item, scope));
      return [out];
    }
    case 'call': {
      if (expr.name === 'length') {
        const input = scope.dot;
        if (typeof input === 'string') return [input.length];
        if (Array.isArray(input)) return [input.length];
        if (isPlain(input)) return [Object.keys(input).length];
        if (input === null || input === undefined) return [0];
        return exprError('length requires a string, array, object or null');
      }
      if (expr.name === 'error') {
        if (expr.args.length === 0) return exprError(jqToString(scope.dot));
        return exprError(jqToString(evalExpr(expr.args[0]!, scope)));
      }
      const subject = scope.dot;
      const needle = evalExpr(expr.args[0]!, scope);
      if (typeof subject !== 'string' || typeof needle !== 'string') return [false];
      if (expr.name === 'startswith') return [subject.startsWith(needle)];
      if (expr.name === 'endswith') return [subject.endsWith(needle)];
      return [subject.includes(needle)];
    }
    case 'not':
      return [!truthy(evalExpr(expr.operand, scope))];
    case 'binary': {
      if (expr.op === 'and') {
        return [truthy(evalExpr(expr.left, scope)) && truthy(evalExpr(expr.right, scope))];
      }
      if (expr.op === 'or') {
        return [truthy(evalExpr(expr.left, scope)) || truthy(evalExpr(expr.right, scope))];
      }
      const left = evalExpr(expr.left, scope);
      const right = evalExpr(expr.right, scope);
      if (expr.op === '==') return [hash(left) === hash(right)];
      if (expr.op === '!=') return [hash(left) !== hash(right)];
      if (expr.op === '+') return [plus(left, right)];
      if (expr.op === '-') return [minus(left, right)];
      return [rel(left, right, expr.op)];
    }
    case 'pipe': {
      const out: unknown[] = [];
      for (const value of evalStream(expr.left, scope)) {
        out.push(...evalStream(expr.right, { ...scope, dot: value }));
      }
      return out;
    }
    case 'comma':
      return [...evalStream(expr.left, scope), ...evalStream(expr.right, scope)];
  }
}

function evalExpr(expr: OwsExpr, scope: EvalScope): unknown {
  return collapse(evalStream(expr, scope));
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
  readonly workflow: Record<string, unknown>;
  readonly use: OwsUse;
  readonly secrets: Readonly<Record<string, unknown>>;
  readonly events: OwsEvent[];
  readonly trace: OwsTraceEntry[];
  readonly functions: FunctionRegistry;
  readonly maxSteps: number;
  readonly digest: string;
  readonly defaultSource: string;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly now: () => Date;
  readonly random: () => number;
  readonly processes: OwsProcessRuntime;
  readonly resolveWorkflow: ((reference: OwsWorkflowReference) => OwsCompiled | unknown) | null;
  readonly bus: OwsEventBus;
  readonly signal: AbortSignal | null;
  depth: number;
  steps: number;
  taskContext: unknown;
}

interface ScopeOutcome {
  readonly output: unknown;
  readonly flow: 'return' | 'exit' | 'end';
}

function scopeFor(run: RunInternal, input: unknown, ...rest: [] | [unknown]): EvalScope {
  return {
    input,
    dot: rest.length === 0 ? input : rest[0],
    context: run.context,
    workflow: run.workflow,
    task: run.taskContext,
  };
}

function handlerFor(functions: FunctionRegistry, name: string): GlobalFunction | null {
  const entry = functions[name];
  if (typeof entry === 'function') return entry;
  if (typeof entry === 'object' && entry !== null && typeof entry.handler === 'function') return entry.handler;
  return null;
}

// The runtime tags the innermost task path on an error object without
// copying it, so a rethrow never loses the origin that first saw the fault.
const ERROR_INSTANCES = new WeakMap<object, string>();

function tagInstance(err: unknown, instance: string): unknown {
  if (typeof err === 'object' && err !== null && !ERROR_INSTANCES.has(err)) {
    ERROR_INSTANCES.set(err, instance);
  }
  return err;
}

function instanceOf(err: unknown): string {
  return typeof err === 'object' && err !== null ? (ERROR_INSTANCES.get(err) ?? '') : '';
}

function toFault(err: unknown): OwsFault {
  if (err instanceof RaisedFault) return err.fault;
  const instance = instanceOf(err);
  if (err instanceof WorkflowError) {
    return {
      type: err.code,
      title: err.message,
      status: typeof err.status === 'number' ? err.status : 500,
      instance,
      detail: null,
    };
  }
  const title = err instanceof Error ? err.message : 'open workflow runtime failure';
  return { type: WORKFLOW_ERRORS.OWS_RUNTIME, title, status: 500, instance, detail: null };
}

function stepLimitError(maxSteps: number): WorkflowError {
  return new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'open workflow step limit exceeded', { maxSteps });
}

function pointerSegment(name: string): string {
  return name.replaceAll('~', '~0').replaceAll('/', '~1');
}

function eventId(digest: string, index: number, type: string): string {
  const hex = hash([digest, index, type]).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const MAX_TIMER_DELAY = 2_147_483_647;

function retryDelay(policy: OwsRetryPolicy, attempt: number, random: () => number): number {
  const base = policy.delayMs ?? 0;
  let delay = base;
  if (policy.backoff === 'exponential') delay = base * 2 ** (attempt - 1);
  else if (policy.backoff === 'linear') delay = base * attempt;
  if (policy.jitterMs !== null) {
    const [from, to] = policy.jitterMs;
    delay = from + Math.floor(random() * (to - from + 1));
  }
  return Math.min(MAX_TIMER_DELAY, Math.max(0, delay));
}

function retryAllowed(
  policy: OwsRetryPolicy,
  attempts: number,
  elapsedMs: number,
  delayMs: number,
  scope: EvalScope,
): boolean {
  if (policy.maxAttempts !== null && attempts >= policy.maxAttempts) return false;
  if (policy.maxDurationMs !== null && elapsedMs + delayMs > policy.maxDurationMs) return false;
  if (policy.when !== null && !truthy(evalExpr(policy.when, scope))) return false;
  if (policy.exceptWhen !== null && truthy(evalExpr(policy.exceptWhen, scope))) return false;
  return true;
}

function catchMatches(catcher: OwsCatch, fault: OwsFault): boolean {
  if (catcher.filterType !== null && catcher.filterType !== fault.type) return false;
  if (catcher.filterStatus !== null && catcher.filterStatus !== fault.status) return false;
  return true;
}

function authSchemeFromSecret(
  scheme: string,
  secretName: string,
  run: RunInternal,
): Record<string, unknown> {
  const secret = getOwn(run.secrets, secretName);
  if (secret === undefined) {
    throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, `secret ${secretName} is not available`, { name: secretName });
  }
  if (isPlain(secret)) return secret;
  if (scheme === 'bearer' && typeof secret === 'string') return { token: secret };
  throw new WorkflowError(
    WORKFLOW_ERRORS.OWS_RUNTIME,
    `secret ${secretName} must resolve to an object for ${scheme} authentication`,
    { name: secretName },
  );
}

function resolveAuthentication(raw: unknown, run: RunInternal, scope: EvalScope): unknown {
  if (!isPlain(raw)) return raw;
  if (typeof raw.use === 'string') {
    const name = raw.use;
    const def = getOwn(run.use.authentications, name) as OwsAuthenticationDef | undefined;
    if (def === undefined) {
      throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, `unknown authentication ${name}`, { name });
    }
    const config: Record<string, unknown> = {};
    if (def.secret !== null) {
      for (const [key, value] of Object.entries(authSchemeFromSecret(def.scheme, def.secret, run))) {
        setOwn(config, key, value);
      }
    }
    for (const [key, value] of def.config) setOwn(config, key, evalValue(value, scope));
    return { [def.scheme]: config };
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(AUTH_SCHEMES as readonly string[]).includes(key) || !isPlain(value) || typeof value.use !== 'string') {
      setOwn(out, key, value);
      continue;
    }
    const config: Record<string, unknown> = {};
    for (const [field, item] of Object.entries(authSchemeFromSecret(key, value.use, run))) {
      setOwn(config, field, item);
    }
    for (const [field, item] of Object.entries(value)) {
      if (field !== 'use') setOwn(config, field, item);
    }
    setOwn(out, key, config);
  }
  return out;
}

function applyAuthentication(args: Record<string, unknown>, run: RunInternal, scope: EvalScope): void {
  for (const holder of ['endpoint', 'document']) {
    const container = getOwn(args, holder);
    if (!isPlain(container) || container.authentication === undefined) continue;
    setOwn(args, holder, {
      ...container,
      authentication: resolveAuthentication(container.authentication, run, scope),
    });
  }
}

function forkChild(run: RunInternal): RunInternal {
  const context: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(run.context)) setOwn(context, key, value);
  return { ...run, context, events: [], trace: [], steps: 0 };
}

function commitForkChild(
  run: RunInternal,
  child: RunInternal,
  baseline: Readonly<Record<string, unknown>>,
): void {
  for (const [key, value] of Object.entries(child.context)) {
    if (canonical(value) === canonical(getOwn(baseline, key))) continue;
    setOwn(run.context, key, value);
  }
  for (const entry of child.trace) run.trace.push(entry);
  for (const event of child.events) run.events.push(event);
}

async function runFork(
  task: OwsForkTask,
  input: unknown,
  run: RunInternal,
  path: string,
  applyExtensions: boolean,
): Promise<{ readonly raw: unknown; readonly flow: null }> {
  const baseline: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(run.context)) setOwn(baseline, key, value);
  const children = task.branches.map(() => forkChild(run));
  const runs = task.branches.map((branch, index) =>
    runScope([branch], input, children[index]!, `${path}/fork`, 'branches', index, applyExtensions));
  if (task.compete) {
    const winner = await new Promise<{ readonly index: number; readonly output: unknown }>((resolve, reject) => {
      const errors: Array<{ readonly index: number; readonly error: unknown }> = [];
      let settled = false;
      task.branches.forEach((_branch, index) => {
        runs[index]!.then(
          (outcome) => {
            if (settled) return;
            settled = true;
            resolve({ index, output: outcome.output });
          },
          (error: unknown) => {
            errors.push({ index, error });
            if (!settled && errors.length === task.branches.length) {
              settled = true;
              errors.sort((left, right) => left.index - right.index);
              reject(errors[0]!.error);
            }
          },
        );
      });
    });
    commitForkChild(run, children[winner.index]!, baseline);
    run.steps += children.reduce((total, child) => total + child.steps, 0);
    if (run.steps > run.maxSteps) throw stepLimitError(run.maxSteps);
    return { raw: winner.output, flow: null };
  }
  const settled = await Promise.allSettled(runs);
  const outputs: unknown[] = [];
  for (let index = 0; index < settled.length; index += 1) {
    const result = settled[index]!;
    if (result.status === 'rejected') throw result.reason;
    commitForkChild(run, children[index]!, baseline);
    run.steps += children[index]!.steps;
    outputs.push(result.value.output);
  }
  if (run.steps > run.maxSteps) throw stepLimitError(run.maxSteps);
  return { raw: outputs, flow: null };
}

const OWS_MAX_NESTING = 32;

function stdinText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function resolveEnvironment(
  entries: readonly (readonly [string, OwsValue])[],
  scope: EvalScope,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    const resolved = evalValue(value, scope);
    if (typeof resolved !== 'string') {
      throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, `environment ${key} must resolve to a string`, { key });
    }
    setOwn(out, key, resolved);
  }
  return out;
}

function finishProcess(mode: OwsRunReturn, result: OwsProcessResult): unknown {
  if (result.code !== 0 && mode !== 'code' && mode !== 'all') {
    throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, `run process exited with code ${result.code}`, {
      code: result.code, stdout: result.stdout, stderr: result.stderr,
    });
  }
  switch (mode) {
    case 'stdout': return result.stdout;
    case 'stderr': return result.stderr;
    case 'code': return result.code;
    case 'all': return { code: result.code, stdout: result.stdout, stderr: result.stderr };
    case 'none': return null;
  }
}

function isCompiledDocument(value: unknown): value is OwsCompiled {
  return isPlain(value) && value.schema === OWS_SCHEMA && Array.isArray(value.tasks) && isPlain(value.use);
}

function workflowDescriptor(compiled: OwsCompiled, input: unknown, startedAt: Date): Record<string, unknown> {
  return {
    id: randomUUID(),
    definition: { document: compiled.document },
    document: compiled.document,
    input,
    startedAt: startedAt.toISOString(),
  };
}

function childRun(compiled: OwsCompiled, input: unknown, parent: RunInternal): RunInternal {
  const context: Record<string, unknown> = {};
  if (isPlain(input)) {
    for (const [key, value] of Object.entries(input)) setOwn(context, key, value);
  }
  return {
    context,
    workflow: workflowDescriptor(compiled, input, parent.now()),
    use: compiled.use,
    secrets: parent.secrets,
    events: [],
    trace: [],
    functions: parent.functions,
    maxSteps: parent.maxSteps,
    digest: compiled.digest,
    defaultSource: `/${compiled.document.namespace}/${compiled.document.name}/${compiled.document.version}`,
    sleep: parent.sleep,
    now: parent.now,
    random: parent.random,
    processes: parent.processes,
    resolveWorkflow: parent.resolveWorkflow,
    bus: parent.bus,
    signal: parent.signal,
    depth: parent.depth + 1,
    steps: 0,
    taskContext: null,
  };
}

async function runChildWorkflow(
  task: OwsRunTask,
  input: unknown,
  run: RunInternal,
  path: string,
): Promise<unknown> {
  if (run.depth >= OWS_MAX_NESTING) {
    throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'run.workflow nesting limit exceeded', { limit: OWS_MAX_NESTING });
  }
  const spec = task.workflow!;
  const reference: OwsWorkflowReference = { namespace: spec.namespace, name: spec.name, version: spec.version };
  const resolved = run.resolveWorkflow === null ? null : run.resolveWorkflow(reference);
  if (resolved == null) {
    throw new WorkflowError(
      WORKFLOW_ERRORS.TOOL_UNRESOLVED,
      `unknown workflow ${spec.namespace}/${spec.name}@${spec.version}`,
      { workflow: reference },
    );
  }
  const compiled = isCompiledDocument(resolved) ? resolved : compileOpenWorkflowDocument(resolved);
  const childInput = spec.input === null ? null : evalValue(spec.input, scopeFor(run, input));
  const child = childRun(compiled, childInput, run);
  const outcome = await runScope(compiled.tasks, childInput, child, `${path}/run`, 'workflow', 0, true);
  for (const event of child.events) run.events.push(event);
  for (const entry of child.trace) run.trace.push(entry);
  run.steps += child.steps;
  if (run.steps > run.maxSteps) throw stepLimitError(run.maxSteps);
  return outcome.output;
}

async function executeRunProcess(
  task: OwsRunTask,
  input: unknown,
  run: RunInternal,
  path: string,
): Promise<unknown> {
  const scope = scopeFor(run, input);
  const launch = async (): Promise<unknown> => {
    if (task.form === 'workflow') return runChildWorkflow(task, input, run, path);
    if (task.form === 'container') {
      const spec = task.container!;
      let name: string | null = null;
      if (spec.name !== null) {
        const resolvedName = evalValue(spec.name, scope);
        if (typeof resolvedName !== 'string' || resolvedName === '') {
          throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'container name must resolve to a non-empty string', {});
        }
        name = resolvedName;
      } else {
        const document = getOwn(run.workflow, 'document') as OwsDocumentInfo;
        name = `${document.name}-${randomUUID()}.${document.namespace}-${task.name}`;
      }
      const result = await run.processes.container({
        image: spec.image,
        name,
        command: spec.command,
        arguments: spec.arguments,
        stdin: stdinText(spec.stdin === null ? null : evalValue(spec.stdin, scope)),
        environment: resolveEnvironment(spec.environment, scope),
        ports: Object.fromEntries(spec.ports),
        volumes: Object.fromEntries(spec.volumes),
        pullPolicy: spec.pullPolicy,
        cleanup: spec.cleanup,
        cleanupAfterMs: spec.cleanupAfterMs,
      });
      return finishProcess(task.returnMode, result);
    }
    if (task.form === 'script') {
      const spec = task.script!;
      const args: Record<string, unknown> = {};
      for (const [key, value] of spec.arguments) setOwn(args, key, evalValue(value, scope));
      const result = await run.processes.script({
        language: spec.language,
        code: spec.code,
        stdin: stdinText(spec.stdin === null ? null : evalValue(spec.stdin, scope)),
        arguments: args,
        environment: resolveEnvironment(spec.environment, scope),
      });
      return finishProcess(task.returnMode, result);
    }
    const spec = task.shell!;
    const result = await run.processes.shell({
      command: spec.command,
      arguments: spec.arguments,
      stdin: stdinText(spec.stdin === null ? null : evalValue(spec.stdin, scope)),
      directory: spec.directory,
      environment: resolveEnvironment(spec.environment, scope),
    });
    return finishProcess(task.returnMode, result);
  };
  if (!task.awaitCompletion) {
    void launch().catch(() => undefined);
    return input;
  }
  return launch();
}


interface ListenStep {
  readonly matched: boolean;
  readonly done: boolean;
}

interface ListenProgress {
  readonly consumed: OwsEvent[];
  readonly done: boolean;
  take(event: OwsEvent): ListenStep;
}

function eventScope(run: RunInternal, event: OwsEvent): EvalScope {
  return { input: event.data, dot: event.data, context: run.context, workflow: run.workflow };
}

function literalEventMatch(actual: unknown, expected: unknown): boolean {
  if (typeof expected === 'string') {
    const parts = regexLiteralParts(expected);
    if (parts !== null) {
      return typeof actual === 'string' && new RegExp(parts.source, parts.flags).test(actual);
    }
  }
  if (actual === undefined) return false;
  return canonical(actual) === canonical(expected);
}

function valueMatchesEvent(actual: unknown, expected: OwsValue, run: RunInternal, event: OwsEvent): boolean {
  if (expected.kind === 'literal') return literalEventMatch(actual, expected.value);
  const evaluated = evalValue(expected, eventScope(run, event));
  if (typeof evaluated === 'boolean') return truthy(evaluated);
  return canonical(actual) === canonical(evaluated);
}

function filterMatch(
  filter: OwsEventFilter,
  event: OwsEvent,
  run: RunInternal,
  expectations: ReadonlyMap<string, unknown>,
): Map<string, unknown> | null {
  const payload = event as unknown as Record<string, unknown>;
  for (const [key, expected] of filter.with) {
    const actual = key === 'data' ? event.data : getOwn(payload, key);
    if (!valueMatchesEvent(actual, expected, run, event)) return null;
  }
  const next = new Map(expectations);
  for (const [name, correlation] of filter.correlate) {
    const value = evalExpr(correlation.from, eventScope(run, event));
    if (next.has(name) && canonical(next.get(name)) !== canonical(value)) return null;
    if (correlation.expect !== null) {
      const expected = evalValue(correlation.expect, eventScope(run, event));
      if (canonical(expected) !== canonical(value)) return null;
      next.set(name, expected);
    } else if (!next.has(name)) {
      next.set(name, value);
    }
  }
  return next;
}

function createListenProgress(strategy: OwsEventConsumptionStrategy, run: RunInternal): ListenProgress {
  const consumed: OwsEvent[] = [];
  if (strategy.mode === 'one') {
    let done = false;
    return {
      consumed,
      get done() { return done; },
      take(event) {
        if (filterMatch(strategy.filters[0]!, event, run, new Map()) === null) return { matched: false, done };
        consumed.push(event);
        done = true;
        return { matched: true, done };
      },
    };
  }
  if (strategy.mode === 'all') {
    const matched = strategy.filters.map(() => false);
    let expectations = new Map<string, unknown>();
    let done = false;
    return {
      consumed,
      get done() { return done; },
      take(event) {
        for (let index = 0; index < strategy.filters.length; index += 1) {
          if (matched[index]) continue;
          const result = filterMatch(strategy.filters[index]!, event, run, expectations);
          if (result === null) continue;
          matched[index] = true;
          expectations = result;
          consumed.push(event);
          if (matched.every(Boolean)) done = true;
          return { matched: true, done };
        }
        return { matched: false, done };
      },
    };
  }
  const untilProgress = strategy.untilStrategy === null ? null : createListenProgress(strategy.untilStrategy, run);
  let done = false;
  return {
    consumed,
    get done() { return done; },
    take(event) {
      if (untilProgress !== null) {
        const until = untilProgress.take(event);
        if (until.matched) {
          done = until.done;
          return { matched: true, done };
        }
      }
      let matches = strategy.filters.length === 0;
      for (const filter of strategy.filters) {
        if (filterMatch(filter, event, run, new Map()) !== null) {
          matches = true;
          break;
        }
      }
      if (!matches) return { matched: false, done };
      consumed.push(event);
      if (strategy.untilExpression !== null) {
        const scope: EvalScope = { input: consumed, dot: consumed, context: run.context, workflow: run.workflow };
        if (truthy(evalExpr(strategy.untilExpression, scope))) done = true;
      } else if (untilProgress === null) {
        done = true;
      }
      return { matched: true, done };
    },
  };
}

function isOpenEndedListen(strategy: OwsEventConsumptionStrategy): boolean {
  return strategy.mode === 'any' && (strategy.untilExpression !== null || strategy.untilStrategy !== null);
}

async function runListenTask(
  task: OwsListenTask,
  run: RunInternal,
  path: string,
  applyExtensions: boolean,
): Promise<{ readonly raw: unknown; readonly flow: OwsFlow | null }> {
  const subscription: OwsEventSubscription = run.bus.subscribe();
  const iterator = task.foreach;
  const progress = createListenProgress(task.strategy, run);
  const items: unknown[] = [];
  let flow: OwsFlow | null = null;
  try {
    while (!progress.done) {
      const event = await subscription.next(run.signal ?? undefined);
      if (event === null) {
        if (!progress.done && !isOpenEndedListen(task.strategy)) {
          throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'event subscription closed before the listen condition was met', {});
        }
        break;
      }
      const before = progress.consumed.length;
      progress.take(event);
      if (iterator === null || progress.consumed.length === before) continue;
      const index = items.length;
      const itemValue = readEventValue(event, task.read);
      setOwn(run.context, iterator.item, itemValue);
      setOwn(run.context, iterator.at, index);
      const outcome = await runScope(iterator.tasks, itemValue, run, `${path}/foreach`, 'do', 0, applyExtensions);
      let itemOutput = outcome.output;
      if (iterator.output !== null) {
        itemOutput = evalValue(iterator.output, scopeFor(run, itemValue, itemOutput));
      }
      if (iterator.export !== null) applyExport(iterator.export, itemOutput, itemValue, run);
      items.push(itemOutput);
      if (outcome.flow === 'end' || outcome.flow === 'exit') {
        flow = outcome.flow === 'end' ? { kind: 'end' } : { kind: 'exit' };
        break;
      }
    }
  } finally {
    subscription.close();
  }
  if (iterator !== null) return { raw: items, flow };
  return { raw: progress.consumed.map((event) => readEventValue(event, task.read)), flow: null };
}

function extensionApplies(extension: OwsExtensionDef, kind: string): boolean {
  if (extension.extend === 'all') return true;
  if (extension.extend === 'composite') return kind === 'do';
  return extension.extend === kind;
}

function taskDescriptor(
  task: OwsTask,
  input: unknown,
  run: RunInternal,
  path: string,
): Record<string, unknown> {
  const descriptor: Record<string, unknown> = { reference: task.name, kind: task.kind, path };
  if (task.kind === 'call') {
    descriptor.call = task.target;
    descriptor.with = evaluateCallArgs(task, scopeFor(run, input), run).args;
  }
  return descriptor;
}

async function executeTaskWithExtensions(
  task: OwsTask,
  input: unknown,
  run: RunInternal,
  path: string,
): Promise<{ readonly raw: unknown; readonly flow: OwsFlow | null }> {
  if (run.use.extensions.length === 0) return executeTask(task, input, run, path, true);
  const descriptor = taskDescriptor(task, input, run, path);
  const extensions = run.use.extensions.filter((extension) =>
    extensionApplies(extension, task.kind)
    && (extension.when === null
      || truthy(evalExpr(extension.when, { ...scopeFor(run, input), task: descriptor }))));
  const previous = run.taskContext;
  run.taskContext = descriptor;
  try {
    let overridden = false;
    let overrideOutput: unknown = null;
    for (const extension of extensions) {
      if (extension.before.length === 0) continue;
      const prefix = `extensions/${pointerSegment(extension.name)}/before`;
      const outcome = await runScope(extension.before, input, run, path, prefix, 0, false);
      if (outcome.flow === 'exit') {
        overridden = true;
        overrideOutput = outcome.output;
        break;
      }
    }
    if (overridden) return { raw: overrideOutput, flow: null };
    const result = await executeTask(task, input, run, path, true);
    for (const extension of extensions) {
      if (extension.after.length === 0) continue;
      const prefix = `extensions/${pointerSegment(extension.name)}/after`;
      await runScope(extension.after, result.raw, run, path, prefix, 0, false);
    }
    return result;
  } finally {
    run.taskContext = previous;
  }
}

function evaluateCallArgs(
  task: OwsCallTask,
  scope: EvalScope,
  run: RunInternal,
): { readonly args: Record<string, unknown>; readonly callInput: unknown } {
  const args: Record<string, unknown> = {};
  let callInput: unknown = scope.input;
  if (task.catalog !== null) {
    const fnInput: Record<string, unknown> = {};
    for (const [key, value] of task.catalog.args) setOwn(fnInput, key, evalValue(value, scope));
    const fnScope: EvalScope = { input: fnInput, dot: fnInput, context: run.context, workflow: run.workflow };
    for (const [key, value] of task.args) setOwn(args, key, evalValue(value, fnScope));
    callInput = fnInput;
  } else {
    for (const [key, value] of task.args) setOwn(args, key, evalValue(value, scope));
  }
  return { args, callInput };
}

async function executeTask(
  task: OwsTask,
  input: unknown,
  run: RunInternal,
  path: string,
  applyExtensions: boolean,
): Promise<{ readonly raw: unknown; readonly flow: OwsFlow | null }> {
  const scope = scopeFor(run, input);
  switch (task.kind) {
    case 'set': {
      if (task.direct !== null) {
        const value = evalExpr(task.direct, scope);
        if (isPlain(value)) {
          for (const [key, item] of Object.entries(value)) setOwn(run.context, key, item);
        }
        return { raw: value, flow: null };
      }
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
        const requested = task.catalog === null ? task.target : task.catalog.name;
        throw new WorkflowError(WORKFLOW_ERRORS.TOOL_UNRESOLVED, `unknown function ${requested}`, { name: requested });
      }
      const { args, callInput } = evaluateCallArgs(task, scope, run);
      applyAuthentication(args, run, scope);
      const raw: unknown = await handler(args, { input: callInput, context: run.context });
      return { raw, flow: null };
    }
    case 'do': {
      const outcome = await runScope(task.tasks, input, run, path, 'do', 0, applyExtensions);
      return { raw: outcome.output, flow: outcome.flow === 'end' ? { kind: 'end' } : null };
    }
    case 'switch': {
      for (const branch of task.cases) {
        if (truthy(evalExpr(branch.when, scope))) return { raw: input, flow: branch.then };
      }
      return { raw: input, flow: task.fallback };
    }
    case 'try': {
      const catcher = task.catcher;
      const started = run.now().getTime();
      let attempts = 0;
      for (;;) {
        attempts += 1;
        try {
          const outcome = await runScope(task.tasks, input, run, path, 'try', 0, applyExtensions);
          return { raw: outcome.output, flow: outcome.flow === 'end' ? { kind: 'end' } : null };
        } catch (err) {
          const fault = toFault(err);
          if (catcher === null || !catchMatches(catcher, fault)) throw err;
          setOwn(run.context, catcher.bind, {
            type: fault.type, title: fault.title, status: fault.status, instance: fault.instance, detail: fault.detail,
          });
          if (catcher.retry !== null) {
            const delayMs = retryDelay(catcher.retry, attempts, run.random);
            const scope = scopeFor(run, input);
            if (retryAllowed(catcher.retry, attempts, run.now().getTime() - started, delayMs, scope)) {
              await run.sleep(delayMs);
              run.trace.push({ task: task.name, kind: 'try', status: 'retried', path });
              // A retry consumes a step of its own so an unbounded policy can
              // never livelock the run past its step budget.
              if (run.steps >= run.maxSteps) throw stepLimitError(run.maxSteps);
              continue;
            }
          }
          const outcome = await runScope(catcher.tasks, input, run, path, 'catch/do', 0, applyExtensions);
          return {
            raw: outcome.output,
            flow: outcome.flow === 'end' ? { kind: 'end' } : catcher.then,
          };
        }
      }
    }
    case 'for': {
      const items = evalValue(task.items, scope);
      if (!Array.isArray(items)) {
        throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'for.in must evaluate to an array', { path });
      }
      let out: unknown = input;
      const atName = task.at ?? 'index';
      for (let index = 0; index < items.length; index += 1) {
        if (task.guard !== null) {
          const probe: Record<string, unknown> = { ...run.context };
          setOwn(probe, task.each, items[index]);
          setOwn(probe, atName, index);
          const guardScope: EvalScope = { ...scope, input: out, dot: out, context: probe };
          if (!truthy(evalExpr(task.guard, guardScope))) break;
        }
        setOwn(run.context, task.each, items[index]);
        setOwn(run.context, atName, index);
        const outcome = await runScope(task.tasks, out, run, path, 'do', 0, applyExtensions);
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
      const declaredSource = task.eventSource === null ? null : evalValue(task.eventSource, scope);
      if (declaredSource !== null && (typeof declaredSource !== 'string' || declaredSource === '')) {
        throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'emit event source must resolve to a non-empty string', { path });
      }
      const source = declaredSource ?? run.defaultSource;
      const data = task.eventData === null ? null : evalValue(task.eventData, scope);
      const envelope: OwsEvent = {
        id: eventId(run.digest, run.events.length, type),
        specversion: '1.0',
        time: run.now().toISOString(),
        source,
        type,
        data,
      };
      run.events.push(envelope);
      run.bus.publish?.(envelope);
      return { raw: envelope, flow: null };
    }
    case 'raise': {
      const detail = task.detail === null ? null : evalValue(task.detail, scope);
      throw new RaisedFault({ type: task.errorType, title: task.title, status: task.status, instance: path, detail });
    }
    case 'wait': {
      await run.sleep(task.durationMs);
      return { raw: input, flow: null };
    }
    case 'run':
      return { raw: await executeRunProcess(task, input, run, path), flow: null };
    case 'fork':
      return runFork(task, input, run, path, applyExtensions);
    case 'listen':
      return runListenTask(task, run, path, applyExtensions);
  }
}

function applyExport(exported: OwsExport, value: unknown, taskInput: unknown, run: RunInternal): void {
  const result = evalValue(exported.as, { input: taskInput, dot: value, context: run.context, workflow: run.workflow });
  if (!isPlain(result)) {
    throw new WorkflowError(WORKFLOW_ERRORS.OWS_RUNTIME, 'export.as must evaluate to an object', {});
  }
  if (!exported.merge) {
    for (const key of Object.keys(run.context)) delete run.context[key];
  }
  for (const [key, item] of Object.entries(result)) setOwn(run.context, key, item);
}

async function runScope(
  tasks: readonly OwsTask[],
  startInput: unknown,
  run: RunInternal,
  base: string,
  container: string,
  offset: number,
  applyExtensions: boolean,
): Promise<ScopeOutcome> {
  let input = startInput;
  let pc = 0;
  while (pc < tasks.length) {
    run.steps += 1;
    if (run.steps > run.maxSteps) {
      throw stepLimitError(run.maxSteps);
    }
    const task = tasks[pc]!;
    const taskPath = `${base}/${container}/${pc + offset}/${pointerSegment(task.name)}`;
    let skipped = false;
    try {
      skipped = task.when !== null && !truthy(evalExpr(task.when, scopeFor(run, input)));
    } catch (err) {
      throw tagInstance(err, taskPath);
    }
    if (skipped) {
      // A skipped task passes its input through and continues; its `then`
      // directive belongs to the executed path only.
      run.trace.push({ task: task.name, kind: task.kind, status: 'skipped', path: taskPath });
      pc += 1;
      continue;
    }
    const taskInput = task.input === null || task.input.from === null
      ? input
      : evalValue(task.input.from, scopeFor(run, input));
    let result: { readonly raw: unknown; readonly flow: OwsFlow | null };
    try {
      result = applyExtensions
        ? await executeTaskWithExtensions(task, taskInput, run, taskPath)
        : await executeTask(task, taskInput, run, taskPath, false);
    } catch (err) {
      run.trace.push({ task: task.name, kind: task.kind, status: 'failed', path: taskPath });
      throw tagInstance(err, taskPath);
    }
    const transformed = task.output === null
      ? result.raw
      : evalValue(task.output, scopeFor(run, taskInput, result.raw));
    if (task.export !== null) applyExport(task.export, transformed, taskInput, run);
    input = transformed;
    run.trace.push({ task: task.name, kind: task.kind, status: 'completed', path: taskPath });
    const directive = result.flow ?? task.then;
    if (directive === null || directive.kind === 'continue') {
      pc += 1;
    } else if (directive.kind === 'exit') {
      return { output: input, flow: 'exit' };
    } else if (directive.kind === 'end') {
      return { output: input, flow: 'end' };
    } else {
      pc = tasks.findIndex((entry) => entry.name === directive.target);
    }
  }
  return { output: input, flow: 'return' };
}

function timerSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, milliseconds); });
}

export async function runOpenWorkflowDocument(
  compiled: OwsCompiled,
  input: unknown = null,
  options: OwsRunOptions = {},
): Promise<OwsRunResult> {
  if (!isPlain(compiled) || compiled.schema !== OWS_SCHEMA || !Array.isArray(compiled.tasks) || !isPlain(compiled.use)) {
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
  const startedAt = (options.now ?? (() => new Date()))();
  const workflow: Record<string, unknown> = {
    id: randomUUID(),
    definition: { document: compiled.document },
    document: compiled.document,
    input,
    startedAt: startedAt.toISOString(),
  };
  const timeoutMs = typeof compiled.timeoutMs === 'number' ? compiled.timeoutMs : null;
  const controller = new AbortController();
  const run: RunInternal = {
    context,
    workflow,
    use: compiled.use,
    secrets: options.secrets ?? {},
    events: [],
    trace: [],
    functions: options.functions ?? {},
    maxSteps: options.maxSteps ?? OWS_DEFAULTS.maxSteps,
    digest: compiled.digest,
    defaultSource: `/${compiled.document.namespace}/${compiled.document.name}/${compiled.document.version}`,
    sleep: options.sleep ?? timerSleep,
    now: options.now ?? (() => new Date()),
    random: options.random ?? Math.random,
    processes: { ...createProcessRuntime(), ...(options.processes ?? {}) },
    resolveWorkflow: options.resolveWorkflow ?? null,
    bus: options.eventBus ?? createEventBus(),
    signal: timeoutMs === null ? null : controller.signal,
    depth: 0,
    steps: 0,
    taskContext: null,
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const work = runScope(compiled.tasks, input, run, '', 'do', 0, true);
  const guarded = timeoutMs === null ? work : new Promise<ScopeOutcome>((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new WorkflowError(WORKFLOW_ERRORS.OWS_TIMEOUT, `open workflow timed out after ${timeoutMs} ms`, { timeoutMs }));
    }, timeoutMs);
    work.then(resolve, reject);
  });
  let result: OwsRunResult;
  try {
    const outcome = await guarded;
    result = {
      status: 'completed',
      output: outcome.output,
      context,
      events: run.events,
      trace: run.trace,
      fault: null,
    };
  } catch (err) {
    result = {
      status: 'failed',
      output: null,
      context,
      events: run.events,
      trace: run.trace,
      fault: toFault(err),
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  return result;
}
