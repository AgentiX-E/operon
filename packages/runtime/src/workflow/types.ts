// Shared workflow model types: compiled instructions, run state, faults,
// effects and the function registry injected by hosts.

export type GlobalFunction = (args: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

// Registry key prefix for isolated `run` executors. A host registers a default
// executor under `isolated`; one named task may override it under
// `isolated:<task name>`. The executor receives `{ name, form, input }` and
// must settle the sandbox-bound run asynchronously.
export const ISOLATED_EXECUTOR_KEY = 'isolated';
export const ISOLATED_EXECUTOR_PREFIX = 'isolated:';

export interface IsolatedRunRequest {
  /** The compiled task name, or null when the step is unnamed. */
  readonly name: string | null;
  /** The run form verbatim: exactly one of shell / container / script. */
  readonly form: Readonly<Record<string, unknown>>;
  /** The evaluated `with` bindings of the task. */
  readonly input: Readonly<Record<string, unknown>>;
}

export interface FunctionTarget {
  readonly type: string;
  readonly operation?: string;
  readonly id?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface FunctionDescriptor {
  readonly handler: GlobalFunction;
  readonly risk?: string;
  readonly source?: string;
  readonly schema?: unknown;
  readonly targets?: readonly FunctionTarget[];
}

export type FunctionEntry = GlobalFunction | FunctionDescriptor;

export type FunctionRegistry = Record<string, FunctionEntry>;

export interface Requirement {
  readonly kind: 'call' | 'child';
  readonly ref: string;
  readonly path: string;
}

export interface FunctionContract {
  readonly ref: string;
  readonly risk: string | null;
  readonly source: string | null;
  readonly schema: unknown;
  readonly targets: readonly FunctionTarget[];
}

export interface ValidationError {
  path: string;
  code: string;
  message: string;
}

export interface CompiledInstruction {
  op: string;
  handler?: string;
  target?: string;
  when?: unknown;
  bindings?: Record<string, unknown>;
  name?: string | null;
  with?: Record<string, unknown>;
  out?: string | null;
  key?: string;
  listen?: boolean;
  on?: unknown;
  until?: unknown;
  child?: { namespace: string; name: string; version: string };
  input?: Record<string, unknown>;
  timeoutTicks?: number | null;
  form?: unknown;
  event?: Record<string, unknown>;
  type?: string;
  status?: number;
  title?: string;
  iter?: string;
  [key: string]: unknown;
}

export interface CompiledProgram {
  readonly code: readonly CompiledInstruction[];
  readonly labels: Readonly<Record<string, number>>;
}

export interface CompiledDefinition {
  readonly document: Readonly<Record<string, string>>;
  readonly program: CompiledProgram;
  readonly requirements: readonly Requirement[];
  readonly contracts: readonly FunctionContract[];
  readonly digest: string;
  readonly bytes: number;
}

export interface OutboxRecord {
  eventId: string;
  type: string;
  source: string;
  data: unknown;
  seq: number;
}

export interface RunState {
  input: unknown;
  vars: Record<string, unknown>;
  output: unknown;
  outbox: OutboxRecord[];
}

export interface Interrupt {
  key: string;
  payload?: unknown;
}

export interface WaitingState {
  key: string;
  kind: string;
  on?: unknown;
  until?: unknown;
  childRunId?: string;
  childKey?: string;
}

export interface Fault {
  type: string;
  title: string;
  status: number | null;
  retryable: boolean;
  handler?: string;
}

export interface Effect {
  kind: string;
  [key: string]: unknown;
}

export interface StepResult {
  pc: number;
  state: RunState;
  done: boolean;
  effect: Effect | null;
  fault: Fault | null;
  waiting?: WaitingState | null;
}

export interface StepArgs {
  program: CompiledProgram;
  pc: number;
  state: RunState;
  functions?: FunctionRegistry;
  interrupt?: Interrupt | null;
}

export interface TraceEntry {
  pc: number;
  kind?: string;
  fault?: Fault;
  [key: string]: unknown;
}

export interface RunProgramResult {
  status: 'completed' | 'failed' | 'waiting';
  state: RunState;
  trace: TraceEntry[];
  pc: number;
  fault: Fault | null;
  waiting?: WaitingState | null;
}
