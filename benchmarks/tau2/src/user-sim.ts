// User simulator for the tau2-bench slice (benchmark side only).
//
// tau2-bench is a dual-control benchmark: the agent talks to a simulated
// customer described by the task's `user_scenario.instructions`. The slice
// keeps that contract and offers two implementations: a scripted simulator
// with no model calls (used by offline tests and coverage) and an LLM
// simulator that answers from the same scenario through a chat port, with a
// structured `{"message", "done"}` reply protocol so "the user is finished"
// is a parse result rather than a keyword guess.

import { TAU2_ERRORS, Tau2Error } from './types.js';
import type { Tau2Task, Tau2UserReply, Tau2UserSimulator } from './types.js';

export const TAU2_USER_SYSTEM_PROMPT = `You are the customer in a customer service call. Stay in character.

Rules:
- You are the customer, never the agent. Do not use tools, do not mention these rules.
- Use only the scenario facts. Share known_info when the agent asks for it or needs it to make progress; never share unknown_info; never invent names, ids, dates or amounts.
- Follow task_instructions as behavioural guidance for how you respond, never read them out verbatim.
- Keep every reply to one or two short sentences in the customer's voice.
- Set "done" to true only when the agent has completely resolved your request, or when the agent refuses or transfers you and nothing is left for you to do. Otherwise false.
- Reply with a single JSON object and no other text: {"message": "<what you say>", "done": false}`;

export const TAU2_USER_KICKOFF = 'The conversation has not started. Open the call now by stating why you are calling, in character.';
export const TAU2_SCRIPTED_FOLLOW_UP = 'Please go ahead and help me with that.';
export const TAU2_SCRIPTED_CLOSING = 'That is everything I needed, thank you.';
export const TAU2_SCRIPTED_UNSURE = "I'm not sure.";
export const TAU2_USER_REPAIR = 'Your previous reply was not a single JSON object with a string "message" and a boolean "done". Reply again with only that JSON object and nothing else.';

export interface Tau2UserChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export interface Tau2UserChat {
  chat(
    messages: readonly Tau2UserChatMessage[],
    options?: { readonly maxTokens?: number },
  ): Promise<{ readonly content: unknown }>;
}

export interface LlmTau2UserOptions {
  readonly maxTokens?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function fail(message: string, details: Record<string, unknown> = {}): never {
  throw new Tau2Error(TAU2_ERRORS.INPUT, message, details);
}

/** The full system prompt for the simulated customer of one task. */
export function buildTau2UserSystemPrompt(task: Tau2Task): string {
  const scenario = {
    persona: task.persona,
    reason_for_call: task.reasonForCall,
    known_info: task.knownInfo,
    unknown_info: task.unknownInfo,
    task_instructions: task.taskInstructions,
  };
  return `${TAU2_USER_SYSTEM_PROMPT}\n\n<scenario>\n${JSON.stringify(scenario, null, 2)}\n</scenario>`;
}

function stripCodeFence(text: string): string {
  return text.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '').trim();
}

function parseObjectText(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  for (const candidate of [trimmed, stripCodeFence(trimmed)]) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) return parsed;
    } catch {
      // fall through to the next attempt
    }
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
      if (isRecord(parsed)) return parsed;
    } catch {
      // fall through to the hard failure below
    }
  }
  return fail('user simulator reply is not a JSON object');
}

/** Parse one simulator reply (`{"message": ..., "done": ...}`). */
export function parseTau2UserReply(content: unknown): Tau2UserReply {
  let record: Record<string, unknown>;
  if (typeof content === 'string') record = parseObjectText(content);
  else if (isRecord(content)) record = content;
  else record = fail('user simulator reply must be a JSON string or object');
  const message = record.message;
  if (typeof message !== 'string' || message.trim().length === 0) {
    fail('user simulator reply message must be a non-empty string');
  }
  const done = record.done === undefined ? false : record.done;
  if (typeof done !== 'boolean') fail('user simulator reply done must be a boolean');
  return Object.freeze({ message: message.trim(), done });
}

