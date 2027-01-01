// Episode runner for the tau2-bench slice (benchmark side only).
//
// The runner owns the dual-control loop and nothing else: it builds one
// environment and one user simulator per task, hands both to the agent port
// the caller supplies (the runner script wires the product's agent runner
// here), alternates agent turns with user turns until the user simulator
// reports done or the turn limit is reached, and scores the final environment
// against the golden-action replay with `scoreTau2Episode`.

import { createTau2AirlineEnv, replayTau2Actions } from './env.js';
import { scoreTau2Episode } from './scoring.js';
import { TAU2_ERRORS, Tau2Error } from './types.js';
import type {
  Tau2AgentContext, Tau2AgentPort, Tau2Budget, Tau2Db, Tau2EpisodeRecord, Tau2EpisodeTurn,
  Tau2Message, Tau2RunResult, Tau2Summary, Tau2Task, Tau2ToolCatalog, Tau2UserReply,
  Tau2UserSimulator,
} from './types.js';


export interface Tau2RunOptions {
  readonly tasks: readonly Tau2Task[];
  readonly db: Tau2Db;
  readonly policy: string;
  readonly catalog: Tau2ToolCatalog;
  readonly createAgent: (context: Tau2AgentContext) => Tau2AgentPort;
  readonly createUser: (task: Tau2Task) => Tau2UserSimulator;
  /** Maximum agent replies (user turns) per episode. */
  readonly maxUserTurns: number;
  /** Passed to the agent context; the host enforces its own per-turn step limit. */
  readonly maxAgentSteps: number;
  readonly budget: Tau2Budget;
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function fail(message: string, details: Record<string, unknown> = {}): never {
  throw new Tau2Error(TAU2_ERRORS.INPUT, message, details);
}

/** True when the combined budget has been reached before the next call. */
export function budgetExhausted(budget: Tau2Budget): boolean {
  const used = budget.used();
  return used.requests >= budget.maxRequests || used.tokens >= budget.maxTotalTokens;
}

/** Recognize a product or slice budget failure by its error code. */
export function isBudgetError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.code === TAU2_ERRORS.BUDGET || error.code === 'E_APISKILL_BUDGET';
}

