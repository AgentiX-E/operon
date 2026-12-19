// @agentix-e/operon-workflow -- type declarations.
// Types and closed model of the OWI engine; implementation lives in src/*.mjs.

export const WORKFLOW_ERRORS: Readonly<Record<string, string>>;
export class WorkflowError extends Error {
  code: string;
  details: Record<string, unknown>;
}

export function hash(value: unknown): string;
export function canonical(value: unknown): string;

export type Position = number & { readonly __brand: 'Position' };
export const NO_POSITION: Position;
export function toPosition(value: number): Position;
export function comparePositions(a: Position, b: Position, runA: string, runB: string): -1 | 0 | 1;

export function evaluate(expr: unknown, ctx: Record<string, unknown>, path?: string): unknown;
export function evaluateArg(token: string, ctx: Record<string, unknown>, path?: string): unknown;
export function evaluationOrLiteral(value: unknown, ctx: Record<string, unknown>, path?: string): unknown;

export interface ValidationError {
  path: string;
  code: string;
  message: string;
}
export interface CompiledInstruction {
  op: string;
  [key: string]: unknown;
}
export interface CompiledProgram {
  code: readonly CompiledInstruction[];
  labels: Readonly<Record<string, number>>;
}
export interface CompiledDefinition {
  document: Readonly<Record<string, string>>;
  program: CompiledProgram;
  digest: string;
  bytes: number;
}
export function validateDefinition(definition: unknown): { ok: boolean; errors: ValidationError[] };
export function compileDefinition(definition: unknown, options?: { functions?: Record<string, Function> | null }): CompiledDefinition;
export function collectCalls(definition: unknown): Array<{ name: string; path: string }>;
export function entryOf(task: Record<string, unknown>): [string | null, unknown];

export interface RunState {
  input: unknown;
  vars: Record<string, unknown>;
  output: unknown;
  outbox: Array<Record<string, unknown>>;
  forks: Array<Record<string, unknown>>;
}
export function initialState(input?: unknown): RunState;
export function stepOnce(args: {
  program: CompiledProgram;
  pc: number;
  state: RunState;
  functions?: Record<string, Function>;
  interrupt?: { key: string; payload?: unknown } | null;
}): {
  pc: number;
  state: RunState;
  done: boolean;
  effect: Record<string, unknown> | null;
  fault: Record<string, unknown> | null;
  waiting?: Record<string, unknown>;
};
export function runProgram(compiled: CompiledDefinition, input: unknown, functions?: Record<string, Function>, options?: { maxSteps?: number }): Record<string, unknown>;

export interface JournalEntry {
  lsn: number;
  prev: string;
  digest: string;
  kind: string;
  runId: string;
  generation: number;
  taskPath: string;
  idemKey: string | null;
  epoch: number;
  payloadDigest: string | null;
}
export interface Journal {
  append(partial: Partial<JournalEntry>): JournalEntry;
  readAfter(lsn?: number, limit?: number): JournalEntry[];
  head(): { lsn: number; digest: string };
  all(): JournalEntry[];
  verify(): { ok: boolean; lsn: number; reason?: string };
}
export function createJournal(options?: { file?: string | null }): Journal;

export interface CommitResult {
  ok: boolean;
  applied?: number;
  lsn?: number;
  duplicate?: boolean;
  error?: string;
  code?: string;
}
export interface DurableRuntime {
  commitCAS(spec?: Record<string, unknown>): CommitResult;
  fence(epoch: number): { epoch: number; fenced: boolean };
  checkpoint(runId: string, position: Position, digest: string): { written: boolean; position: Position; lsn?: number };
  barrier(index: number): Promise<number>;
  apply(index: number): number;
  position(): { position: number; committedPosition: number; appliedPosition: number; epoch: number };
  journal: Journal;
  readAfter(lsn?: number, limit?: number): JournalEntry[];
}
export function createRuntime(options?: { journal?: Journal; epoch?: number }): DurableRuntime;

export interface LeaseHandle {
  runId: string;
  owner: string;
  expiresAtTick: number;
}
export function createLeaseRegistry(): {
  acquire(runId: string, owner: string, nowTick: number, ttl: number): LeaseHandle | null;
  release(runId: string, owner: string): boolean;
  peek(runId: string): LeaseHandle | null;
};
export function createWorker(options?: Record<string, unknown>): {
  workerId: string;
  lease(runId: string, nowTick: number): LeaseHandle | null;
  release(runId: string): boolean;
  addRun(runId: string, compiled: CompiledDefinition, input?: unknown): void;
  getRun(runId: string): Record<string, unknown> | null;
  advance(runId: string, nowTick: number, interrupt?: unknown): Record<string, unknown>;
};

export interface IWorkflowClient {
  start(definition: unknown, input: unknown, opts?: Record<string, unknown>): { runId: string; position: Position; digest: string };
  signal(runId: string, event: unknown, opts?: Record<string, unknown>): { accepted: boolean; position: Position; status: string };
  inspect(runId: string): Record<string, unknown>;
  drive(runId: string, opts?: Record<string, unknown>): Record<string, unknown>;
}
export function createWorkflowClient(options: Record<string, unknown>): IWorkflowClient;

export const TRIGGER_KINDS: readonly ['api', 'cron', 'programmatic'];
export function createTriggers(client: IWorkflowClient): Record<string, Function>;

export function projectRuns(entries: JournalEntry[], opts?: { upTo?: number; head?: number }): {
  asOfLsn: number;
  stale: boolean;
  runs: Record<string, { runId: string; status: string; steps: number; lsn: number }>;
};
