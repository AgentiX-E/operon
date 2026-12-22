// Shared workflow model types: compiled instructions, run state, faults,
// effects and the function registry injected by hosts.

export type GlobalFunction = (args: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

export type FunctionRegistry = Record<string, GlobalFunction>;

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

export interface RunProgramResult {
  status: 'completed' | 'failed' | 'waiting';
  state: RunState;
  trace: Array<Record<string, unknown>>;
  pc: number;
  fault: Fault | null;
  waiting?: WaitingState | null;
}
