// Shared types for the tau2-bench slice harness (benchmark side only).
//
// The slice reads pinned files from sierra-research/tau2-bench (airline domain:
// policy, tasks and the flight database) and the tools schema snapshot
// generated from the domain's tools.py. Everything here is benchmark-side: no
// product package imports this module or the harness.

export const TAU2_ERRORS = Object.freeze({
  INPUT: 'E_TAU2_INPUT',
  DATASET: 'E_TAU2_DATASET',
  BUDGET: 'E_TAU2_BUDGET',
});

export type Tau2ErrorCode = (typeof TAU2_ERRORS)[keyof typeof TAU2_ERRORS];

export class Tau2Error extends Error {
  code: Tau2ErrorCode;
  details: Record<string, unknown>;

  constructor(code: Tau2ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'Tau2Error';
    this.code = code;
    this.details = details;
  }
}

export type Tau2RewardBasis = 'DB' | 'COMMUNICATE' | 'ACTION' | 'ENV_ASSERTION' | 'NL_ASSERTION';

export interface Tau2Action {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly compareArgs: readonly string[] | null;
}

export interface Tau2EvaluationCriteria {
  readonly actions: readonly Tau2Action[];
  readonly communicateInfo: readonly string[];
  readonly nlAssertions: readonly string[];
  readonly rewardBasis: readonly Tau2RewardBasis[];
}

export interface Tau2Task {
  readonly id: string;
  readonly domain: string;
  readonly persona: string | null;
  readonly reasonForCall: string;
  readonly knownInfo: string | null;
  readonly unknownInfo: string | null;
  readonly taskInstructions: string | null;
  readonly criteria: Tau2EvaluationCriteria;
}

export interface Tau2ToolSource {
  readonly repository: string;
  readonly commit: string;
  readonly path: string;
  readonly sha256: string;
}

