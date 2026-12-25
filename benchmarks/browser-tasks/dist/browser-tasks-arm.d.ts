import type { BrowserObservation, BrowserScreenshot } from '@agentix-e/operon-specs';
export declare const BROWSER_TASK_ARM_SCHEMA = "operon.benchmark.browser-tasks-arm/v3";
export declare const BROWSER_TASK_TOOL_OBSERVE = "browser_observe";
export declare const BROWSER_TASK_TOOL_ACT = "browser_act";
/**
 * How many screenshots stay as inline image parts in the chat history. The
 * provider request repeats the whole history on every call, so only the latest
 * screenshot is retained: older image parts are replaced by a short text
 * placeholder before each request. The value bounds image tokens per call to
 * one screenshot regardless of task length.
 */
export declare const BROWSER_TASK_MAX_RETAINED_IMAGES = 1;
export declare const BROWSER_TASK_OMITTED_IMAGE_TEXT = "[earlier screenshot omitted to bound context]";
export declare const BROWSER_TASK_SCREENSHOT_PROMPT_ADDENDUM: string;
export declare const BROWSER_TASK_SYSTEM_PROMPT: string;
export interface BrowserTaskSurfaceOptions {
    readonly screenshot?: boolean;
}
/** System prompt for a closed arm; `screenshot: true` adds the vision fallback. */
export declare function browserTaskPrompt(options?: BrowserTaskSurfaceOptions): string;
/**
 * Closed two-tool schema. `screenshot: true` adds the `screenshot` kind to
 * `browser_act`; the parameter set is otherwise identical, so the tools hash
 * pins exactly whether the vision fallback was exposed.
 */
export declare function browserTaskTools(options?: BrowserTaskSurfaceOptions): readonly Record<string, unknown>[];
export declare const BROWSER_TASK_TOOLS: readonly Record<string, unknown>[];
export declare const BROWSER_TASK_SCREENSHOT_TOOLS: readonly Record<string, unknown>[];
export declare const BROWSER_TASK_SCREENSHOT_PROMPT: string;
export interface BrowserTaskTextPart {
    readonly type: 'text';
    readonly text: string;
}
export interface BrowserTaskImagePart {
    readonly type: 'image_url';
    readonly image_url: {
        readonly url: string;
    };
}
export type BrowserTaskContentPart = BrowserTaskTextPart | BrowserTaskImagePart;
export interface BrowserTaskMessages {
    role: string;
    content: string | readonly BrowserTaskContentPart[];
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
/**
 * Tool result returned to the model. `content` becomes the tool message text;
 * an optional validated product screenshot is attached in the next user
 * message so the image never enters the tool message or the trace text.
 */
export interface BrowserTaskToolOutput {
    readonly content: string;
    readonly image?: BrowserScreenshot | null;
}
export interface BrowserTaskExecutor {
    handle(toolName: string, argsText: string): Promise<string | BrowserTaskToolOutput>;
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
    readonly screenshots: number;
    readonly imagesSent: number;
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
    readonly screenshots: number;
    readonly imagesSent: number;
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