// Shared types and error vocabulary for the API-Bank slice (benchmark side
// only). Nothing in this package is imported by a product package.

export const APIBANK_ERRORS = Object.freeze({
  INPUT: 'E_APIBANK_INPUT',
  DATASET: 'E_APIBANK_DATASET',
  BUDGET: 'E_APIBANK_BUDGET',
} as const);

export type ApiBankErrorCode = typeof APIBANK_ERRORS[keyof typeof APIBANK_ERRORS];

export class ApiBankError extends Error {
  readonly code: ApiBankErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ApiBankErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiBankError';
    this.code = code;
    this.details = details;
  }
}

export const APIBANK_REPORT_SCHEMA = 'operon.benchmark.apibank/v1';
export const APIBANK_TOOL_CATALOG_SCHEMA = 'operon.benchmark.apibank-tools/v1';

export interface ApiBankParameter {
  readonly type: string;
  readonly description: string;
}

export interface ApiBankApiMeta {
  readonly name: string;
  readonly description: string;
  readonly databaseName: string | null;
  readonly inputParameters: Readonly<Record<string, ApiBankParameter>>;
  readonly outputParameters: Readonly<Record<string, ApiBankParameter>>;
  readonly sourcePath: string;
  readonly sourceSha256: string;
}

export interface ApiBankCorpusPin {
  readonly path: string;
  readonly files: number;
  readonly sha256: string;
}

export interface ApiBankFilePin {
  readonly path: string;
  readonly sha256: string;
}

export interface ApiBankDatabasePin {
  readonly name: string;
  readonly path: string;
  readonly sha256: string;
}

export interface ApiBankSourcePins {
  readonly repository: string;
  readonly commit: string;
  readonly directory: string;
  readonly corpus: ApiBankCorpusPin;
  readonly allApisCsv: ApiBankFilePin;
  readonly databases: readonly ApiBankDatabasePin[];
}

export interface ApiBankCatalog {
  readonly schema: string;
  readonly source: ApiBankSourcePins;
  readonly apis: readonly ApiBankApiMeta[];
}

export interface ApiBankApiResponse {
  readonly api_name: string;
  readonly input: Record<string, unknown> | null;
  readonly output: unknown;
  readonly exception: string | null;
}

export interface ApiBankGoldCall {
  readonly apiName: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly result: ApiBankApiResponse;
}

export type ApiBankDialogueTurn =
  | { readonly role: 'user' | 'assistant'; readonly text: string }
  | { readonly role: 'api'; readonly call: ApiBankGoldCall };

export interface ApiBankDialogue {
  readonly id: string;
  readonly fileName: string;
  readonly level: number;
  readonly turns: readonly ApiBankDialogueTurn[];
  readonly goldCalls: readonly ApiBankGoldCall[];
}

export interface ApiBankAccountRow {
  readonly password: string;
  readonly token: string;
  readonly email?: string;
  readonly [key: string]: unknown;
}

export interface ApiBankAgendaRow {
  readonly username: string;
  readonly content: string;
  readonly time: string;
  readonly location: string;
}

export interface ApiBankAlarmRow {
  readonly username: string;
  readonly time: string;
}

export interface ApiBankReminderRow {
  readonly username: string;
  readonly content: string;
  readonly time: string;
}

export interface ApiBankState {
  readonly account: Record<string, ApiBankAccountRow>;
  readonly agenda: Record<string, ApiBankAgendaRow>;
  readonly alarm: Record<string, ApiBankAlarmRow>;
  readonly reminder: Record<string, ApiBankReminderRow>;
}

export interface ApiBankCallRecord {
  readonly apiName: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly response: ApiBankApiResponse;
}

export interface ApiBankEnv {
  call(name: string, params: Readonly<Record<string, unknown>>): ApiBankApiResponse;
  calls(): readonly ApiBankCallRecord[];
  snapshot(): ApiBankState;
}

export interface ApiBankBudget {
  readonly maxRequests: number;
  readonly maxTotalTokens: number;
  used(): { readonly requests: number; readonly tokens: number };
}

export interface ApiBankCallCheck {
  readonly index: number;
  readonly apiName: string;
  readonly matched: boolean;
}

export interface ApiBankEpisodeScore {
  readonly expectedCalls: number;
  readonly matchedCalls: number;
  readonly extraCalls: number;
  readonly matched: boolean;
  readonly callChecks: readonly ApiBankCallCheck[];
}

export interface ApiBankMessage {
  readonly role: string;
  readonly content: string;
  readonly [key: string]: unknown;
}

export interface ApiBankAgentTurnResult {
  readonly messages: readonly ApiBankMessage[];
  readonly answer: string;
  readonly endedBy: string;
  readonly steps: number;
}

export interface ApiBankAgentPort {
  run(input: { readonly messages: readonly ApiBankMessage[] }): Promise<ApiBankAgentTurnResult>;
}

export interface ApiBankAgentContext {
  readonly dialogue: ApiBankDialogue;
  readonly env: ApiBankEnv;
  readonly systemPrompt: string;
  readonly maxAgentSteps: number;
}

export interface ApiBankTranscriptEntry {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export interface ApiBankEpisodeRecord {
  readonly dialogueId: string;
  readonly status: 'scored' | 'aborted';
  readonly abortedReason: string | null;
  readonly reward: number | null;
  readonly score: ApiBankEpisodeScore | null;
  readonly turns: number;
  readonly agentSteps: number;
  readonly toolCalls: readonly ApiBankCallRecord[];
  /** Bounded replay of the user turns and final assistant replies. */
  readonly transcript: readonly ApiBankTranscriptEntry[];
  /** The dialogue's gold calls, repeated so a report is self-describing. */
  readonly gold: readonly ApiBankGoldCall[];
}

export interface ApiBankSummary {
  readonly dialogues: number;
  readonly scored: number;
  readonly solved: number;
  readonly meanReward: number | null;
  readonly expectedCalls: number;
  readonly matchedCalls: number;
  readonly extraCalls: number;
  readonly callAccuracy: number | null;
}

export interface ApiBankRunResult {
  readonly status: 'completed' | 'budget-exhausted';
  readonly episodes: readonly ApiBankEpisodeRecord[];
  readonly summary: ApiBankSummary;
}
