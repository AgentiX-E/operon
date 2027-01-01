// Example host wiring for the Playground Build entry.
//
// The host owns the runs it exposes: for each goal it recorded the planned
// steps, the diagnostics of the last generation (repair rounds, whether the
// repair budget is exhausted, and the tools that did not resolve), the frozen
// definition digest, the lineage generations and the recorded plan diffs. The
// surface projects that state over the five-key envelope; it does not plan,
// compile or repair, so a host with a real compiler keeps its own run store
// and answers with the same fields. Two actions complete the phase table: a
// frozen run exports its definition, and an unmet run rolls back to a
// generation its lineage recorded.

import { HOST_ERRORS, fail, requestPath } from './errors.js';

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export interface BuildStepRecord {
  readonly path: string;
  readonly kind: string;
}

export interface BuildDiagnosticRecord {
  readonly code: string;
  readonly path: string;
  readonly message?: string;
}

export interface BuildDiagnosticsRecord {
  readonly items: readonly BuildDiagnosticRecord[];
  readonly repairRounds: number;
  readonly repairExhausted: boolean;
  readonly unresolvedTools?: readonly string[];
}

export interface BuildGenerationRecord {
  readonly g: number;
  readonly verdict?: string | null;
}

export interface BuildSurfaceRun {
  readonly runId: string;
  readonly goal: string;
  readonly usedTokens?: number;
  readonly steps: readonly BuildStepRecord[];
  readonly diagnostics: BuildDiagnosticsRecord;
  readonly definitionDigest: string | null;
  readonly generations: readonly BuildGenerationRecord[];
  readonly planDiffs?: Readonly<Record<string, readonly unknown[]>>;
}

export interface BuildSurfaceHostOptions {
  readonly agentId: string;
  readonly sessionId: string;
  readonly runs: readonly BuildSurfaceRun[];
}

export interface BuildSurfaceRequest {
  readonly method?: string | undefined;
  readonly path?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
}

export interface BuildSurfaceReply {
  readonly status: number;
  readonly body: unknown;
}

export interface BuildSurfaceHost {
  handle(request: BuildSurfaceRequest): BuildSurfaceReply;
}

interface StoredRun {
  readonly runId: string;
  readonly goal: string;
  readonly usedTokens: number;
  readonly steps: readonly BuildStepRecord[];
  readonly diagnostics: BuildDiagnosticsRecord;
  readonly definitionDigest: string | null;
  readonly generations: readonly BuildGenerationRecord[];
  readonly planDiffs: Readonly<Record<string, readonly unknown[]>>;
}

const envelope = (result: unknown): BuildSurfaceReply => Object.freeze({
  status: 200,
  body: Object.freeze({
    results: Object.freeze([result]),
    applied: 1,
    degraded: false,
    checks: Object.freeze({ ok: true }),
    explain: Object.freeze({}),
  }),
});

const refusal = (status: number, code: string, message: string): BuildSurfaceReply => Object.freeze({
  status,
  body: Object.freeze({ code, message, retryable: false }),
});

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value.length === 0) {
    fail(HOST_ERRORS.INPUT, `${what} must be a non-empty string`, { what });
  }
  return value;
};

const count = (value: unknown, what: string, min: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    fail(HOST_ERRORS.INPUT, `${what} must be an integer >= ${min}`, { what });
  }
  return value;
};

