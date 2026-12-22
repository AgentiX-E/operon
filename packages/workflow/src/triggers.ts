// Three trigger surfaces, one idempotency domain.
//
// An API call, a cron firing and a programmatic submission carrying the same
// idempotency key are the same submission; whichever arrives first creates
// the run and the others fold onto its handle.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import type { ClientHandle, IWorkflowClient, StartOptions } from './client.js';

export const TRIGGER_KINDS = Object.freeze(['api', 'cron', 'programmatic'] as const);

export type TriggerKind = (typeof TRIGGER_KINDS)[number];

export interface TriggerOptions {
  idempotencyKey?: string;
  [key: string]: unknown;
}

export interface TriggerSurface {
  fire(kind: string, definition: unknown, input: unknown, opts?: TriggerOptions): ClientHandle;
  api(definition: unknown, input: unknown, opts?: TriggerOptions): ClientHandle;
  cron(definition: unknown, input: unknown, opts?: TriggerOptions): ClientHandle;
  programmatic(definition: unknown, input: unknown, opts?: TriggerOptions): ClientHandle;
}

export function createTriggers(client: IWorkflowClient): TriggerSurface {
  const fire = (kind: string, definition: unknown, input: unknown, opts: TriggerOptions = {}): ClientHandle => {
    if (!TRIGGER_KINDS.includes(kind as TriggerKind)) {
      throw new WorkflowError(WORKFLOW_ERRORS.TRIGGER_INVALID, `unknown trigger kind ${String(kind)}`);
    }
    const { idempotencyKey, ...rest } = opts;
    if (typeof idempotencyKey !== 'string' || idempotencyKey === '') {
      throw new WorkflowError(WORKFLOW_ERRORS.TRIGGER_INVALID, 'trigger requires an idempotencyKey');
    }
    return client.start(definition, input, { ...rest, idempotencyKey, trigger: kind } as StartOptions);
  };
  return {
    fire,
    api: (definition, input, opts) => fire('api', definition, input, opts),
    cron: (definition, input, opts) => fire('cron', definition, input, opts),
    programmatic: (definition, input, opts) => fire('programmatic', definition, input, opts),
  };
}
