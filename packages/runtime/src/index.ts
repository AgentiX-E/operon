// @agentix-e/operon-runtime -- the single server-side product entry.
//
// Six engines live inside this package as internal modules (oak, agent, skills,
// workflow, sandbox, gateway) and are exposed as namespaces so identifiers that
// collide across engines (canonical, hash, createWorker, digestOf, ...) stay
// reachable without renaming any single one of them. Import the browser-safe
// subset from `@agentix-e/operon-runtime/browser`.

export * as oak from './oak/server.js';
export * as agent from './agent/index.js';
export * as skills from './skills/index.js';
export * as workflow from './workflow/index.js';
export * as sandbox from './sandbox/index.js';
export * as gateway from './gateway/index.js';
export * as observability from './observability/index.js';
export * as learning from './learning/index.js';

// The composition root: the only cross-engine API. A host builds a runtime
// from its environment instead of assembling engines itself.
export {
  createOperonRuntime, planToWorkflowDefinition, planToOpenWorkflowDocument,
  createSandboxPort, createSkillIndexPort, createIsolatedExecutor, createToolCallCompleter,
  COMPOSE_ERRORS, ComposeError,
} from './compose/index.js';
export type {
  OperonEnvironment, OperonRuntime, PlanSubmission, SubmitPlanOptions, WorkflowFacade,
  SandboxEnvironment,
} from './compose/index.js';
