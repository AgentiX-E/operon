import type { BrowserObservation } from '@agentix-e/operon-specs';
export declare const BROWSER_TASK_ARM_SCHEMA = "operon.benchmark.browser-tasks-arm/v2";
export declare const BROWSER_TASK_TOOL_OBSERVE = "browser_observe";
export declare const BROWSER_TASK_TOOL_ACT = "browser_act";
export declare const BROWSER_TASK_SYSTEM_PROMPT: string;
export declare const BROWSER_TASK_TOOLS: readonly Record<string, unknown>[];
export interface BrowserTaskMessages {
    role: string;
    content: string;
    reasoning_content?: string;
    tool_calls?: Array<Record<string, unknown>>;
    tool_call_id?: string;
}
export interface BrowserTaskClientCall {
    messages: BrowserTaskMessages[];
    tools: readonly Record<string, unknown>[];
}
export interface BrowserTaskClient {
    call(request: BrowserTaskClientCall): Promise<unknown>;
    stats(): Record<string, unknown>;
}
export interface BrowserTaskExecutorSnapshot {
    readonly observation: BrowserObservation | null;
    readonly stats: {
        readonly actions: number;
        readonly observations: number;
        readonly failures: number;
        readonly secretsTyped: number;
        readonly healed: number;
    };
}
export interface BrowserTaskExecutor {
    handle(toolName: string, argsText: string): Promise<string>;
    snapshot(): BrowserTaskExecutorSnapshot;
    close?(): Promise<void>;
}
export interface BrowserTaskResultEntry {
    readonly id: string;
    readonly passed: boolean;
    readonly errorType: string | null;
    readonly failures: readonly string[];
    readonly steps: number;
    readonly toolCalls: number;
    readonly toolErrors: number;
    readonly actions: number;
    readonly observations: number;
    readonly healed: number;
    readonly secretsTyped: number;
}
export interface BrowserTasksArmReport {
    readonly schema: string;
    readonly status: 'completed' | 'budget-exhausted';
    readonly selected: number;
    readonly attempted: number;
    readonly passed: number;
    readonly failed: number;
    readonly notRun: number;
    readonly accuracy: number | null;
    readonly coverage: number;
    readonly steps: number;
    readonly toolCalls: number;
    readonly toolErrors: number;
    readonly results: readonly BrowserTaskResultEntry[];
    readonly failures: readonly BrowserTaskResultEntry[];
    readonly budgetError: string | null;
    readonly client: Record<string, unknown>;
}
/**
 * Run the closed browser-task set through an injected client and executor
 * factory. Budget exhaustion stops the arm and leaves the remaining tasks
 * not-run; other per-task errors become failed results without aborting.
 */
export declare function runBrowserTasksArm(options: unknown): Promise<BrowserTasksArmReport>;
/** JSON payload returned to the model for one observation. */
export declare function browserObservationPayload(observation: BrowserObservation): string;
//# sourceMappingURL=browser-tasks-arm.d.ts.map