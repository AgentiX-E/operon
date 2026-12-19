// Three trigger surfaces, one idempotency domain.
//
// An API call, a cron firing and a programmatic submission carrying the same
// idempotency key are the same submission; whichever arrives first creates
// the run and the others fold onto its handle.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.mjs';

export const TRIGGER_KINDS = Object.freeze(['api', 'cron', 'programmatic']);

export function createTriggers(client) {
  const fire = (kind, definition, input, opts = {}) => {
    if (!TRIGGER_KINDS.includes(kind)) {
      throw new WorkflowError(WORKFLOW_ERRORS.TRIGGER_INVALID, `unknown trigger kind ${String(kind)}`);
    }
    const { idempotencyKey, ...rest } = opts;
    if (typeof idempotencyKey !== 'string' || idempotencyKey === '') {
      throw new WorkflowError(WORKFLOW_ERRORS.TRIGGER_INVALID, 'trigger requires an idempotencyKey');
    }
    return client.start(definition, input, { ...rest, idempotencyKey, trigger: kind });
  };
  return {
    fire,
    api: (definition, input, opts) => fire('api', definition, input, opts),
    cron: (definition, input, opts) => fire('cron', definition, input, opts),
    programmatic: (definition, input, opts) => fire('programmatic', definition, input, opts),
  };
}
