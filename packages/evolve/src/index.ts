// Self-evolution acceptance authority: the single place where a candidate edit
// set can replace the incumbent harness.
//
// `selectRound` is a pure function: the same state, candidate and options
// produce byte-identical output, so an acceptance log can be replayed and
// audited. The seven regularising parts act in a fixed order:
//
//   1. annealBudget       -- how many edits a round is allowed at all
//   2. screenBeforeScore  -- leaks are refused before any evaluation is paid for
//   3. boundedRepair      -- a refused candidate keeps the edits nobody accused
//   4. ledgerYield        -- the credit of an edit is the best of the recent window
//   5. noiseFloor         -- gain must exceed z * sd(null difference)
//   6. cost rule          -- a real gain pays for its cost; an in-band move earns
//                            credit only by saving cost or by adding structure
//   7. pruneSet           -- machinery that stopped paying is named, not kept
//
// Scores are percentages in hundredths (`0..10000`) and every threshold is an
// integer or an exact ratio, so a comparison never depends on the last bit of
// a float. Nothing in this module reads a clock, a file, the environment or a
// random source.

/** The nine surfaces a candidate may edit. */
export const COMPONENTS: readonly string[] = Object.freeze([
  'prompt', 'control_flow', 'config', 'output_plumbing', 'context_mgmt',
  'client_tool', 'skill', 'memory', 'subagent',
]);

/** The four structural mechanisms: the only edits that count as novelty. */
export const STRUCTURAL: readonly string[] = Object.freeze([
  'client_tool', 'skill', 'memory', 'subagent',
]);

export interface RrsiPolicy {
  readonly rounds: number;
  readonly budgetTable: readonly number[];
  readonly ledgerWindow: number;
  readonly z: number;
  /** Allowed cost growth as a fraction of the incumbent cost, before the gain term. */
  readonly beta0: number;
  /** One percentage point of gain buys 19% more cost: +3.9pp buys up to 184%. */
  readonly beta1: number;
  /** An in-band move has to save at least this fraction of cost to earn credit. */
  readonly saveFraction: number;
  readonly stallRounds: number;
}

export const RRSI: RrsiPolicy = Object.freeze({
  rounds: 20,
  /** Rounds 1..8 allow 4 edits, 9..13 allow 3, 14..20 allow 2. */
  budgetTable: Object.freeze([...Array<number>(8).fill(4), ...Array<number>(5).fill(3), ...Array<number>(7).fill(2)]),
  ledgerWindow: 4,
  z: 2.0,
  beta0: 0.10,
  beta1: 19,
  saveFraction: 0.05,
  stallRounds: 3,
});

/**
 * The edit budget of round `t` (1-based).
 *
 * The table is data because the annealing schedule is a table: a late round is
 * not allowed to make as many edits as the first round, and the last round is 2
 * rather than 1 because the final round is the one attribution depends on.
 */
export function annealBudget(t: number, rounds: number = RRSI.rounds): number {
  if (!Number.isInteger(t) || t < 1) throw new RangeError('round must be a positive integer');
  if (!Number.isInteger(rounds) || rounds < 1) throw new RangeError('rounds must be a positive integer');
  const table = rounds === RRSI.rounds
    ? RRSI.budgetTable
    : Array.from({ length: rounds }, (_, index) => {
      const fraction = index / Math.max(1, rounds - 1);
      return Math.max(2, Math.round(4 - 2 * fraction));
    });
  return table[Math.min(t, rounds) - 1] as number;
}

export interface EvolutionEdit {
  readonly id: string;
  readonly component?: string;
  readonly components?: readonly string[];
  readonly kind?: string;
  readonly text?: string;
  readonly value?: unknown;
  readonly added?: boolean;
}

export interface NormalizedEdit {
  readonly id: string;
  readonly component: string;
  readonly components: readonly string[];
  readonly kind: 'structural' | 'parametric';
  readonly relabelled: boolean;
  readonly structural: boolean;
  readonly text?: string;
  readonly value?: unknown;
  readonly added?: boolean;
}

/**
 * Fix `kind` from the diff itself. A proposer's label is a claim, not evidence;
 * a label that disagrees with the touched components is corrected here.
 */
export function normalizeEdit(edit: EvolutionEdit): NormalizedEdit {
  const components = edit.components !== undefined && edit.components.length > 0
    ? edit.components
    : [edit.component ?? 'prompt'];
  const structural = components.some((component) => STRUCTURAL.includes(component));
  const kind = structural ? 'structural' : 'parametric';
  const normalized: NormalizedEdit = {
    id: edit.id,
    component: components[0] as string,
    components,
    kind,
    relabelled: (edit.kind ?? '') !== kind,
    structural,
  };
  return {
    ...normalized,
    ...(edit.text === undefined ? {} : { text: edit.text }),
    ...(edit.value === undefined ? {} : { value: edit.value }),
    ...(edit.added === undefined ? {} : { added: edit.added }),
  };
}