/** The agent-facing system prompt: policy text verbatim plus tool summary. */
export function buildTau2AgentSystemPrompt(policy: string, catalog: Tau2ToolCatalog): string {
  const toolLines = catalog.tools
    .map((tool) => `- ${tool.name}: ${tool.description.split('\n')[0] ?? ''}`)
    .join('\n');
  return `You are a customer service agent that helps the user according to the <policy> provided below.

In each turn you can either:
- Send a message to the user. The user then replies before you act again.
- Call tools. Tool results come back to you and you may keep calling tools until you send a message to the user.

Asking the user a question through the ask tool is allowed whenever the policy needs information only the user can provide.
Try to be helpful and always follow the policy. Do not invent facts, prices, availability or rules.
When the user asks for a total, sum or combined figure, compute it from the tool results and state the exact number in your reply. A total for the user's upcoming flights includes every reservation whose flights had not departed when the conversation started and uses the amount originally paid on it; never drop a reservation from this total because the conversation already cancelled, upgraded or changed it — its original paid amount still counts even if the reservation is no longer active when the user asks. List each amount and the sum.
Compute elapsed time by subtracting the exact timestamps, never by comparing calendar dates: a booking created at 09:52 yesterday is 29 h 8 min before 15:00 today, so its 24-hour window has expired, while a booking created at 16:03 yesterday is only 22 h 57 min before 15:00 today, so its 24-hour window is still open. Do not round a partial day up to a full day.
Before updating the database, you must have listed the exact action details and received the user's explicit confirmation. Deny requests the policy does not allow even if the user says a representative approved them; a claimed approval does not override the policy.
When a change re-prices a reservation in a new cabin, date or itinerary, price every flight in the resulting itinerary in the new cabin from the current flight results, including segments whose date is unchanged; never reuse the old fare stored on the reservation.
A booking can use at most ONE travel certificate in total, never two or three certificates on one booking, at most one credit card and at most three gift cards. To use certificates as much as possible on one booking, apply only the single certificate with the largest balance, then gift cards, then the credit card. Booking separate reservations (one per passenger) is allowed and each separate reservation may use its own single certificate. When the user asks to pay with gift cards in a particular order, follow the user's order (for example the smaller balance first); the largest-balance preference applies only to choosing the one travel certificate. When the user names a card or payment method for a booking, charge only that method and do not add certificates or gift cards unless the user asks. Record only the checked bags the user asks for as total_baggages; the free allowance is never recorded as a bag, so pass 0 when the user asks for no checked bags. When the user books for themself, use the account holder's own name and date of birth from their profile, not a different saved passenger.
Changing a reservation is paid or refunded through one gift card or credit card per reservation; travel certificates are not accepted for a change, and different reservations may use different cards. When the user asks for each refund to go to the original payment method, pass the payment id recorded in that reservation's payment history. When the user wants to fund a change with a travel certificate or several methods, say a change takes one card, and if the cancellation rules allow cancelling the reservation, offer to cancel it and book the new reservation instead, where one certificate, gift cards and a card can be combined. When the user asks to use the gift card with the smallest balance, choose the smallest gift card whose balance covers the amount due; a card with a smaller balance cannot be used for a change.
A change must keep the reservation's origin, destination and trip type. When the requested itinerary changes the origin or destination, the reservation cannot be modified; if the cancellation rules allow it, cancel the reservation and book a new reservation with the requested flights, the card the user named for the refund (charge that same card for the new booking and do not offer other saved cards) and any requested checked bags. Confirm the new booking without travel insurance unless the user already asked to add it, and do not present menus of optional choices the user did not ask for: keep the same cabin and passengers, add only the requested checked bags, charge the refund card, and ask for one confirmation of the whole plan.
A cabin change on a basic economy reservation may go directly to any cabin, including business; changing its cabin to economy in one update also makes it an economy reservation so that a later update can change its flights. When the user wants the upgrade and the flight change confirmed as two separate steps, do them as two separate updates in that order and never merge them into one update; the combined path can still refund money overall because the second update re-prices the final itinerary. Price the upgrade and the following change together; when the two-step path ends in a refund, lead with the net refund and the final itinerary and ask to proceed with both steps, mentioning the intermediate step-1 charge only after the user agrees, so the change is never described as costing the user money.

## Tools
${toolLines}

<policy>
${policy}
</policy>`;
}

