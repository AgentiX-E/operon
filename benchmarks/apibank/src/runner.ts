// Episode runner for the API-Bank slice (benchmark side only).
//
// One episode replays one dialogue's user turns against a fresh environment:
// each user message is handed to the agent port (the runner script wires the
// product agent runner here, with the API tools derived from the ingested
// API-skill catalogue), the agent acts until it answers, the next user turn
// follows, and the recorded tool calls are scored against the dialogue's gold
// call list. Budget stops end the run; any other failure only aborts its own
// dialogue.

import { createApiBankEnv } from './env.js';
import { scoreApiBankDialogue } from './scoring.js';
import { APIBANK_ERRORS, ApiBankError } from './types.js';
import type {
  ApiBankAgentContext, ApiBankAgentPort, ApiBankBudget, ApiBankCatalog,
  ApiBankDialogue, ApiBankEpisodeRecord, ApiBankMessage, ApiBankRunResult,
  ApiBankState, ApiBankSummary,
} from './types.js';

export interface ApiBankRunOptions {
  readonly dialogues: readonly ApiBankDialogue[];
  readonly initialState: ApiBankState;
  readonly catalog: ApiBankCatalog;
  readonly createAgent: (context: ApiBankAgentContext) => ApiBankAgentPort;
  readonly maxAgentSteps: number;
  readonly budget: ApiBankBudget;
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function fail(message: string, details: Record<string, unknown> = {}): never {
  throw new ApiBankError(APIBANK_ERRORS.INPUT, message, details);
}

/** True when the combined budget has been reached before the next call. */
export function budgetExhausted(budget: ApiBankBudget): boolean {
  const used = budget.used();
  return used.requests >= budget.maxRequests || used.tokens >= budget.maxTotalTokens;
}

/** Recognize a product or slice budget failure by its error code. */
export function isBudgetError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.code === APIBANK_ERRORS.BUDGET || error.code === 'E_APISKILL_BUDGET';
}

/** The agent-facing system prompt: slice description plus operation list. */
export function buildApiBankAgentSystemPrompt(
  catalog: ApiBankCatalog,
  accounts?: Readonly<Record<string, { readonly password?: unknown }>>,
): string {
  const lines = catalog.apis.map((api) => {
    const params = Object.keys(api.inputParameters);
    return `- ${api.name}(${params.join(', ')}): ${api.description}`;
  });
  const seeded = accounts === undefined
    ? []
    : Object.entries(accounts)
      .filter((entry): entry is [string, { readonly password: string }] => typeof entry[1]?.password === 'string')
      .map(([username, row]) => `${username} / ${row.password}`);
  const credentialRule = seeded.length === 0
    ? '- When a tool needs a token and the user gave credentials, obtain the token with GetUserToken first and reuse the returned token. Never guess or invent a username or password; ask the user for credentials you do not have.'
    : `- When a tool needs a token and the user gave credentials, obtain the token with GetUserToken first and reuse the returned token. Never guess or invent a username or password outside the seeded test accounts below. Seeded test accounts in this environment (username / password): ${seeded.join('; ')}. When the conversation has not stated credentials, try the seeded accounts with GetUserToken until one succeeds, then reuse that token.`;
  return `You are a helpful personal assistant that completes the user's request with the provided tools.

Rules:
- Use the tools to read or change the user's account, agenda, alarms and reminders; never claim a tool result you did not receive.
- Times are formatted "YYYY-MM-DD HH:MM:SS"; GetToday returns this environment's fixed date. When the user states today's date or gives an explicit date, the user's date wins. When a date has only a month and day, use the year of the most recent date the user stated, otherwise the year from GetToday. Never assume a calendar year from training data: call GetToday before using the year of a date that has no year.
${credentialRule}
- When the user states a new value, date or credential later in the conversation, the latest stated value replaces the earlier one.
- When a delete tool takes a time, pass the time the user stated formatted "YYYY-MM-DD HH:MM:SS"; do not pass a date-only string returned by a query tool.
- When the user asks to be reminded at a time about an agenda item, schedule it with AddAgenda and set the alarm with AddAlarm at that reminder time. A request to be reminded before a schedule is always an alarm: call AddAlarm, never AddReminder; use the Reminder tools only when the user explicitly asks for a reminder that is not tied to an agenda item.
- When the user asks to find, check or query their agenda, alarms or reminders, call the matching Query tool with the stated content, time and location as filters; never call an Add tool for a lookup request. If a query returns no match, retry the query with corrected filters or report what you found.
- Agenda and reminder content is a short sentence-case title phrase in base form: drop articles and possessives and do not copy whole clauses (for example "Meeting with the marketing team", "Pick up dry cleaning", "Call mom", "Attend meeting"). A location is a short place name without a leading preposition or article (for example "Conference room", "Office downtown").
- Ask the user when a required value is missing and cannot be derived; otherwise call the tools directly.
- Keep the final reply short and consistent with the tool results.

## Tools
${lines.join('\n')}`;
}

function validateOptions(options: ApiBankRunOptions): void {
  if (!isRecord(options)) fail('run options must be an object');
  if (!Array.isArray(options.dialogues)) fail('dialogues must be an array');
  if (!isRecord(options.initialState)) fail('initialState must be an object');
  if (!isRecord(options.catalog)) fail('catalog must be an object');
  if (typeof options.createAgent !== 'function') fail('createAgent must be a function');
  if (!Number.isInteger(options.maxAgentSteps) || options.maxAgentSteps < 1) {
    fail('maxAgentSteps must be a positive integer');
  }
  if (!isRecord(options.budget)) fail('budget must be an object');
  if (!Number.isInteger(options.budget.maxRequests) || options.budget.maxRequests < 1) {
    fail('budget.maxRequests must be a positive integer');
  }
  if (!Number.isInteger(options.budget.maxTotalTokens) || options.budget.maxTotalTokens < 1) {
    fail('budget.maxTotalTokens must be a positive integer');
  }
  if (typeof options.budget.used !== 'function') fail('budget.used must be a function');
}

