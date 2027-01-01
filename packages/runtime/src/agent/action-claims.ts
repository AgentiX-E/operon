// Deterministic action-claim audit for model-driven tool sessions.
//
// A model that finishes a turn with prose can claim an action it never took
// ("I have archived the report", "Done - the message has been sent."). Hosts
// that replay or audit runs need to know whether such a claim is backed by a
// successful tool call in the same run. This module is a pure synchronous
// bookkeeper: `observe` records the tools that actually succeeded, `inspect`
// reads one assistant message and reports every past-tense action verb whose
// owning tool was never called, and `nudge` renders one corrective sentence a
// host can feed back into the conversation.
//
// Matching is deliberately conservative. A clause is only considered when it
// is not a question, carries neither a negation nor a deontic/future modal nor
// a conditional, mentions completion or a first-person subject, and places
// the past-tense verb after an auxiliary, a first-person pronoun or a common
// adverb (or at the start of the clause). Verb forms come from a small closed
// irregular table plus regular inflection; tool names are tokenised on camel
// case, snake case and punctuation so `send_message`, `sendMessage` and
// `messages.send` all own the verb `send`. Nothing here reads a clock, does
// I/O or calls a model.

export const ACTION_CLAIM_GUARD_SCHEMA = 'operon.agent.action-claim-guard/v1';

export const ACTION_CLAIM_VERDICT_CODES = Object.freeze({
  ALL_SUPPORTED: 'all_supported',
  UNSUPPORTED: 'unsupported',
  NO_CLAIMS: 'no_claims',
});

export interface ActionClaimRecord {
  /** Clause the verb was read from (trimmed, terminal punctuation kept). */
  readonly clause: string;
  /** Past-tense (or participle) surface form found in the clause. */
  readonly form: string;
  /** Base verb the form inflects. */
  readonly verb: string;
  /** Lowest-sorting tool name that owns the verb. */
  readonly tool: string;
}

export interface ActionClaimReport {
  readonly schema: typeof ACTION_CLAIM_GUARD_SCHEMA;
  readonly code: string;
  readonly claims: readonly ActionClaimRecord[];
  readonly supported: readonly ActionClaimRecord[];
  readonly unsupported: readonly ActionClaimRecord[];
  /** Corrective sentence for the first unsupported claim, or null. */
  readonly nudge: string | null;
}

export interface ActionClaimGuardStats {
  observed: number;
  succeeded: number;
  inspected: number;
  claims: number;
  supported: number;
  unsupported: number;
}

export interface ActionClaimGuard {
  readonly schema: typeof ACTION_CLAIM_GUARD_SCHEMA;
  /** Record one observed tool execution; only `ok === true` supports a claim. */
  observe(tool: unknown, ok?: unknown): void;
  /** Audit one assistant message against the tools observed so far. */
  inspect(content: unknown): ActionClaimReport;
  stats(): Readonly<ActionClaimGuardStats>;
  reset(): void;
}

interface VerbForms {
  readonly past: string;
  readonly participle: string;
}