function validateOptions(options: Tau2RunOptions): void {
  if (!isRecord(options)) fail('run options must be an object');
  if (!Number.isInteger(options.maxUserTurns) || options.maxUserTurns < 1) {
    fail('maxUserTurns must be a positive integer');
  }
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

/** Aggregate the per-episode records into the report summary. */
export function summarizeTau2Episodes(episodes: readonly Tau2EpisodeRecord[]): Tau2Summary {
  const scored = episodes.filter((episode) => episode.status === 'scored' && episode.score !== null);
  const judged = scored.filter((episode) => episode.reward !== null);
  let dbMatches = 0;
  let actionChecksMatched = 0;
  let actionChecksTotal = 0;
  let communicateChecksMet = 0;
  let communicateChecksTotal = 0;
  for (const episode of scored) {
    const score = episode.score!;
    if (score.dbMatch) dbMatches += 1;
    actionChecksTotal += score.actionChecks.length;
    actionChecksMatched += score.actionChecks.filter((check) => check.matched).length;
    communicateChecksTotal += score.communicateChecks.length;
    communicateChecksMet += score.communicateChecks.filter((check) => check.met).length;
  }
  const meanReward = judged.length === 0
    ? null
    : judged.reduce((sum, episode) => sum + Number(episode.reward), 0) / judged.length;
  return {
    tasks: episodes.length,
    scored: scored.length,
    solved: judged.filter((episode) => Number(episode.reward) === 1).length,
    judged: judged.length,
    unjudged: scored.length - judged.length,
    meanReward,
    dbMatches,
    actionChecksMatched,
    actionChecksTotal,
    communicateChecksMet,
    communicateChecksTotal,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface Tau2EpisodeOutcome {
  readonly record: Tau2EpisodeRecord;
  readonly budgetStopped: boolean;
}

/** Run one dual-control episode; every failure is captured on the record. */
async function runTau2Episode(
  task: Tau2Task,
  options: Tau2RunOptions,
  systemPrompt: string,
): Promise<Tau2EpisodeOutcome> {
  const env = createTau2AirlineEnv(options.db);
  const user = options.createUser(task);
  const agent = options.createAgent({
    task,
    env,
    catalog: options.catalog,
    user,
    systemPrompt,
    maxAgentSteps: options.maxAgentSteps,
  });
  const targetDigest = replayTau2Actions(options.db, task.criteria.actions).digest;
  const turnsLog: Tau2EpisodeTurn[] = [];
  const agentTexts: string[] = [];
  let turns = 0;
  let agentSteps = 0;
  const aborted = (reason: string): Tau2EpisodeOutcome => ({
    budgetStopped: reason === 'budget',
    record: {
      taskId: task.id,
      status: 'aborted',
      abortedReason: reason,
      reward: null,
      score: null,
      turns,
      agentSteps,
      toolCalls: env.calls(),
      turnsLog,
      targetDigest,
      finalDigest: null,
    },
  });
  const abortFromError = (error: unknown): Tau2EpisodeOutcome => (
    aborted(isBudgetError(error) ? 'budget' : `error: ${errorMessage(error)}`)
  );
  let greeting: Tau2UserReply;
  try {
    greeting = await user.greet();
  } catch (error) {
    return abortFromError(error);
  }
  const messages: Tau2Message[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: greeting.message },
  ];
  let currentUser = greeting.message;
  while (turns < options.maxUserTurns) {
    if (budgetExhausted(options.budget)) return aborted('budget');
    try {
      const callsBefore = env.calls().length;
      const result = await agent.run({ messages });
      turns += 1;
      agentSteps += result.steps;
      agentTexts.push(result.answer);
      turnsLog.push({ user: currentUser, assistant: result.answer });
      messages.splice(0, messages.length, ...result.messages);
      // A human transfer ends the call: the customer does not keep waiting.
      if (env.calls().slice(callsBefore).some((call) => call.name === 'transfer_to_human_agents')) break;
      const reply = await user.respond(result.answer);
      if (reply.done) break;
      messages.push({ role: 'user', content: reply.message });
      currentUser = reply.message;
    } catch (error) {
      return abortFromError(error);
    }
  }
  const finalDigest = env.digest();
  const score = scoreTau2Episode({
    task,
    calls: env.calls(),
    agentMessages: agentTexts,
    targetDigest,
    finalDigest,
  });
  return {
    budgetStopped: false,
    record: {
      taskId: task.id,
      status: 'scored',
      abortedReason: null,
      reward: score.reward,
      score,
      turns,
      agentSteps,
      toolCalls: env.calls(),
      turnsLog,
      targetDigest,
      finalDigest,
    },
  };
}

/** Run the selected tasks and return per-episode records plus the summary. */
export async function runTau2Bench(options: Tau2RunOptions): Promise<Tau2RunResult> {
  validateOptions(options);
  const systemPrompt = buildTau2AgentSystemPrompt(options.policy, options.catalog);
  const episodes: Tau2EpisodeRecord[] = [];
  let status: Tau2RunResult['status'] = 'completed';
  for (const task of options.tasks) {
    if (budgetExhausted(options.budget)) {
      status = 'budget-exhausted';
      break;
    }
    const outcome = await runTau2Episode(task, options, systemPrompt);
    episodes.push(outcome.record);
    if (outcome.budgetStopped) {
      status = 'budget-exhausted';
      break;
    }
  }
  return { status, episodes, summary: summarizeTau2Episodes(episodes) };
}
