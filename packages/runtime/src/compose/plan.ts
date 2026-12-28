// Projections from an agent plan draft to the two workflow document formats.
//
// The agent plans in its own normalized shape (`planToDefinition`). The
// workflow engine accepts two closed formats: its executable definition and an
// Open Workflow 1.1.0 document. This module is the single translation point, so
// a plan can be executed either by the durable definition runtime (through the
// async workflow port) or by the Open Workflow document runtime without a host
// writing its own adapter.
//
// The projection is deliberately partial and explicit: a step the target
// format cannot represent is refused with the step name, kind and field rather
// than silently dropped.

import { planToDefinition } from '../agent/compiler.js';
import type { Definition } from '../agent/types.js';
import { ComposeError, COMPOSE_ERRORS } from './errors.js';

interface DocumentOverrides {
  dsl?: string | undefined;
  namespace?: string | undefined;
  name?: string | undefined;
  version?: string | undefined;
}

interface ProjectedStep {
  name: string;
  kind: string;
  definition: Record<string, unknown>;
  ows: Record<string, unknown> | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const unsupported = (message: string, details: Record<string, unknown>): ComposeError => (
  new ComposeError(COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED, message, details)
);

const rejectExtraFields = (step: Record<string, unknown>, allowed: readonly string[]): void => {
  for (const key of Object.keys(step)) {
    if (!allowed.includes(key)) {
      throw unsupported(`step ${String(step.id)}: field ${key} has no ${String(step.kind)} projection`, {
        step: step.id, kind: step.kind, field: key,
      });
    }
  }
};

function requireText(step: Record<string, unknown>, field: string): string {
  const value = step[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw unsupported(`step ${String(step.id)}: ${String(step.kind)} requires a non-empty ${field}`, {
      step: step.id, kind: step.kind, field,
    });
  }
  return value;
}

function projectStep(raw: Record<string, unknown>): ProjectedStep {
  // planToDefinition normalizes every step to an object with a non-empty string
  // id and a kind (defaulting to call), so the projection reads them directly.
  const name = raw.id as string;
  const kind = raw.kind as string;
  switch (kind) {
    case 'set': {
      rejectExtraFields(raw, ['id', 'kind', 'value']);
      if (raw.value === undefined) {
        throw unsupported(`step ${name}: set requires a value`, { step: name, kind, field: 'value' });
      }
      const bindings = isObject(raw.value) ? clone(raw.value) : { [name]: clone(raw.value) };
      return { name, kind, definition: { set: bindings }, ows: { set: bindings } };
    }
    case 'call': {
      rejectExtraFields(raw, ['id', 'kind', 'tool', 'args']);
      const tool = requireText(raw, 'tool');
      const args = raw.args === undefined ? {} : clone(raw.args);
      if (!isObject(args)) {
        throw unsupported(`step ${name}: call args must be an object`, { step: name, kind, field: 'args' });
      }
      const task = Object.keys(args).length === 0 ? { call: tool } : { call: tool, with: args };
      return { name, kind, definition: task, ows: task };
    }
    case 'run': {
      rejectExtraFields(raw, ['id', 'kind', 'command']);
      const command = raw.command;
      if (!Array.isArray(command) || command.length === 0
        || !command.every((entry) => typeof entry === 'string')) {
        throw unsupported(`step ${name}: run requires a non-empty string command`, { step: name, kind, field: 'command' });
      }
      return {
        name, kind,
        definition: { run: { shell: { command: [...command] } } },
        ows: null,
      };
    }
    case 'wait': {
      rejectExtraFields(raw, ['id', 'kind', 'event']);
      return { name, kind, definition: { wait: { for: requireText(raw, 'event') } }, ows: null };
    }
    case 'emit': {
      rejectExtraFields(raw, ['id', 'kind', 'event']);
      const event = { event: { type: requireText(raw, 'event') } };
      return { name, kind, definition: { emit: event }, ows: { emit: event } };
    }
    case 'listen': {
      rejectExtraFields(raw, ['id', 'kind', 'event']);
      return { name, kind, definition: { listen: { on: { type: requireText(raw, 'event') } } }, ows: null };
    }
    default:
      throw unsupported(`step ${name}: kind ${kind} has no workflow projection`, { step: name, kind });
  }
}

function project(draft: unknown, overrides: DocumentOverrides): { definition: Definition; steps: ProjectedStep[] } {
  const definition = planToDefinition(draft, overrides);
  const steps = definition.do.map((step) => projectStep(step));
  return { definition, steps };
}

/**
 * Project an agent plan draft into a workflow definition accepted by
 * `workflow.validateDefinition` and `workflow.compileDefinition`.
 * Kinds: set, call, run (shell form), wait (event key), emit, listen (on type).
 */
export function planToWorkflowDefinition(draft: unknown, overrides: DocumentOverrides = {}): Definition {
  const { definition, steps } = project(draft, overrides);
  return {
    document: { ...definition.document },
    input: clone(definition.input),
    do: steps.map((step) => ({ name: step.name, ...step.definition })),
  };
}

/**
 * Project an agent plan draft into an Open Workflow Specification 1.1.0
 * document accepted by `workflow.compileOpenWorkflowDocument`. The OWS
 * document shape carries fewer task forms than the executable definition:
 * `set`, `call` and `emit` project; any other kind is refused by name.
 */
export function planToOpenWorkflowDocument(draft: unknown, overrides: DocumentOverrides = {}): Record<string, unknown> {
  const { definition, steps } = project(draft, overrides);
  const tasks = steps.map((step) => {
    if (step.ows === null) {
      throw unsupported(`step ${step.name}: kind ${step.kind} has no Open Workflow projection`, {
        step: step.name, kind: step.kind, surface: 'ows',
      });
    }
    return { [step.name]: step.ows };
  });
  return { document: { ...definition.document }, do: tasks };
}
