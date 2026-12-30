// Pipeline hooks (`operon.pipeline.hooks/1`) implementation.
//
// Observers see every validated, redacted pipeline event; their errors are
// isolated and counted. Interceptors exist only on vetoable nodes and fail
// closed: a throwing interceptor or an invalid verdict refuses the action with
// a closed error code. Callbacks are synchronous and deterministic; no code
// here reads the environment or imports a Node built-in, so the module stays
// browser-safe.

import {
  PIPELINE_HOOK_ERRORS, isPipelineNode, isVetoPipelineNode, redactTelemetryAttributes,
  validatePipelineHookEvent, validatePipelineVerdict,
} from '@agentix-e/operon-specs';
import type {
  PipelineHookEvent, PipelineInterceptor, PipelineNode, PipelineObserver, PipelineVerdict,
  VetoPipelineNode,
} from '@agentix-e/operon-specs';

export class PipelineHookError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PipelineHookError';
    this.code = code;
  }
}

export interface PipelineHookFailure {
  readonly node: PipelineNode;
  readonly kind: 'event' | 'observer' | 'interceptor';
  readonly code: string;
  readonly message: string;
}

export interface PipelineHooksStats {
  readonly observed: number;
  readonly errors: number;
  readonly denied: number;
  readonly dropped: number;
}

export interface PipelineHooksOptions {
  /** Maximum nested hook dispatch depth; events beyond it are dropped. */
  readonly maxDepth?: number;
  /** Diagnostic sink for isolated failures; its own errors are swallowed. */
  readonly onError?: (failure: PipelineHookFailure) => void;
}

export interface PipelineHooks {
  observe(node: PipelineNode | '*', observer: PipelineObserver): () => void;
  intercept(node: VetoPipelineNode, interceptor: PipelineInterceptor): () => void;
  emit(event: PipelineHookEvent): void;
  decide(event: PipelineHookEvent): PipelineVerdict;
  stats(): PipelineHooksStats;
}

interface ObserverEntry {
  readonly node: PipelineNode | '*';
  readonly observer: PipelineObserver;
  active: boolean;
}

interface InterceptorEntry {
  readonly interceptor: PipelineInterceptor;
  active: boolean;
}

const DEFAULT_MAX_DEPTH = 4;
const MAX_ALLOWED_DEPTH = 16;
const ALLOW = Object.freeze({ allow: true }) as PipelineVerdict;

function refusal(code: string, reason: string): PipelineVerdict {
  return Object.freeze({ allow: false, code, reason });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'non-error thrown';
}