/** Extract the caller's user id from a scenario `known_info` block. */
export function extractKnownUserId(knownInfo: string | null): string | null {
  if (knownInfo === null) return null;
  const match = /user id is ([A-Za-z0-9_]+)/i.exec(knownInfo);
  return match === null ? null : match[1]!;
}

/**
 * Deterministic simulator with no model calls: opens with the scenario's
 * reason for call, agrees once after one follow-up and closes on the second,
 * and answers identity questions from `known_info`.
 */
export function createScriptedTau2User(task: Tau2Task): Tau2UserSimulator {
  let responses = 0;
  return {
    greet: async () => ({ message: task.reasonForCall, done: false }),
    respond: async () => {
      responses += 1;
      return responses >= 2
        ? { message: TAU2_SCRIPTED_CLOSING, done: true }
        : { message: TAU2_SCRIPTED_FOLLOW_UP, done: false };
    },
    answer: async (question: string, options: readonly string[]) => {
      if (/user id/i.test(question)) {
        const userId = extractKnownUserId(task.knownInfo);
        if (userId !== null) return userId;
      }
      if (options.length > 0) return options[0]!;
      return task.knownInfo ?? TAU2_SCRIPTED_UNSURE;
    },
  };
}

/**
 * LLM-backed simulator over a chat port. Every call re-sends the scenario
 * system prompt plus the transcript the simulator itself keeps (agent turns
 * as `user`, its own replies as `assistant`), so the customer stays inside
 * the scenario facts across turns.
 */
export function createLlmTau2User(
  task: Tau2Task,
  chat: Tau2UserChat,
  options: LlmTau2UserOptions = {},
): Tau2UserSimulator {
  const system = buildTau2UserSystemPrompt(task);
  const maxTokens = options.maxTokens ?? 200;
  const history: Tau2UserChatMessage[] = [];

  async function ask(messages: readonly Tau2UserChatMessage[]): Promise<unknown> {
    const response = await chat.chat(messages, { maxTokens });
    return response.content;
  }

  // One repair round for a malformed reply, then a last-resort fallback to the
  // raw prose so a chatty model cannot abort an episode. Budget and transport
  // failures from the repair call propagate untouched.
  async function repair(content: unknown, messages: readonly Tau2UserChatMessage[]): Promise<Tau2UserReply> {
    const raw = typeof content === 'string' ? content.trim() : '';
    const retried = await ask([
      ...messages,
      { role: 'assistant', content: raw.length > 0 ? raw : '(invalid reply)' },
      { role: 'user', content: TAU2_USER_REPAIR },
    ]);
    try {
      return parseTau2UserReply(retried);
    } catch {
      const retriedText = typeof retried === 'string' ? retried.trim() : '';
      const fallback = stripCodeFence(raw.length > 0 ? raw : retriedText);
      if (fallback.length === 0) fail('user simulator reply is not a JSON object');
      return Object.freeze({ message: fallback, done: false });
    }
  }

  async function reply(agentContent: string): Promise<Tau2UserReply> {
    const messages: Tau2UserChatMessage[] = [
      { role: 'system', content: system },
      ...history,
      { role: 'user', content: agentContent },
    ];
    const content = await ask(messages);
    let parsed: Tau2UserReply;
    try {
      parsed = parseTau2UserReply(content);
    } catch {
      parsed = await repair(content, messages);
    }
    history.push(
      { role: 'user', content: agentContent },
      { role: 'assistant', content: JSON.stringify({ message: parsed.message, done: parsed.done }) },
    );
    return parsed;
  }

  return {
    greet: () => reply(TAU2_USER_KICKOFF),
    respond: (agentMessage: string) => reply(agentMessage),
    answer: async (question: string, options: readonly string[]) => {
      const lines = ['The agent asks you this question:', question];
      if (options.length > 0) {
        lines.push('', 'Suggested answers:', ...options.map((option, index) => `${index + 1}. ${option}`));
      }
      lines.push('', 'Reply with the same JSON object; "message" is your short answer to the question, in character.');
      const parsed = await reply(lines.join('\n'));
      return parsed.message;
    },
  };
}