function parseDiagnostics(raw: unknown, what: string): BuildDiagnosticsRecord {
  if (!isObject(raw)) fail(HOST_ERRORS.INPUT, `${what} must be an object`);
  if (!Array.isArray(raw.items)) fail(HOST_ERRORS.INPUT, `${what}.items must be an array`);
  const items = raw.items.map((item, at) => {
    if (!isObject(item)) fail(HOST_ERRORS.INPUT, `${what}.items[${at}] must be an object`);
    const code = text(item.code, `${what}.items[${at}].code`);
    const path = text(item.path, `${what}.items[${at}].path`);
    if (item.message === undefined) return Object.freeze({ code, path });
    return Object.freeze({ code, path, message: text(item.message, `${what}.items[${at}].message`) });
  });
  const repairRounds = count(raw.repairRounds, `${what}.repairRounds`, 0);
  if (typeof raw.repairExhausted !== 'boolean') {
    fail(HOST_ERRORS.INPUT, `${what}.repairExhausted must be a boolean`);
  }
  const rawTools = raw.unresolvedTools === undefined ? [] : raw.unresolvedTools;
  if (!Array.isArray(rawTools)) fail(HOST_ERRORS.INPUT, `${what}.unresolvedTools must be an array`);
  const unresolvedTools = rawTools.map((tool, at) => text(tool, `${what}.unresolvedTools[${at}]`));
  return Object.freeze({
    items: Object.freeze(items),
    repairRounds,
    repairExhausted: raw.repairExhausted,
    unresolvedTools: Object.freeze(unresolvedTools),
  });
}

function parsePlanDiffs(raw: unknown, what: string): Readonly<Record<string, readonly unknown[]>> {
  if (raw === undefined) return Object.freeze({});
  if (!isObject(raw)) fail(HOST_ERRORS.INPUT, `${what} must be an object`);
  const diffs: Record<string, readonly unknown[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    const match = /^([1-9]\d*):([1-9]\d*)$/.exec(key);
    if (match === null) fail(HOST_ERRORS.INPUT, 'a plan diff key is from:to', { key });
    const from = Number(match[1]);
    const to = Number(match[2]);
    if (from >= to) fail(HOST_ERRORS.INPUT, 'a plan diff range goes forward', { key });
    if (!Array.isArray(value)) fail(HOST_ERRORS.INPUT, 'a plan diff is an array of changes', { key });
    diffs[key] = Object.freeze([...value]);
  }
  return Object.freeze(diffs);
}

function parseRun(raw: unknown, index: number, seen: Set<string>): StoredRun {
  if (!isObject(raw)) fail(HOST_ERRORS.INPUT, `runs[${index}] must be an object`);
  const runId = text(raw.runId, `runs[${index}].runId`);
  if (seen.has(runId)) fail(HOST_ERRORS.INPUT, 'run ids must be unique', { runId });
  seen.add(runId);
  const goal = text(raw.goal, `runs[${index}].goal`);
  const usedTokens = raw.usedTokens === undefined ? 0 : count(raw.usedTokens, `runs[${index}].usedTokens`, 0);
  if (!Array.isArray(raw.steps)) fail(HOST_ERRORS.INPUT, `runs[${index}].steps must be an array`);
  const steps = raw.steps.map((step, at) => {
    if (!isObject(step)) fail(HOST_ERRORS.INPUT, `runs[${index}].steps[${at}] must be an object`);
    return Object.freeze({
      path: text(step.path, `runs[${index}].steps[${at}].path`),
      kind: text(step.kind, `runs[${index}].steps[${at}].kind`),
    });
  });
  const diagnostics = parseDiagnostics(raw.diagnostics, `runs[${index}].diagnostics`);
  const definitionDigest = raw.definitionDigest === null
    ? null
    : text(raw.definitionDigest, `runs[${index}].definitionDigest`);
  if (!Array.isArray(raw.generations)) fail(HOST_ERRORS.INPUT, `runs[${index}].generations must be an array`);
  let previous = 0;
  const generations = raw.generations.map((entry, at) => {
    if (!isObject(entry)) fail(HOST_ERRORS.INPUT, `runs[${index}].generations[${at}] must be an object`);
    const g = count(entry.g, `runs[${index}].generations[${at}].g`, 1);
    if (g <= previous) fail(HOST_ERRORS.INPUT, 'generation numbers must increase', { g });
    previous = g;
    const verdict = entry.verdict === undefined || entry.verdict === null
      ? null
      : text(entry.verdict, `runs[${index}].generations[${at}].verdict`);
    return Object.freeze({ g, verdict });
  });
  const planDiffs = parsePlanDiffs(raw.planDiffs, `runs[${index}].planDiffs`);
  return Object.freeze({
    runId,
    goal,
    usedTokens,
    steps: Object.freeze(steps),
    diagnostics,
    definitionDigest,
    generations: Object.freeze(generations),
    planDiffs,
  });
}

