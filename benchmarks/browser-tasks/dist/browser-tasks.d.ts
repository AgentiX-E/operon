import type { BrowserObservation } from '@agentix-e/operon-specs';
export declare const BROWSER_TASK_SCHEMA = "operon.benchmark.browser-tasks/v5";
export declare const BROWSER_TASK_SITE_PASSWORD = "task-site-passphrase";
export declare const BROWSER_TASK_MAX_STEPS = 16;
export declare const BROWSER_TASK_HOME_PATH = "/";
/** Four-digit code drawn only onto the canvas panel of `/canvas`. */
export declare const BROWSER_TASK_CANVAS_CODE = "5173";
export interface BrowserTaskCheck {
    readonly urlIncludes?: string;
    readonly includes?: readonly string[];
    readonly excludes?: readonly string[];
    readonly secretsTyped?: number;
}
export interface BrowserTask {
    readonly id: string;
    readonly instruction: string;
    readonly maxSteps: number;
    readonly check: BrowserTaskCheck;
}
export declare const BROWSER_TASKS: readonly BrowserTask[];
export interface BrowserTaskJudgeInput {
    readonly observation: BrowserObservation | null;
    readonly secretsTyped: number;
}
export interface BrowserTaskJudgeResult {
    readonly passed: boolean;
    readonly failures: string[];
}
/** Judge one task against the final observation and runtime counters. */
export declare function judgeBrowserTask(task: BrowserTask, input: BrowserTaskJudgeInput): BrowserTaskJudgeResult;
export interface TaskSiteInput {
    readonly method: string;
    readonly url: string;
    readonly cookie: string;
    readonly body: string;
}
export interface TaskSiteResponse {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly html: string;
}
/** Pure request handler for the task site; the server is a thin wrapper. */
export declare function renderTaskSite(input: TaskSiteInput): TaskSiteResponse;
export interface TaskSite {
    readonly origin: string;
    close(): Promise<void>;
}
/** Start the task site on an ephemeral loopback port. */
export declare function startTaskSite(): Promise<TaskSite>;
//# sourceMappingURL=browser-tasks.d.ts.map