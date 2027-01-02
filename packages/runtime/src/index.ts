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

// Shared vision provider registry and Florence-2 adapter (re-exported by the
// browser package so both environment hosts use one implementation).
export {
  VisionProviderError, VISION_PROVIDER_DEFAULTS, createVisionProviderRegistry,
  createFlorence2VisionProvider, FLORENCE2_DEFAULTS,
} from './vision-provider.js';
export type {
  VisionProvider, VisionOutcome, VisionResolveRequest, VisionRegistryOptions, VisionRanker,
  VisionRegistryAnnotateOptions, VisionProviderRegistry, Florence2Runner, Florence2RunnerRequest,
  Florence2VisionOptions,
} from './vision-provider.js';

// The composition root: the only cross-engine API. A host builds a runtime
// from its environment instead of assembling engines itself.
export {
  createOperonRuntime, planToWorkflowDefinition, planToOpenWorkflowDocument,
  createSandboxPort, createSkillIndexPort, createIsolatedExecutor, createToolCallCompleter,
  createAgentRunner, AGENT_RUNNER_SCHEMA,
  COMPOSE_ERRORS, ComposeError,
} from './compose/index.js';
export type {
  OperonEnvironment, OperonRuntime, PlanSubmission, SubmitPlanOptions, WorkflowFacade,
  SandboxEnvironment, AgentHostTool, AgentRunner, AgentRunnerOptions, AgentRunInput,
} from './compose/index.js';

// The agent turn's neutral transcript types: a host that drives an agent turn
// composes the call and reads the result through these without reaching into
// the engine namespace.
export type {
  ToolLoopCall, ToolLoopCallContext, ToolLoopComplete, ToolLoopCompletion, ToolLoopMessage,
  ToolLoopRequest, ToolLoopRunResult, ToolLoopStats,
} from './agent/tool-loop.js';
