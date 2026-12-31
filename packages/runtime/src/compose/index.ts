// The host-neutral composition layer: one entry to assemble the six engines.
export { createOperonRuntime } from './runtime.js';
export type {
  OperonEnvironment, OperonRuntime, PlanSubmission, SubmitPlanOptions, WorkflowFacade,
} from './runtime.js';
export { planToWorkflowDefinition, planToOpenWorkflowDocument } from './plan.js';
export { createSandboxPort, createSkillIndexPort } from './ports.js';
export type { SandboxEnvironment } from './ports.js';
export { createIsolatedExecutor } from './isolated.js';
export { createToolCallCompleter } from './tool-loop.js';
export { createAgentRunner, AGENT_RUNNER_SCHEMA } from './agent-run.js';
export type { AgentHostTool, AgentRunner, AgentRunnerOptions, AgentRunInput } from './agent-run.js';
export { COMPOSE_ERRORS, ComposeError } from './errors.js';