/** Create a hooks registry bound to one runtime or host. */
export function createPipelineHooks(options: PipelineHooksOptions = {}): PipelineHooks {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new PipelineHookError(PIPELINE_HOOK_ERRORS.HOOK_INPUT, 'pipeline hook options must be an object');
  }
  const unknown = Object.keys(options).filter((key) => key !== 'maxDepth' && key !== 'onError');
  if (unknown.length > 0) {
    throw new PipelineHookError(PIPELINE_HOOK_ERRORS.HOOK_INPUT, `unknown hook option: ${unknown.join(', ')}`);
  }
  const rawDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (!Number.isSafeInteger(rawDepth) || rawDepth < 1 || rawDepth > MAX_ALLOWED_DEPTH) {
    throw new PipelineHookError(PIPELINE_HOOK_ERRORS.HOOK_INPUT,
      `maxDepth must be an integer in [1, ${MAX_ALLOWED_DEPTH}]`);
  }
  const maxDepth = rawDepth;
  const rawOnError = options.onError;
  if (rawOnError !== undefined && typeof rawOnError !== 'function') {
    throw new PipelineHookError(PIPELINE_HOOK_ERRORS.HOOK_INPUT, 'onError must be a function');
  }
  const onError = rawOnError as ((failure: PipelineHookFailure) => void) | undefined;

  const observers: ObserverEntry[] = [];
  const interceptors = new Map<VetoPipelineNode, InterceptorEntry[]>();
  const state = { observed: 0, errors: 0, denied: 0, dropped: 0 };
  let depth = 0;

  function report(node: PipelineNode, kind: PipelineHookFailure['kind'], code: string, message: string): void {
    state.errors += 1;
    if (onError === undefined) return;
    try {
      onError({ node, kind, code, message });
    } catch {
      // Diagnostics are best-effort; a failing sink cannot change the pipeline.
    }
  }

  function prepare(event: PipelineHookEvent): PipelineHookEvent | PipelineVerdict {
    const validation = validatePipelineHookEvent(event);
    if (!validation.ok) {
      report(event !== null && typeof event === 'object' && isPipelineNode((event as PipelineHookEvent).node)
        ? (event as PipelineHookEvent).node
        : 'agent.run.before', 'event', validation.code, validation.reason);
      return refusal(PIPELINE_HOOK_ERRORS.HOOK_INPUT, validation.reason);
    }
    const redacted = redactTelemetryAttributes(event.attributes);
    return Object.freeze({
      node: event.node,
      atEpochMs: event.atEpochMs,
      ...(event.runId === undefined ? {} : { runId: event.runId }),
      ...(event.traceId === undefined ? {} : { traceId: event.traceId }),
      ...(event.spanId === undefined ? {} : { spanId: event.spanId }),
      attributes: Object.freeze({ ...redacted.attributes }),
    });
  }

  function notify(prepared: PipelineHookEvent): void {
    let saw = false;
    for (const entry of [...observers]) {
      if (!entry.active) continue;
      if (entry.node !== '*' && entry.node !== prepared.node) continue;
      saw = true;
      try {
        entry.observer(prepared);
      } catch (error) {
        report(prepared.node, 'observer', PIPELINE_HOOK_ERRORS.HOOK_THREW, errorMessage(error));
      }
    }
    if (saw) state.observed += 1;
  }

  function emit(event: PipelineHookEvent): void {
    if (depth >= maxDepth) {
      state.dropped += 1;
      return;
    }
    depth += 1;
    try {
      const prepared = prepare(event);
      if ('allow' in prepared) return;
      notify(prepared);
    } finally {
      depth -= 1;
    }
  }

  function decide(event: PipelineHookEvent): PipelineVerdict {
    if (depth >= maxDepth) {
      state.dropped += 1;
      return refusal(PIPELINE_HOOK_ERRORS.HOOK_INPUT, 'hook recursion limit');
    }
    if (!isVetoPipelineNode(event?.node)) {
      report(event?.node ?? 'agent.run.before', 'event', PIPELINE_HOOK_ERRORS.HOOK_INPUT, 'node is not vetoable');
      return refusal(PIPELINE_HOOK_ERRORS.HOOK_INPUT, 'node is not vetoable');
    }
    depth += 1;
    try {
      const prepared = prepare(event);
      if ('allow' in prepared) return prepared;
      notify(prepared);
      for (const entry of [...(interceptors.get(event.node) ?? [])]) {
        if (!entry.active) continue;
        let raw: unknown;
        try {
          raw = entry.interceptor(prepared);
        } catch (error) {
          report(prepared.node, 'interceptor', PIPELINE_HOOK_ERRORS.HOOK_THREW, errorMessage(error));
          state.denied += 1;
          return refusal(PIPELINE_HOOK_ERRORS.HOOK_THREW, 'interceptor threw');
        }
        const verdict = validatePipelineVerdict(raw);
        if (!verdict.ok) {
          report(prepared.node, 'interceptor', verdict.code, verdict.reason);
          state.denied += 1;
          return refusal(PIPELINE_HOOK_ERRORS.HOOK_INPUT, verdict.reason);
        }
        if (!verdict.verdict.allow) {
          state.denied += 1;
          return verdict.verdict;
        }
      }
      return ALLOW;
    } finally {
      depth -= 1;
    }
  }

  return {
    observe(node, observer) {
      if (node !== '*' && !isPipelineNode(node)) {
        throw new PipelineHookError(PIPELINE_HOOK_ERRORS.HOOK_INPUT, 'observe needs a pipeline node or *');
      }
      if (typeof observer !== 'function') {
        throw new PipelineHookError(PIPELINE_HOOK_ERRORS.HOOK_INPUT, 'observer must be a function');
      }
      const entry: ObserverEntry = { node, observer, active: true };
      observers.push(entry);
      return () => {
        if (!entry.active) return;
        entry.active = false;
        observers.splice(observers.indexOf(entry), 1);
      };
    },
    intercept(node, interceptor) {
      if (!isVetoPipelineNode(node)) {
        throw new PipelineHookError(PIPELINE_HOOK_ERRORS.HOOK_INPUT, 'intercept needs a vetoable pipeline node');
      }
      if (typeof interceptor !== 'function') {
        throw new PipelineHookError(PIPELINE_HOOK_ERRORS.HOOK_INPUT, 'interceptor must be a function');
      }
      const entry: InterceptorEntry = { interceptor, active: true };
      const list = interceptors.get(node);
      if (list === undefined) interceptors.set(node, [entry]);
      else list.push(entry);
      return () => {
        if (!entry.active) return;
        entry.active = false;
        const current = interceptors.get(node)!;
        current.splice(current.indexOf(entry), 1);
      };
    },
    emit,
    decide,
    stats() {
      return Object.freeze({ ...state });
    },
  };
}