const IRREGULAR_FORMS: ReadonlyArray<readonly [string, string, string]> = Object.freeze([
  ['be', 'was', 'been'], ['become', 'became', 'become'], ['begin', 'began', 'begun'],
  ['break', 'broke', 'broken'], ['bring', 'brought', 'brought'], ['build', 'built', 'built'],
  ['buy', 'bought', 'bought'], ['catch', 'caught', 'caught'], ['choose', 'chose', 'chosen'],
  ['come', 'came', 'come'], ['cut', 'cut', 'cut'], ['do', 'did', 'done'],
  ['draw', 'drew', 'drawn'], ['drive', 'drove', 'driven'], ['eat', 'ate', 'eaten'],
  ['fall', 'fell', 'fallen'], ['feel', 'felt', 'felt'], ['find', 'found', 'found'],
  ['fly', 'flew', 'flown'], ['forget', 'forgot', 'forgotten'], ['get', 'got', 'gotten'],
  ['give', 'gave', 'given'], ['go', 'went', 'gone'], ['grow', 'grew', 'grown'],
  ['have', 'had', 'had'], ['hear', 'heard', 'heard'], ['hide', 'hid', 'hidden'],
  ['hold', 'held', 'held'], ['keep', 'kept', 'kept'], ['know', 'knew', 'known'],
  ['lead', 'led', 'led'], ['leave', 'left', 'left'], ['lose', 'lost', 'lost'],
  ['make', 'made', 'made'], ['mean', 'meant', 'meant'], ['meet', 'met', 'met'],
  ['pay', 'paid', 'paid'], ['put', 'put', 'put'], ['read', 'read', 'read'],
  ['run', 'ran', 'run'], ['say', 'said', 'said'], ['see', 'saw', 'seen'],
  ['sell', 'sold', 'sold'], ['send', 'sent', 'sent'], ['set', 'set', 'set'],
  ['shake', 'shook', 'shaken'], ['shut', 'shut', 'shut'], ['sing', 'sang', 'sung'],
  ['sleep', 'slept', 'slept'], ['speak', 'spoke', 'spoken'], ['stand', 'stood', 'stood'],
  ['steal', 'stole', 'stolen'], ['swim', 'swam', 'swum'], ['take', 'took', 'taken'],
  ['teach', 'taught', 'taught'], ['tell', 'told', 'told'], ['think', 'thought', 'thought'],
  ['throw', 'threw', 'thrown'], ['wear', 'wore', 'worn'], ['win', 'won', 'won'],
  ['write', 'wrote', 'written'],
]);

const IRREGULAR: ReadonlyMap<string, VerbForms> = new Map(
  IRREGULAR_FORMS.map(([base, past, participle]) => [base, { past, participle }]),
);

function regularForms(base: string): VerbForms {
  if (base.endsWith('e')) {
    const form = `${base}d`;
    return { past: form, participle: form };
  }
  if (/[^aeiou]y$/.test(base)) {
    const form = `${base.slice(0, -1)}ied`;
    return { past: form, participle: form };
  }
  const vowels = base.split('').filter((letter) => 'aeiou'.includes(letter)).length;
  if (base.length <= 4 && vowels === 1 && /[aeiou][^aeiouwxy]$/.test(base)) {
    const form = `${base}${base.slice(-1)}ed`;
    return { past: form, participle: form };
  }
  const form = `${base}ed`;
  return { past: form, participle: form };
}

function verbForms(base: string): VerbForms {
  return IRREGULAR.get(base) ?? regularForms(base);
}

/** Split a tool name into lower-case alphabetic verb-candidate tokens. */
function toolTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => /^[a-z]{3,}$/.test(token));
}

const QUESTION = /\?/;
const NEGATED = /\b(?:not|never|cannot|can't|won't|unable|didn't|doesn't|don't|haven't|hasn't|hadn't|failed)\b/;
const MODAL = /\b(?:will|shall|would|could|should|can|may|might|need|needs|must|plan|plans|planning|going|let|please)\b/;
const CONDITIONAL = /\bif\b/;
const COMPLETION = /\b(?:i|we|done|completed|finished|successfully|already|just)\b|'ve\b|has been\b|have been\b/;
const PRE_VERB: ReadonlySet<string> = new Set([
  'i', 'we', 'have', 'has', 'had', 'been', 'was', 'were', 'already', 'just', 'also', 'now',
  'successfully', 'finally', 'then', 'and', 'so', 'thus', 'hence',
]);
const WORD = /[a-z']+/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readTools(options: unknown): readonly string[] {
  if (!isRecord(options)) throw new TypeError('action claim guard options must be an object');
  const raw = options.tools;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new TypeError('action claim guard tools must be a non-empty array of tool names');
  }
  const names: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new TypeError('action claim guard tools must be non-empty strings');
    }
    names.push(entry);
  }
  return names;
}

function splitClauses(content: string): string[] {
  const matches = content.match(/[^.!?\n]+[.!?]?/g);
  return matches === null ? [] : matches.map((clause) => clause.trim()).filter((clause) => clause.length > 0);
}