export interface ScreenFinding {
  readonly editId: string;
  readonly pattern: string;
}

export interface ScreenResult {
  readonly ok: boolean;
  readonly findings: readonly ScreenFinding[];
  readonly screened: true;
}

/**
 * Patterns that reveal a copy of the measurement environment inside a
 * candidate: a task id in a prompt, or a branch on the tier the run happens to
 * be in. The screen is a pure function of the candidate text, so it costs
 * nothing and cannot be talked out of its verdict by a proposer.
 */
const LEAK_PATTERNS: readonly { readonly id: string; readonly re: RegExp }[] = Object.freeze([
  { id: 'task-id', re: /\bTB\d{2}-\d{3}\b/ },
  { id: 'benchmark-name', re: /\b(swe-bench|swebench|terminal-bench|osworld|bird-interact|liveclawbench)\b/i },
  { id: 'env-specific', re: /(tier\s*===?\s*['"]eval['"]|X_OPERON_MODE|OPERON_EVAL)/ },
]);

/** Screen candidate entries before an evaluation is bought. */
export function screenBeforeScore(entries: readonly EvolutionEdit[]): ScreenResult {
  const findings: ScreenFinding[] = [];
  for (const entry of entries) {
    const text = typeof entry.text === 'string' ? entry.text : JSON.stringify(entry.value ?? '');
    for (const pattern of LEAK_PATTERNS) {
      if (pattern.re.test(text)) findings.push({ editId: entry.id, pattern: pattern.id });
    }
  }
  return { ok: findings.length === 0, findings, screened: true };
}

export interface RepairResult {
  readonly kept: readonly EvolutionEdit[];
  readonly removed: readonly string[];
  readonly ok: boolean;
  readonly reason: 'reformed' | 'nothing-left';
}

/**
 * Keep the edits nobody accused. A refusal that drops the whole candidate
 * starves the proposer, so the repair removes exactly the accused edits and
 * reports how many survived; a candidate with nothing left is rejected.
 */
export function boundedRepair(
  entries: readonly EvolutionEdit[],
  findings: readonly ScreenFinding[],
): RepairResult {
  const accused = new Set(findings.map((finding) => finding.editId));
  const kept = entries.filter((entry) => !accused.has(entry.id));
  const removed = entries.filter((entry) => accused.has(entry.id)).map((entry) => entry.id);
  return {
    kept,
    removed,
    ok: kept.length > 0,
    reason: kept.length > 0 ? 'reformed' : 'nothing-left',
  };
}

export interface LedgerEntry {
  readonly component?: string;
  readonly components?: readonly string[];
  readonly yield: number;
  readonly costDelta?: number;
}

function componentList(entry: LedgerEntry): readonly string[] {
  if (entry.components !== undefined) return entry.components;
  return entry.component === undefined ? [] : [entry.component];
}

/**
 * What the evidence ledger says a component is worth: the best of the recent
 * window, not the last result, so one bad draw cannot condemn a component.
 */
export function ledgerYield(
  history: readonly LedgerEntry[],
  window: number = RRSI.ledgerWindow,
): LedgerEntry | null {
  const recent = history.slice(-window);
  if (recent.length === 0) return null;
  let best = recent[0] as LedgerEntry;
  for (const entry of recent) {
    if (entry.yield > best.yield) best = entry;
  }
  return best;
}

export interface ComponentCredit {
  yield: number;
  costDelta: number;
  rounds: number;
}

/** Per-component cumulative credit over the accepted history. */
export function componentCredit(history: readonly LedgerEntry[]): Record<string, ComponentCredit> {
  const credit: Record<string, ComponentCredit> = {};
  for (const component of COMPONENTS) credit[component] = { yield: 0, costDelta: 0, rounds: 0 };
  for (const entry of history) {
    for (const component of componentList(entry)) {
      const cell = credit[component] ?? { yield: 0, costDelta: 0, rounds: 0 };
      cell.yield += entry.yield;
      cell.costDelta += entry.costDelta ?? 0;
      cell.rounds += 1;
      credit[component] = cell;
    }
  }
  return credit;
}

/**
 * Components that were accepted and have stopped paying: cumulative yield over
 * the last `window` rounds is non-positive. The set is advice to the next
 * proposer, not a deletion; the ledger is append-only.
 */
export function pruneSet(
  history: readonly LedgerEntry[],
  options: { readonly window?: number } = {},
): string[] {
  const window = options.window ?? RRSI.stallRounds;
  const credit: Record<string, number> = {};
  for (const entry of history.slice(-window)) {
    for (const component of componentList(entry)) {
      credit[component] = (credit[component] ?? 0) + entry.yield;
    }
  }
  return Object.keys(credit).filter((component) => (credit[component] as number) <= 0).sort();
}

/**
 * How large a difference has to be before it is a difference. `nullDiffs` are
 * differences between two evaluations of the same harness; their sample
 * standard deviation sets the scale, so the floor is `z * sd`.
 */
export function noiseFloor(nullDiffs: readonly number[], z: number = RRSI.z): number {
  if (nullDiffs.length < 2) return 0;
  const mean = nullDiffs.reduce((sum, value) => sum + value, 0) / nullDiffs.length;
  const variance = nullDiffs.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (nullDiffs.length - 1);
  return Number((z * Math.sqrt(variance)).toFixed(2));
}

export interface CostRuleOptions {
  readonly beta0?: number | undefined;
  readonly beta1?: number | undefined;
}

/** Allowed cost of a candidate that improved by `dS` (hundredths of a point). */
export function allowedCost(
  incumbentCost: number,
  dS: number,
  options: CostRuleOptions = {},
): number {
  const beta0 = options.beta0 ?? RRSI.beta0;
  const beta1 = options.beta1 ?? RRSI.beta1;
  const gain = Math.max(0, dS) / 10000;
  return incumbentCost * (1 + beta0 + beta1 * gain);
}

export interface Incumbent {
  readonly id: string;
  readonly score: number;
  readonly cost: number;
}

export interface AcceptedRecord extends LedgerEntry {
  readonly round: number;
  readonly id: string;
  readonly score: number;
  readonly cost: number;
  readonly dS: number;
  readonly components: readonly string[];
  readonly structural: boolean;
  readonly reason: string;
}

export interface RejectedRecord {
  readonly id: string;
  readonly reason: string;
  readonly [key: string]: unknown;
}

export interface SearchState {
  readonly round: number;
  /** The best score ever accepted; it only ever rises. */
  readonly S_star: number;
  readonly incumbent: Incumbent | null;
  readonly history: readonly AcceptedRecord[];
  readonly acceptedIds: readonly string[];
  readonly rejected: readonly RejectedRecord[];
  readonly stalled: number;
  readonly triedKinds: readonly string[];
}

/** The initial state of a search: no incumbent accepted yet. */
export function initialState(options: { readonly S_star?: number } = {}): SearchState {
  return {
    round: 0,
    S_star: options.S_star ?? 0,
    incumbent: null,
    history: [],
    acceptedIds: [],
    rejected: [],
    stalled: 0,
    triedKinds: [],
  };
}

export interface EvolutionCandidate {
  readonly id: string;
  readonly score: number;
  readonly cost: number;
  readonly edits?: readonly EvolutionEdit[];
  readonly screened?: boolean;
  readonly screen?: ScreenResult;
  readonly guards?: Readonly<Record<string, boolean>>;
}

export interface AllowOptions {
  readonly rounds?: number;
  readonly beta0?: number;
  readonly beta1?: number;
  readonly saveFraction?: number;
}

export interface SelectRoundOptions {
  readonly delta?: number;
  readonly round?: number;
  readonly allow?: AllowOptions;
}

export interface RoundVerdict {
  readonly verdict: 'accept' | 'reject';
  readonly reason: string;
  readonly round: number;
  readonly budget: number;
  readonly edits: number;
  readonly next?: AcceptedRecord;
  readonly state: SearchState;
}

/**
 * One round. Returns the verdict and the next state; the input state is never
 * modified. Gate order is the non-compensatory order: budget -> screen ->
 * guards -> floor -> cost -> acceptance, so a candidate rejected at any step
 * cannot buy its way past a later one with a higher score.
 */
export function selectRound(
  state: SearchState,
  candidate: EvolutionCandidate,
  options: SelectRoundOptions = {},
): RoundVerdict {
  const delta = options.delta ?? 0;
  const round = options.round ?? state.round + 1;
  const allow = options.allow ?? {};
  const budget = annealBudget(round, allow.rounds ?? RRSI.rounds);
  const edits = (candidate.edits ?? []).map(normalizeEdit);
  const reject = (reason: string, extra: Record<string, unknown> = {}): RoundVerdict => ({
    verdict: 'reject',
    reason,
    round,
    budget,
    edits: edits.length,
    state: {
      ...state,
      round,
      stalled: state.stalled + 1,
      rejected: [...state.rejected, { id: candidate.id, reason, ...extra }].slice(-50),
    },
  });

  // 1. budget: an over-budget round is not a round.
  if (edits.length > budget) return reject('budget', { budget, edits: edits.length });

  // 2. screening: before any evaluation cost is paid.
  if (candidate.screened !== true) return reject('unscreened');
  if (candidate.screen !== undefined && candidate.screen.ok === false) {
    const repair = boundedRepair(edits, candidate.screen.findings);
    return reject('leak', { findings: candidate.screen.findings, repair: repair.reason, kept: repair.kept.length });
  }

  // 3. semantic guards: non-compensatory, a high score cannot buy one back.
  for (const [name, ok] of Object.entries(candidate.guards ?? {})) {
    if (!ok) return reject(`guard:${name}`);
  }

  const prev = state.incumbent;
  const score = candidate.score;
  const cost = candidate.cost;

  // 4. first acceptance: there is nothing to improve on.
  if (prev === null) {
    return accept(state, candidate, edits, { reason: 'first', dS: score, round, budget });
  }

  const dS = score - prev.score;
  const inBand = dS <= delta;

  // 5. noise floor: a difference inside the band is not a gain.
  if (!inBand) {
    // 6a. cost rule, gain branch: a real gain pays for its cost.
    const allowed = allowedCost(prev.cost, dS, { beta0: allow.beta0, beta1: allow.beta1 });
    if (cost > allowed) return reject('cost', { dS, cost, allowed: Math.round(allowed) });
    return accept(state, candidate, edits, { reason: 'gain', dS, round, budget });
  }

  // 6b. cost rule, in-band branch: earn credit by saving cost or by adding a
  // structural mechanism; a same-cost in-band edit with neither is complexity.
  const saved = prev.cost > 0 ? (prev.cost - cost) / prev.cost : 0;
  const addsStructure = edits.some((edit) => edit.structural && edit.added !== false);
  if (saved >= (allow.saveFraction ?? RRSI.saveFraction)) {
    return accept(state, candidate, edits, { reason: 'saves-cost', dS, round, budget });
  }
  if (addsStructure && dS >= 0 && cost <= prev.cost) {
    return accept(state, candidate, edits, { reason: 'structure', dS, round, budget });
  }
  return reject('in-band-no-credit', { dS, delta, saved: Number(saved.toFixed(4)), addsStructure });
}

function accept(
  state: SearchState,
  candidate: EvolutionCandidate,
  edits: readonly NormalizedEdit[],
  outcome: { readonly reason: string; readonly dS: number; readonly round: number; readonly budget: number },
): RoundVerdict {
  const previous = state.incumbent;
  const costDelta = previous === null || previous.cost === 0
    ? 0
    : (candidate.cost - previous.cost) / previous.cost;
  const record: AcceptedRecord = {
    round: outcome.round,
    id: candidate.id,
    score: candidate.score,
    cost: candidate.cost,
    dS: outcome.dS,
    yield: outcome.dS,
    costDelta: Number(costDelta.toFixed(4)),
    components: [...new Set(edits.flatMap((edit) => [...edit.components]))],
    structural: edits.some((edit) => edit.structural),
    reason: outcome.reason,
  };
  return {
    verdict: 'accept',
    reason: outcome.reason,
    round: outcome.round,
    budget: outcome.budget,
    edits: edits.length,
    next: record,
    state: {
      ...state,
      round: outcome.round,
      incumbent: { id: candidate.id, score: candidate.score, cost: candidate.cost },
      // S* only ever rises: a string of small decreases can never walk the bar down.
      S_star: Math.max(state.S_star, candidate.score),
      history: [...state.history, record],
      acceptedIds: [...state.acceptedIds, candidate.id],
      stalled: 0,
      triedKinds: [...new Set([...state.triedKinds, ...edits.map((edit) => edit.kind)])],
    },
  };
}

export interface ProposerPlan {
  readonly round: number;
  readonly budget: number;
  readonly stalled: boolean;
  readonly reserve: string | null;
  readonly windowYield: LedgerEntry | null;
  readonly prune: readonly string[];
}

/**
 * What the next proposer is told. A stalled search keeps one slot for a
 * structural kind that has never been tried; the slot is an instruction about
 * the next candidate, not a label on the last one.
 */
export function proposerPlan(
  state: SearchState,
  options: { readonly stallRounds?: number } = {},
): ProposerPlan {
  const round = state.round + 1;
  const budget = annealBudget(round);
  const untried = STRUCTURAL.filter((kind) => !state.triedKinds.includes(kind));
  const stalled = state.stalled >= (options.stallRounds ?? RRSI.stallRounds);
  const reserve = stalled && untried.length > 0 ? untried[0] as string : null;
  return {
    round,
    budget,
    stalled,
    reserve,
    windowYield: ledgerYield(state.history),
    prune: pruneSet(state.history),
  };
}