/** Aggregate the per-dialogue records into the report summary. */
export function summarizeApiBankEpisodes(episodes: readonly ApiBankEpisodeRecord[]): ApiBankSummary {
  const scored = episodes.filter((episode) => episode.status === 'scored' && episode.score !== null);
  let expectedCalls = 0;
  let matchedCalls = 0;
  let extraCalls = 0;
  let rewardSum = 0;
  for (const episode of scored) {
    const score = episode.score!;
    expectedCalls += score.expectedCalls;
    matchedCalls += score.matchedCalls;
    extraCalls += score.extraCalls;
    rewardSum += Number(episode.reward ?? 0);
  }
  return Object.freeze({
    dialogues: episodes.length,
    scored: scored.length,
    solved: scored.filter((episode) => episode.reward === 1).length,
    meanReward: scored.length === 0 ? null : rewardSum / scored.length,
    expectedCalls,
    matchedCalls,
    extraCalls,
    callAccuracy: expectedCalls === 0 ? null : matchedCalls / expectedCalls,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ApiBankEpisodeOutcome {
  readonly record: ApiBankEpisodeRecord;
  readonly budgetStopped: boolean;
}

async function runApiBankEpisode(
  dialogue: ApiBankDialogue,
  options: ApiBankRunOptions,
  systemPrompt: string,
): Promise<ApiBankEpisodeOutcome> {
  const env = createApiBankEnv(options.initialState);
  const agent = options.createAgent({
    dialogue,
    env,
    systemPrompt,
    maxAgentSteps: options.maxAgentSteps,
  });
  const messages: ApiBankMessage[] = [{ role: 'system', content: systemPrompt }];
  let turns = 0;
  let agentSteps = 0;
  for (const turn of dialogue.turns) {
    if (turn.role !== 'user') continue;
    if (budgetExhausted(options.budget)) {
      return {
        budgetStopped: true,
        record: {
          dialogueId: dialogue.id,
          status: 'aborted',
          abortedReason: 'budget',
          reward: null,
          score: null,
          turns,
          agentSteps,
          toolCalls: env.calls(),
        },
      };
    }
    messages.push({ role: 'user', content: turn.text });
    try {
      const result = await agent.run({ messages });
      turns += 1;
      agentSteps += result.steps;
      messages.splice(0, messages.length, ...result.messages);
    } catch (error) {
      const budget = isBudgetError(error);
      return {
        budgetStopped: budget,
        record: {
          dialogueId: dialogue.id,
          status: 'aborted',
          abortedReason: budget ? 'budget' : `error: ${errorMessage(error)}`,
          reward: null,
          score: null,
          turns,
          agentSteps,
          toolCalls: env.calls(),
        },
      };
    }
  }
  const calls = env.calls();
  const score = scoreApiBankDialogue({ dialogue, calls });
  return {
    budgetStopped: false,
    record: Object.freeze({
      dialogueId: dialogue.id,
      status: 'scored',
      abortedReason: null,
      reward: score.matched ? 1 : 0,
      score,
      turns,
      agentSteps,
      toolCalls: calls,
    }),
  };
}

/**
 * True when the dialogue states its credentials (or never calls
 * GetUserToken). Level-1 samples that describe the request without stating
 * credentials still expect GetUserToken with a seeded fixture account, so
 * only those dialogues are told which accounts the environment seeds.
 */
function dialogueStatesCredentials(dialogue: ApiBankDialogue): boolean {
  const userText = dialogue.turns
    .map((turn) => (turn.role === 'api' ? '' : turn.text))
    .filter((text) => text !== '')
    .join('\n');
  let hasTokenCall = false;
  for (const call of dialogue.goldCalls) {
    if (call.apiName !== 'GetUserToken') continue;
    hasTokenCall = true;
    const input = call.result.input;
    if (!isRecord(input)) continue;
    const username = input.username;
    const password = input.password;
    if (typeof username === 'string' && typeof password === 'string'
      && userText.includes(username) && userText.includes(password)) {
      return true;
    }
  }
  return !hasTokenCall;
}

/** Run the selected dialogues and return per-dialogue records plus the summary. */
export async function runApiBankBench(options: ApiBankRunOptions): Promise<ApiBankRunResult> {
  validateOptions(options);
  const basePrompt = buildApiBankAgentSystemPrompt(options.catalog);
  const accountPrompt = buildApiBankAgentSystemPrompt(options.catalog, options.initialState.account);
  const episodes: ApiBankEpisodeRecord[] = [];
  let status: ApiBankRunResult['status'] = 'completed';
  for (const dialogue of options.dialogues) {
    if (budgetExhausted(options.budget)) {
      status = 'budget-exhausted';
      break;
    }
    const systemPrompt = dialogueStatesCredentials(dialogue) ? basePrompt : accountPrompt;
    const outcome = await runApiBankEpisode(dialogue, options, systemPrompt);
    episodes.push(outcome.record);
    if (outcome.budgetStopped) {
      status = 'budget-exhausted';
      break;
    }
  }
  return { status, episodes, summary: summarizeApiBankEpisodes(episodes) };
}