export interface Tau2Tool {
  readonly name: string;
  readonly toolType: 'READ' | 'WRITE' | 'GENERIC';
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export interface Tau2ToolCatalog {
  readonly schema: string;
  readonly domain: string;
  readonly source: Tau2ToolSource;
  readonly tools: readonly Tau2Tool[];
}

export interface Tau2Name {
  readonly first_name: string;
  readonly last_name: string;
}

export interface Tau2Address {
  readonly address1: string;
  readonly address2?: string;
  readonly city: string;
  readonly country: string;
  readonly state: string;
  readonly zip: string;
}

export interface Tau2PaymentMethod {
  readonly source: string;
  readonly id: string;
  amount?: number;
  readonly brand?: string;
  readonly last_four?: string;
}

export interface Tau2Passenger {
  first_name: string;
  last_name: string;
  dob: string;
}

export interface Tau2User {
  readonly user_id: string;
  readonly name: Tau2Name;
  readonly address: Tau2Address;
  readonly email: string;
  readonly dob: string;
  readonly payment_methods: Record<string, Tau2PaymentMethod>;
  readonly saved_passengers: readonly Tau2Passenger[];
  readonly membership: string;
  readonly reservations: string[];
}

export interface Tau2FlightDate {
  readonly status: string;
  readonly available_seats?: Record<string, number>;
  readonly prices?: Record<string, number>;
}

export interface Tau2Flight {
  readonly origin: string;
  readonly destination: string;
  readonly flight_number: string;
  readonly scheduled_departure_time_est: string;
  readonly scheduled_arrival_time_est: string;
  readonly dates: Record<string, Tau2FlightDate>;
}

export interface Tau2ReservationFlight {
  readonly origin: string;
  readonly destination: string;
  readonly flight_number: string;
  readonly date: string;
  readonly price: number;
}

export interface Tau2PaymentRecord {
  readonly payment_id: string;
  readonly amount: number;
}

export interface Tau2Reservation {
  readonly reservation_id: string;
  readonly user_id: string;
  readonly origin: string;
  readonly destination: string;
  readonly flight_type: string;
  readonly cabin: string;
  flights: Tau2ReservationFlight[];
  passengers: Tau2Passenger[];
  readonly payment_history: Tau2PaymentRecord[];
  readonly created_at: string;
  total_baggages: number;
  nonfree_baggages: number;
  readonly insurance: string;
  status?: string;
}

export interface Tau2Db {
  readonly flights: Record<string, Tau2Flight>;
  readonly users: Record<string, Tau2User>;
  readonly reservations: Record<string, Tau2Reservation>;
}

export interface Tau2ToolOutcome {
  readonly ok: boolean;
  readonly result: unknown;
  readonly error: string | null;
}

export interface Tau2ToolCallRecord {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly ok: boolean;
  readonly error: string | null;
}

export interface Tau2AirlineEnv {
  call(name: string, args: Readonly<Record<string, unknown>>): Tau2ToolOutcome;
  db(): Tau2Db;
  digest(): string;
  calls(): readonly Tau2ToolCallRecord[];
}

export interface Tau2ActionCheck {
  readonly index: number;
  readonly name: string;
  readonly matched: boolean;
}

export interface Tau2CommunicateCheck {
  readonly info: string;
  readonly met: boolean;
}

export interface Tau2EpisodeScore {
  readonly actionChecks: readonly Tau2ActionCheck[];
  readonly actionReward: number;
  readonly communicateChecks: readonly Tau2CommunicateCheck[];
  readonly communicateReward: number;
  readonly dbMatch: boolean;
  readonly unjudgedBasis: readonly Tau2RewardBasis[];
  readonly reward: number | null;
}

export interface Tau2Message {
  readonly role: string;
  readonly content: string;
  readonly [key: string]: unknown;
}

export interface Tau2AgentTurnResult {
  readonly messages: readonly Tau2Message[];
  readonly answer: string;
  readonly endedBy: string;
  readonly steps: number;
}

export interface Tau2AgentRunInput {
  readonly messages: readonly Tau2Message[];
}

export interface Tau2AgentPort {
  run(input: Tau2AgentRunInput): Promise<Tau2AgentTurnResult>;
}

export interface Tau2AgentContext {
  readonly task: Tau2Task;
  readonly env: Tau2AirlineEnv;
  readonly catalog: Tau2ToolCatalog;
  readonly user: Tau2UserSimulator;
  readonly systemPrompt: string;
  readonly maxAgentSteps: number;
}

export interface Tau2UserReply {
  readonly message: string;
  readonly done: boolean;
}

export interface Tau2UserSimulator {
  greet(): Promise<Tau2UserReply>;
  respond(agentMessage: string): Promise<Tau2UserReply>;
  answer(question: string, options: readonly string[]): Promise<string>;
}

export interface Tau2BudgetUsage {
  readonly requests: number;
  readonly tokens: number;
}

export interface Tau2Budget {
  readonly maxRequests: number;
  readonly maxTotalTokens: number;
  used(): Tau2BudgetUsage;
}

export interface Tau2EpisodeTurn {
  readonly user: string;
  readonly assistant: string;
}

export interface Tau2EpisodeRecord {
  readonly taskId: string;
  readonly status: 'scored' | 'aborted';
  readonly abortedReason: string | null;
  readonly reward: number | null;
  readonly score: Tau2EpisodeScore | null;
  readonly turns: number;
  readonly agentSteps: number;
  readonly toolCalls: readonly Tau2ToolCallRecord[];
  readonly turnsLog: readonly Tau2EpisodeTurn[];
  readonly targetDigest: string;
  readonly finalDigest: string | null;
}

export const TAU2_REPORT_SCHEMA = 'operon.benchmark.tau2/v1';

export interface Tau2Summary {
  readonly tasks: number;
  readonly scored: number;
  readonly solved: number;
  readonly judged: number;
  readonly unjudged: number;
  readonly meanReward: number | null;
  readonly dbMatches: number;
  readonly actionChecksMatched: number;
  readonly actionChecksTotal: number;
  readonly communicateChecksMet: number;
  readonly communicateChecksTotal: number;
}

export interface Tau2RunResult {
  readonly status: 'completed' | 'budget-exhausted';
  readonly episodes: readonly Tau2EpisodeRecord[];
  readonly summary: Tau2Summary;
}

export interface Tau2Report {
  readonly schema: typeof TAU2_REPORT_SCHEMA;
  readonly status: 'completed' | 'budget-exhausted' | 'not-run' | 'verified' | 'golden-replay-failed';
  readonly reason?: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly summary: Tau2Summary;
  readonly episodes: readonly Tau2EpisodeRecord[];
  readonly goldenReplay?: Readonly<{ tasks: number; errors: readonly string[] }>;
}