function parsePath(raw: string): { readonly path: string; readonly query: Record<string, string> } {
  const at = raw.indexOf('?');
  if (at === -1) return { path: raw, query: {} };
  const query: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(raw.slice(at + 1))) query[key] = value;
  return { path: raw.slice(0, at), query };
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function positive(raw: string | undefined, what: string): number {
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) {
    fail(HOST_ERRORS.INPUT, `${what} must be a positive integer`, { what });
  }
  return Number(raw);
}

/**
 * Build the Build surface of the example host. Every option is validated once
 * at construction so a misconfigured host fails before serving a request.
 */
export function createBuildSurfaceHost(options: BuildSurfaceHostOptions): BuildSurfaceHost {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'build surface host options must be an object');
  const agentId = text(options.agentId, 'agentId');
  const sessionId = text(options.sessionId, 'sessionId');
  if (!Array.isArray(options.runs) || options.runs.length === 0) {
    fail(HOST_ERRORS.INPUT, 'runs must be a non-empty array');
  }
  const seen = new Set<string>();
  const byId = new Map<string, StoredRun>();
  const byGoal = new Map<string, StoredRun>();
  for (let index = 0; index < options.runs.length; index += 1) {
    const run = parseRun(options.runs[index], index, seen);
    if (byGoal.has(run.goal)) fail(HOST_ERRORS.INPUT, 'run goals must be unique', { goal: run.goal });
    byId.set(run.runId, run);
    byGoal.set(run.goal, run);
  }

  function runOf(rawSegment: string): StoredRun | null {
    const runId = decodeSegment(rawSegment);
    if (runId === null) return null;
    const run = byId.get(runId);
    return run === undefined ? null : run;
  }

  function submit(body: unknown): Readonly<Record<string, unknown>> {
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'submit body must be an object');
    const goal = text(body.goal, 'goal');
    const run = byGoal.get(goal);
    if (run === undefined) fail(HOST_ERRORS.INPUT, 'no run was planned for that goal', { goal });
    return Object.freeze({ runId: run.runId, usedTokens: run.usedTokens });
  }

  function trigger(body: unknown): Readonly<Record<string, unknown>> {
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'trigger body must be an object');
    const runId = text(body.runId, 'runId');
    const definitionDigest = text(body.definitionDigest, 'definitionDigest');
    const run = byId.get(runId);
    if (run === undefined) fail(HOST_ERRORS.INPUT, 'unknown run', { runId });
    if (run.definitionDigest !== definitionDigest) {
      fail(HOST_ERRORS.INPUT, 'trigger digest does not match the frozen definition', { runId });
    }
    return Object.freeze({ runId, definitionDigest, started: true });
  }

  function replan(run: StoredRun, body: unknown): Readonly<Record<string, unknown>> {
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'replan body must be an object');
    const reason = text(body.reason, 'reason');
    return Object.freeze({ runId: run.runId, reason, accepted: true });
  }

  function exportDefinition(run: StoredRun): Readonly<Record<string, unknown>> {
    if (run.definitionDigest === null) {
      fail(HOST_ERRORS.INPUT, 'run has no frozen definition to export', { runId: run.runId });
    }
    return Object.freeze({
      runId: run.runId,
      definitionDigest: run.definitionDigest,
      steps: run.steps,
    });
  }

  function rollback(run: StoredRun, body: unknown): Readonly<Record<string, unknown>> {
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'rollback body must be an object');
    const target = count(body.toGeneration, 'toGeneration', 1);
    if (!run.generations.some((generation) => generation.g === target)) {
      fail(HOST_ERRORS.INPUT, 'rollback target is not a recorded generation', { toGeneration: target });
    }
    return Object.freeze({ runId: run.runId, generation: target, accepted: true });
  }

  function planDiff(run: StoredRun, query: Readonly<Record<string, string>>): Readonly<Record<string, unknown>> {
    const from = positive(query.from, 'from');
    const to = positive(query.to, 'to');
    if (from > to) fail(HOST_ERRORS.INPUT, 'plan diff ranges go forward', { from, to });
    const changes = run.planDiffs[`${from}:${to}`];
    if (changes === undefined) fail(HOST_ERRORS.INPUT, 'unknown plan diff range', { from, to });
    return Object.freeze({ changes });
  }

  function read(run: StoredRun, part: string, query: Readonly<Record<string, string>>): Readonly<Record<string, unknown>> {
    if (part === 'steps') return Object.freeze({ steps: run.steps });
    if (part === 'diagnostics') {
      return Object.freeze({
        items: run.diagnostics.items,
        repairRounds: run.diagnostics.repairRounds,
        repairExhausted: run.diagnostics.repairExhausted,
        unresolvedTools: run.diagnostics.unresolvedTools,
      });
    }
    if (part === 'definition') return Object.freeze({ digest: run.definitionDigest });
    if (part === 'lineage') return Object.freeze({ generations: run.generations });
    return planDiff(run, query);
  }

  return Object.freeze({
    handle(request: BuildSurfaceRequest): BuildSurfaceReply {
      const method = request?.method ?? 'GET';
      const target = parsePath(requestPath(request?.path));
      const query: Record<string, string> = { ...target.query, ...(isObject(request?.query) ? request.query : {}) };
      if (method === 'POST' && target.path === '/runs') return envelope(trigger(request?.body));
      const messages = /^\/agents\/([^/]+)\/sessions\/([^/]+)\/messages$/.exec(target.path);
      if (method === 'POST' && messages !== null) {
        const agent = decodeSegment(messages[1]!);
        const session = decodeSegment(messages[2]!);
        if (agent !== agentId || session !== sessionId) {
          return refusal(404, HOST_ERRORS.INPUT, 'unknown agent session');
        }
        return envelope(submit(request?.body));
      }
      const replanTarget = /^\/runs\/([^/]+)\/replan$/.exec(target.path);
      if (method === 'POST' && replanTarget !== null) {
        const run = runOf(replanTarget[1]!);
        if (run === null) return refusal(404, HOST_ERRORS.INPUT, 'unknown run');
        return envelope(replan(run, request?.body));
      }
      const rollbackTarget = /^\/runs\/([^/]+)\/rollback$/.exec(target.path);
      if (method === 'POST' && rollbackTarget !== null) {
        const run = runOf(rollbackTarget[1]!);
        if (run === null) return refusal(404, HOST_ERRORS.INPUT, 'unknown run');
        return envelope(rollback(run, request?.body));
      }
      const exportTarget = /^\/runs\/([^/]+)\/export$/.exec(target.path);
      if (method === 'GET' && exportTarget !== null) {
        const run = runOf(exportTarget[1]!);
        if (run === null) return refusal(404, HOST_ERRORS.INPUT, 'unknown run');
        return envelope(exportDefinition(run));
      }
      const part = /^\/runs\/([^/]+)\/(steps|diagnostics|definition|lineage|plan-diff)$/.exec(target.path);
      if (method === 'GET' && part !== null) {
        const run = runOf(part[1]!);
        if (run === null) return refusal(404, HOST_ERRORS.INPUT, 'unknown run');
        return envelope(read(run, part[2]!, query));
      }
      return refusal(404, HOST_ERRORS.INPUT, 'unknown route');
    },
  });
}
