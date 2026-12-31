// The model-facing AskUser tool: one product-owned descriptor and one pure
// mapping from a model tool call to a closed AskUser envelope.
//
// AskUser is a durable question task, not a blocking phase. The model needs a
// wire-level way to raise one while a tool loop runs, so the product owns the
// descriptor (name, description, argument schema) and the call-to-envelope
// mapping here; hosts offer the descriptor in `tools` and route a call to
// `askUserRequestFromCall`. Nothing in this module knows about benchmarks,
// providers or a task family, and the descriptor is the single definition any
// host or measurement reuses.
//
// `metadata` is the generic carrier: the model may attach context (a trace id,
// a reference to what it was doing), and the host may attach its own context;
// on a key clash the host's value wins, so a model cannot rewrite a host
// identifier. Operon never interprets the object, and it never enters the
// question hash, so answer matching is unaffected by it.

import { ASK_ERROR_CODES, askMetadataProblem } from '@agentix-e/operon-specs';
import { AskError, createAskEnvelope } from './askuser.js';
import type { AskEnvelope } from './types.js';

export const ASK_USER_TOOL_NAME = 'operon_ask_user' as const;

/** The product-owned AskUser tool descriptor (OpenAI function-tool shape). */
export const ASK_USER_TOOL: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: ASK_USER_TOOL_NAME,
    description: 'Ask the user a durable question and suspend the task until they answer. Call this '
      + 'instead of guessing ONLY when the request cannot be carried out because a required parameter '
      + 'value was not given and cannot be derived, or because no available function can perform the '
      + 'requested action. Carry 2..4 concrete options the user can pick from; the user may still '
      + 'answer with free text. Do not call it when the request can already be carried out with the '
      + 'available functions.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        question: Object.freeze({
          type: 'string',
          description: 'The single question to ask the user for the missing information.',
        }),
        options: Object.freeze({
          type: 'array',
          minItems: 2,
          maxItems: 4,
          description: '2..4 concrete answers the user can pick from.',
          items: Object.freeze({
            type: 'object',
            properties: Object.freeze({
              label: Object.freeze({ type: 'string', description: 'Short label shown to the user.' }),
              value: Object.freeze({ type: 'string', description: 'Stable value returned when picked.' }),
              description: Object.freeze({ type: 'string', description: 'Optional longer explanation.' }),
              recommended: Object.freeze({ type: 'boolean', description: 'Marks the suggested default.' }),
            }),
            required: Object.freeze(['label', 'value']),
          }),
        }),
        slots: Object.freeze({
          type: 'array',
          items: Object.freeze({ type: 'string' }),
          description: '1..4 names of the values the answer fills; defaults to ["answer"].',
        }),
        metadata: Object.freeze({
          type: 'object',
          description: 'Opaque, bounded JSON context (for example a trace id) the host may use to identify the question.',
        }),
        irreversible: Object.freeze({
          type: 'boolean',
          description: 'True when the action the answer unblocks cannot be undone; defaults the policy to suspend-for-human.',
        }),
      }),
      required: Object.freeze(['question', 'options']),
    }),
  }),
});

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

/** True when a normalized model call names the product's AskUser tool. */
export function isAskUserCall(call: unknown): boolean {
  return isObject(call) && call.name === ASK_USER_TOOL_NAME;
}

/**
 * Parsed arguments of an AskUser call, or null when they are missing or not a
 * JSON object. A call may carry the arguments as JSON text (the wire shape) or
 * as an already-parsed object (a client that decodes before handing them over).
 */
export function askUserToolArguments(call: unknown): Record<string, unknown> | null {
  if (!isObject(call)) return null;
  const raw = call.arguments;
  if (isObject(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Question text carried by an AskUser call, or null when it is missing or blank. */
export function askUserQuestion(call: unknown): string | null {
  if (!isAskUserCall(call)) return null;
  const args = askUserToolArguments(call);
  if (args === null) return null;
  const question = args.question;
  if (typeof question !== 'string') return null;
  const trimmed = question.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Context the host attaches to a question the model raised. */
export interface AskUserToolContext {
  readonly questionId?: string;
  readonly source?: string;
  readonly generation?: number;
  readonly timeoutTicks?: number;
  readonly defaultPolicy?: string;
  readonly irreversible?: boolean;
  readonly actorScope?: readonly string[];
  /** Host context; merged over model metadata so host keys cannot be spoofed. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** One question the model raised: the text the user reads and its closed envelope. */
export interface AskUserRequest {
  readonly title: string;
  readonly envelope: Readonly<AskEnvelope>;
}

function metadataObject(value: unknown, label: string): Record<string, unknown> {
  if (!isObject(value)) throw new AskError(ASK_ERROR_CODES.METADATA_INVALID, `${label} must be an object`);
  return value;
}

/**
 * Map an AskUser tool call to a closed envelope. The question text becomes the
 * request title (the human-readable prompt); the envelope keeps the closed
 * contract: slots default to `answer`, options must be 2..4, metadata is the
 * model's carrier merged under the host's context, and the source defaults to
 * `operon://agent/ask-tool`. Malformed calls throw AskError and never produce a
 * half-built envelope.
 */
export function askUserRequestFromCall(call: unknown, context: AskUserToolContext = {}): AskUserRequest {
  if (!isAskUserCall(call)) {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, `not an ${ASK_USER_TOOL_NAME} call`);
  }
  const args = askUserToolArguments(call);
  if (args === null) throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'ask tool arguments must be a JSON object');
  const title = askUserQuestion(call);
  if (title === null) throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'ask tool needs a non-empty question');

  const modelMetadata = args.metadata;
  const hostMetadata = context.metadata;
  let metadata: Record<string, unknown> | undefined;
  if (modelMetadata === undefined && hostMetadata === undefined) {
    metadata = undefined;
  } else {
    const merged: Record<string, unknown> = {};
    if (modelMetadata !== undefined) Object.assign(merged, metadataObject(modelMetadata, 'ask tool metadata'));
    if (hostMetadata !== undefined) Object.assign(merged, metadataObject(hostMetadata, 'context metadata'));
    const problem = askMetadataProblem(merged);
    if (problem !== null) throw new AskError(ASK_ERROR_CODES.METADATA_INVALID, `metadata is not a valid carrier (${problem})`);
    metadata = merged;
  }

  const envelope = createAskEnvelope({
    slots: args.slots === undefined ? ['answer'] : args.slots,
    options: args.options,
    source: context.source ?? 'operon://agent/ask-tool',
    ...(context.questionId === undefined ? {} : { questionId: context.questionId }),
    ...(context.generation === undefined ? {} : { generation: context.generation }),
    ...(context.timeoutTicks === undefined ? {} : { timeoutTicks: context.timeoutTicks }),
    ...(context.defaultPolicy === undefined ? {} : { defaultPolicy: context.defaultPolicy }),
    ...(context.irreversible === undefined && typeof args.irreversible !== 'boolean'
      ? {} : { irreversible: context.irreversible ?? args.irreversible }),
    ...(context.actorScope === undefined ? {} : { actorScope: context.actorScope }),
    ...(metadata === undefined ? {} : { metadata }),
  });
  return Object.freeze({ title, envelope });
}