function clauseWords(clause: string): string[] {
  // Only called on clauses that carry a completion marker, so a word exists.
  return clause.toLowerCase().match(WORD) as string[];
}

interface OwnedForm {
  readonly verb: string;
  readonly tool: string;
}

function findVerb(
  words: readonly string[],
  forms: ReadonlyMap<string, OwnedForm>,
): (OwnedForm & { readonly form: string }) | null {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const owned = forms.get(word);
    if (owned === undefined) continue;
    if (index === 0 || PRE_VERB.has(words[index - 1]!)) return { form: word, ...owned };
  }
  return null;
}

/**
 * Create an action-claim guard for a closed set of tool names. The guard
 * records successful executions through `observe` and audits assistant prose
 * through `inspect`; it never touches I/O and never calls a model.
 */
export function createActionClaimGuard(options: unknown): ActionClaimGuard {
  const names = readTools(options);
  const pastForms = new Map<string, OwnedForm>();
  for (const name of [...names].sort()) {
    for (const token of toolTokens(name)) {
      const forms = verbForms(token);
      if (!pastForms.has(forms.past)) pastForms.set(forms.past, { verb: token, tool: name });
      if (!pastForms.has(forms.participle)) pastForms.set(forms.participle, { verb: token, tool: name });
    }
  }
  const called = new Set<string>();
  const counters: ActionClaimGuardStats = {
    observed: 0, succeeded: 0, inspected: 0, claims: 0, supported: 0, unsupported: 0,
  };

  function inspect(content: unknown): ActionClaimReport {
    if (typeof content !== 'string') throw new TypeError('action claim guard inspects strings');
    counters.inspected += 1;
    const claims: ActionClaimRecord[] = [];
    for (const clause of splitClauses(content)) {
      const lower = clause.toLowerCase();
      if (QUESTION.test(lower) || NEGATED.test(lower) || MODAL.test(lower) || CONDITIONAL.test(lower)) continue;
      if (!COMPLETION.test(lower)) continue;
      const words = clauseWords(clause);
      const match = findVerb(words, pastForms);
      if (match === null) continue;
      claims.push({ clause, form: match.form, verb: match.verb, tool: match.tool });
    }
    const supported = claims.filter((claim) => called.has(claim.tool));
    const unsupported = claims.filter((claim) => !called.has(claim.tool));
    counters.claims += claims.length;
    counters.supported += supported.length;
    counters.unsupported += unsupported.length;
    const code = claims.length === 0
      ? ACTION_CLAIM_VERDICT_CODES.NO_CLAIMS
      : unsupported.length === 0 ? ACTION_CLAIM_VERDICT_CODES.ALL_SUPPORTED : ACTION_CLAIM_VERDICT_CODES.UNSUPPORTED;
    const first = unsupported[0];
    const nudge = first === undefined
      ? null
      : `You reported "${first.form}" but no call to ${first.tool} succeeded in this run. `
        + `Call ${first.tool} now, or say plainly that the action was not taken.`;
    return Object.freeze({
      schema: ACTION_CLAIM_GUARD_SCHEMA,
      code,
      claims: Object.freeze(claims),
      supported: Object.freeze(supported),
      unsupported: Object.freeze(unsupported),
      nudge,
    });
  }

  return Object.freeze({
    schema: ACTION_CLAIM_GUARD_SCHEMA,
    observe(tool: unknown, ok: unknown = true): void {
      if (typeof tool !== 'string' || tool.trim() === '') {
        throw new TypeError('action claim guard observes a non-empty tool name');
      }
      if (typeof ok !== 'boolean') throw new TypeError('action claim guard observation needs a boolean ok');
      counters.observed += 1;
      if (ok) {
        counters.succeeded += 1;
        called.add(tool);
      }
    },
    inspect,
    stats: () => Object.freeze({ ...counters }),
    reset(): void {
      called.clear();
      counters.observed = 0;
      counters.succeeded = 0;
      counters.inspected = 0;
      counters.claims = 0;
      counters.supported = 0;
      counters.unsupported = 0;
    },
  });
}
