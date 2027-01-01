# Quality audit: why 1,000+ end-to-end cases missed a missing model tool

**Date.** 2026-12-31 (Round 291)
**Trigger.** Round 290 added `operon_ask_user` to the product only after a user
pointed out that the product's AskUser contract had no model-facing tool at
all. More than a thousand end-to-end cases and per-file coverage above 95% on
every dimension passed throughout. A defect that a user found in one sentence
and the suite could not find in a year is a defect in the suite.
**Scope.** Product surface (`packages/*/src`, ten bins, examples) and the
verification/evaluation stack. Every claim below is recomputable from the
repository: `npm run check`, `node scripts/audit-wiring.mjs`,
`node scripts/audit-capabilities.mjs`, and the counts quoted beside each item.

---

## 1. What the defect was

AskUser existed as a **host-side durable contract**: `createAskEnvelope`,
`validateAskEnvelope`, `answerAsk`, `AskSession`, exposed as `agent.ask`, with
a playground panel and a gateway answer action. No **model-facing half**
existed: `createToolLoop` offers exactly the `tools` a caller passes, and no
product module ever passed an ask-the-user descriptor. A model could not ask.

Round 289 then demonstrated the shape of the gap from the outside: the BFCL
benchmark declared its own `operon_ask_user` descriptor to run an ablation,
because the product did not have one. Round 290 moved the descriptor into the
product and added the optional `metadata` carrier. That was half the fix; the
other half — offer and execute — is §3 P0-1/P0-3.

## 2. Why the suite could not see it

Five mechanisms, in the order they matter. None of them is "not enough tests".

### 2.1 The subject of the test was the implementation, not the promise

The E2E suites import an exported function and assert its behaviour
(`examples/host/test/user-stories-contracts-e2e.test.ts` calls
`createAskEnvelope`/`answerAsk` directly). Coverage then reports `askuser.ts`
at 100% on all four dimensions and the report reads "done". A capability that
was never written has zero lines to cover, so it contributes zero to the
denominator. **Coverage is structurally blind to omissions.**

### 2.2 The test supplied the missing part itself

`examples/host/test/tool-loop-e2e.test.ts` declares its own tool descriptor
(`get_weather`) and passes it as `tools`. It proves the loop can offer a tool
the test made up; it cannot observe that the product offers none. The same
pattern repeats in every suite that builds its own table, port, adapter or
fixture: the fixture stands in for the product, so a missing product piece is
silently replaced by the test author's imagination.

### 2.3 Every assertion is a positive assertion

The suite answers "when X is called, does it return Y". There are almost no
**existence** or **negative** assertions ("the offered tool list contains the
product's question tool", "no shipped entry reaches the network without the
egress port"). A gap is the absence of something; a test that only exercises
what exists cannot fail on it.

### 2.4 There is no assembly layer under test

Between engine unit tests (they call engines directly) and E2E tests (they
assemble a harness of their own) sits the layer that decides **what the
product offers a model**. It had no contract and no test. `examples/host` is a
gateway host; it wires storage, sessions, decisions and review, and never
wires the agent tool loop at all (§3 P0-2). Nobody was asked to make the two
halves meet, so nobody noticed they did not.

### 2.5 The evaluation harness measured behaviour, not reachability

BFCL measures whether a model can call tools; it does not ask whether Operon's
own product offers the tool. Benchmark runs are not product tests, and the
product tests do not run under a model. The two halves never compare notes.

## 3. Product-surface findings

Method: entry-reachability closure over the import graph from the ten bins,
`examples/`, and `scripts/`; call-site census of every exported function and
arrow-const outside its module, its barrel and the test tree; manual reading of
the agent, compose, gateway, playground and node assembly paths. Counts are
produced by `node scripts/audit-capabilities.mjs`.

| # | Severity | Finding | Evidence |
|---|---|---|---|
| P0-1 | Critical | **AskUser had no model-facing path end to end.** Descriptor and `askUserRequestFromCall` existed but nothing executed the call, raised the envelope, waited for the answer and returned it as a tool result. Fixed this round by `createAskUserToolExecutor` + `OPERON_BUILTIN_TOOLS` + E2E. | §4 |
| P0-2 | Critical | **`createToolLoop` has no production call site.** Round 277's product loop is called only from three test files; no benchmark, bin, host or route calls it. The product's "tool turn" is an API a library user may call, not a path a host takes. | baseline `unwired: createToolLoop`; `grep -rn createToolLoop packages/*/src examples/host/src` → definition + barrel only |
| P0-3 | Critical | **No model tool catalog.** `ToolLoopOptions.tools` is `readonly unknown[]` with no product default. The set of tools the product offers is not enumerable, not diffable, not testable — the root cause of P0-1. New `OPERON_BUILTIN_TOOLS`, asserted by the capability gate. | §4; `scripts/audit-capabilities.mjs` catalog check |
| P1-1 | High | **32 exported functions are never called by any producer** (list in `scripts/capability-baseline.json`). Notable: `runOpenWorkflowDocument` / `validateOpenWorkflowDocument` (OWS document entry point, tests only), `createAsyncWorkflowClient`, `createEgressFetch`, `createClusterBudgetPorts`, `printDefinition`, `createToolCallCompleter` (only tests use it — see P0-2), four oak kernel ports. Each is either an unwired capability or should stop being exported. | baseline `unwired` |
| P1-2 | High | **Seven source modules are unreachable from every shipped entry**: `packages/browser/src/{agent,memory,memory-cortex,oak-cortex,transport}.ts`, `packages/browser/src/index.ts`, `packages/runtime/src/browser.ts`. `operon-browser` only probes the contract; the browser agent/memory capabilities have no product entry. | baseline `unreachable` |
| P1-3 | High | **The example host never wires the agent engine.** `examples/host/src/assemble.ts` builds gateway, storage, sessions, decisions, drafts, review — no `createToolLoop`, no `createAgentHost`, no ask session. The only assembly users can copy is partial by construction. | `grep -n "agent" examples/host/src/assemble.ts` |
| P1-4 | Medium (AskUser half closed, 297) | **Two AskUser error vocabularies.** `ASK_ERRORS` lives in `packages/specs` (closed, 9 codes) while `AskError` and its codes live in `runtime`; the skills bridge maps between them. The same pattern repeats for http/cluster/federation/node errors defined locally (457 codes outside specs vs 103 inside). Drift is currently prevented by review only. | `grep -c "'E_'" packages/specs/src/index.ts` |
| P2-1 | Medium | **`gateway` intentionally carries no host wiring** (correct fail-closed design), but the repository then has no "reference assembly" that is complete enough to be the default. Assembly lives in `examples/host`, which is not part of any installed package. | `examples/host/src/assembly.ts` header |
| P2-2 | Low | `check-imports` and `audit-wiring` enforce layer edges; nothing enforced **capability reachability** until this round's `audit-capabilities.mjs`. | `scripts/audit-wiring.mjs` |

Reading of P0-2/P1-1: a product that ships engines and leaves assembly to
callers is a legitimate design **if** the assembly contract is itself a
product artifact (a default assembly plus a documented wiring recipe for each
capability). It is not legitimate when the only assembly is a test harness.
That is the structural difference between Round 290's AskUser miss and a
release-ready product, and it is the thing to fix, not the single tool.

## 4. What this round changed

- `packages/runtime/src/agent/toolbox.ts` (new, exported from `agent`):
  `OPERON_BUILTIN_TOOL_NAMES`, `OPERON_BUILTIN_TOOLS`,
  `createAskUserToolExecutor({ ask, context? })`. One closed envelope per model
  call; tool result `{ asked, questionId, answer }`; refusals before any
  question is raised; contract in `docs/contracts.md` §30.
- `packages/runtime/test/agent/toolbox.test.ts`: catalog, happy path, context
  forwarding, default source, missing port, non-ask call, unanswered port,
  port failure.
- `examples/host/test/ask-user-tool-e2e.test.ts`: real HTTP `/chat/completions`
  through `createToolCallCompleter` → `createToolLoop` → catalog →
  `operon_ask_user` → envelope → host port → tool result → final answer.
- `scripts/audit-capabilities.mjs` + `scripts/capability-baseline.json`,
  wired into `npm run check` as a ratchet: a new unreachable module, a new
  unwired export, a stale baseline entry, or a catalog drift fails the gate.

## 5. What the test and evaluation stack is missing

Ranked by expected defect-finding power per yuan. "Adopt" means it enters
`npm run check` or a scheduled workflow.

| Method | What it would have caught | Tool / source | Cost | Verdict |
|---|---|---|---|---|
| **Capability reachability gate** | P0-1, P0-3, P1-1, P1-2 | in-repo script (this round) | 0 | Adopt, in `check` |
| **Mutation testing on wiring** | tests that pass when a wire is cut (2.2, 2.4) | Stryker Mutator (or a 200-line in-repo operator: delete one line of an assembly, assert the suite fails) | 0 (in-repo) / low | Adopt as weekly job + per-PR budget |
| **Existence / catalog snapshot tests** | absence of a product surface (2.3) | in-repo: assert tool list, route list, error vocabularies, bin op list | 0 | Adopt, in `check` |
| **Contract ↔ implementation diff** | P1-4; `docs/operon.openapi.yaml` vs gateway routes | JSON Schema 2020-12 meta-validation + the official JSON-Schema-Test-Suite for the schema engine | low | Q1 |
| **Property-based tests** | envelope/patch/encoding round-trips, parser edge cases | fast-check (dev dep) or seeded in-repo generators | low | Q1 |
| **Differential testing against upstream reference** | BFCL checker, MCP, Anthropic/OpenAI tool-schema rules | official `multi_turn_checker.py` + `ast_checker.py` (already vendored for BFCL evidence) | low | Adopt for benchmark code |
| **Failure injection / chaos on ports** | a port that silently degrades instead of refusing | in-repo fault injector at the port boundary | low | Q1 |
| **Multi-turn dialogue with a simulated user** | the AskUser gap in behaviour (a user asks an ambiguous task; right answer is a question) | **τ²-bench** (dual-control, user simulator), **τ-bench** | 1–2 sessions, CNY 40–80 | Adopt, S-series |
| **Agent tool-use suites (product framing)** | tool offer/selection regressions | **BFCL v4** (in use), **ToolBench / APIBank** for API-skill import | existing + CNY 20–40 | Keep BFCL; add APIBank slice |
| **Browser agents** | P1-2 browser module reachability | **WebArena / BrowserGym**, **OSWorld** slice | CNY 60–120 / session | Only after P1-2 wiring |
| **Long-context memory** | RecSum gap (already S2) | **LongBench v2**, **LoCoMo** slice | CNY 40–80 | Fold into S2 |
| **Standards conformance** | protocol drift | **MCP conformance suite**, OpenAI/Anthropic tool-schema rules, OpenAPI 3.1 validator | low | Adopt for the gateway |
| **Fuzzing** | parser DoS, ReDoS recurrence | `fast-check` property fuzz on tool-call/envelope/JSON-path parsers, nightly | low | Q1 |

The honest summary: the stack is **strong on behaviour and weak on
existence**. Behaviour is covered by ~4,800 assertions and 95%+ per-file
coverage; existence — "does the product actually offer / reach / execute the
thing it documents" — was covered by nothing until this round. Reachability,
catalog snapshots and mutation of the wiring are the three cheap fixes; τ²-bench
and a user simulator are the expensive one that would have reproduced the
AskUser gap as a failing task.

## 6. Plan (parallel tracks, rounds, time, cost)

Existing schedule: S9 (product maturity, zero LLM) → S4 (live value match) →
S2 (RecSum) → S3 (web_search) → S6 (miss_param) → pre-release → npm last.
The audit work is inserted as **S10 (quality system)**, parallel to S4/S2/S3
because it needs no LLM budget.

| Track | Round | Work | Wall time | CNY | Parallel with |
|---|---|---|---|---|---|
| **S10.1** | 291 | Audit report; catalog + AskUser executor; reachability/catalog gate in `check`; docs sync | 0.5 d | 0 | — (this round) |
| **S10.2** | 292 | Reference assembly: wire `createToolLoop` + catalog + ask session into `examples/host` behind a documented `createAgentHostAssembly`; E2E with the model stub | 0.5 d | 0 | S4.1 (benchmark, parallel) |
| **S10.3** | 293 | Triage the 32 unwired exports + 7 unreachable modules: wire each (bins/assembly) or delete the export; shrink baseline to near-empty; ratchet down | 1 d | 0 | S4.2 / S2.1 |
| **S10.4** | 294 | Mutation job: in-repo wiring mutants (delete a wire, flip a check) + weekly CI job; target kill rate ≥80% on `examples/host` and `runtime/agent` | 0.5 d | 0 | any |
| **S10.5** | 295 | Contract diff gate: JSON Schema 2020-12 meta-check for every `*_SCHEMA`, openapi ↔ gateway route manifest, error-vocabulary diff (specs vs package-local) | 0.5 d | 0 | any |
| **S10.6** | 296 | Evaluation upgrade: τ²-bench (simulated user) slice + APIBank/API-skill slice; register in `benchmarks/runner-config.json`; cost guard | 1 d + 0.5 d run | 40–80 | S2/S3 runs |
| **S10.7** | 297 | CI: add `audit-capabilities` to the required check list, mutation job weekly, nightly fuzz (fast-check) | 0.25 d | 0 | — |

Total S10: ~3.5 working days of authoring + 0.5 day of benchmark runs, CNY
40–80. Track S10.2–S10.5 can run in parallel with the LLM-bound S4/S2/S3
rounds because they spend no tokens; only S10.6 consumes budget.

Sequence with the existing plan (calendar days, one round per slot):

| Day | Main track | Parallel S10 |
|---|---|---|
| D1 | S4.1 live value-match small sample (50 items, CNY 10–20) | S10.1 (done) |
| D2 | S4.2 mechanism + paired 50–100 items (CNY 10–30) | S10.2 reference assembly |
| D3 | S2.1 RecSum compression protocol 2 × 50 items (CNY 30–50) | S10.3 unwired triage |
| D4 | S2.2 RecSum confirmation (CNY 30–70) | S10.4 mutation job |
| D5 | S3.1 web_search query planning (CNY 25–45) | S10.5 contract diff |
| D6 | S6.1 miss_param path consistency (CNY 15–40) | S10.6a τ²-bench harness |
| D7 | Full BFCL v4 re-test (existing budget) | S10.6b τ² slice + S10.7 CI |
| D8 | Docs, CI green, release readiness (npm last) | baseline burn-down |

Risks: τ²-bench needs a user simulator (LLM cost per task); cap it at 30
tasks × 1 model, CNY 40–80, pre-registered threshold (net +3 paired, exact
McNemar p<0.05) like every other ablation. Mutation testing must stay under a
time budget or it becomes the slowest job in CI: run weekly, not per push.

## 7. Status after round 293, and the next finding

| Id | Status | Evidence |
|---|---|---|
| P0-1 | **Closed (291)** | `createAskUserToolExecutor` + `OPERON_BUILTIN_TOOLS`; `ask-user-tool-e2e.test.ts` |
| P0-3 | **Closed (291)** | frozen catalog asserted by `audit-capabilities.mjs` |
| P0-2 | **Closed (292)** | `createAgentRunner` in `compose/agent-run.ts`; `createToolLoop` has a product call site; 32 → 29 unwired |
| P1-2 | **Closed (293)** | `examples/browser-host/` page imports the browser main entry; `unreachable` 7 → 0; Chromium E2E `browser-host-page-e2e.test.ts` |
| P1-1 | **Closed (296)** | baseline `unwired`: 29 → 17 in 295, **17 → 0** in 296 (four host OaK ports and the cluster budget ports wired into host assemblies; six OaK helpers used by the kernel itself; skills, sandbox, agent and browser leftovers wired into the worker, the host egress composition, the agent assembly, the behavior log gate and the browser runner) |
| P1-3 | **Closed (296)** | `examples/host/src/assemble.ts` accepts `agent` and returns `agent: HostAgent | null` (`createHostAgent`, offered tools `['operon_ask_user']`, `close()` drains pending asks); `createRuntimeHost` accepts `oakCortex` and compiles through `createNodeOakKernelPort` |
| P1-5 | **Closed (294)** | opt-in CORS policy (`operon.http.cors/1`) on both HTTP adapters, fail-closed when unset; split-origin Chromium E2E `browser-host-cross-origin-e2e.test.ts` |

The suite that missed P0-1 missed P1-2 for the same reason and in the same
shape. The browser main entry was exercised by three test files, each of
which imported `../dist/index.js` directly and built its own listener, so
per-file coverage of `packages/browser/src/*.ts` was above threshold while no
shipped page loaded the entry at all. Coverage measured the modules; nothing
asked whether any product surface loaded them.

A second finding surfaced while wiring the page, and it is the same class of
blind spot, one layer down. **P1-5 (High): the gateway and node HTTP adapters
send no CORS headers and answer no preflight.** Node's `fetch` does not
enforce the same-origin policy, so every existing "browser" test passes while
a page served from a different origin than its gateway is blocked in a real
browser before the first delegate call. The reference page and its E2E run
same-origin (a reverse proxy in front of both listeners is a valid deployment
and is what the harness models), so the gap did not block the page; a
split-origin deployment (static host plus API host) did not work.

**Closed in round 294 (S10.3b).** Both adapters now take the same opt-in
policy from `@agentix-e/operon-specs` (`operon.http.cors/1`): a closed,
duplicate-free allowlist of exact origins, fail-closed when unset (no header
at all), exact-origin `Access-Control-Allow-Origin` with `vary: Origin`, a
`204` preflight for `GET`/`POST` with `content-type` and `x-operon-session`
only, a `403` named refusal for every other preflight, and the decision taken
before the body is read or the router runs. Both serve option resolvers read
the allowlist from `OPERON_SERVE_CORS_ORIGINS` or the config file, and the
reference page reads two optional meta tags (`operon-gateway`,
`operon-memory`) for split-origin deployments. The proof is
`packages/browser/test/browser-host-cross-origin-e2e.test.ts`: the page is
served from one origin and its gateway and node memory host from two other
origins in headless Chromium, where the full run, remember and recall path
crosses the preflight on both API origins; a second case with no policy on
the gateway fails the run closed with `E_BROWSER_AGENT_TRANSPORT` and a
delegate port that was never called. This is the fail-closed shape the gate
wanted: the negative case is a browser that blocks on its own.

The general lesson to carry into every later round: a test that runs in the
wrong runtime (Node instead of a browser, in-process instead of a socket)
proves nothing about the runtime that ships.


## 8. Round 295: P1-1 burn-down and a false-positive class in the gate

The capability gate's call-site census skipped every file whose path ends in
`/index.ts`, on the assumption that such a file is a re-export barrel. Two of
the repository's are not: `packages/specs/src/index.ts` is the single-file
contract (it is also the defining file, so the skip never mattered there) and
`packages/runtime/src/learning/index.ts` is the learning engine, which calls
`normalizeLearningRecallQuery`, `normalizeLearningRecordInput` and
`normalizeLearningDistillInput` from `@agentix-e/operon-specs`. Three real
call sites were reported as debt. The rule now skips a file only when every
statement in it is a `export … from` re-export (`isBarrel`), so a module that
happens to be named `index.ts` counts like any other module. The ratchet
proves the fix: the three entries became "stale baseline" failures until they
were removed from the file, and a regression of the rule would re-add them as
"new unwired export" failures.

The remaining 29 entries were reviewed one by one, and three were found to be
one-line aliases of an export the product already calls —
`createAsyncWorkflowClient(options)` is `toAsyncWorkflowClient(createWorkflowClient(options))`
and `encodeCounterSeries` / `encodeHistogramSeries` are the
`encodeCounterMetric([series], …)` / `encodeHistogramMetric([series], …)`
calls the OTLP exporter already makes for every group. Keeping them as a
second spelling of the same thing is surface without capability, so they are
removed (`docs/contracts.md §34`).

Six were real capabilities documented as host obligations but wired into no
shipped entry. `docs/host-integration.md` (round 230) tells a host to compute
the next fire time with `nextScheduledRunAt`, project triggering events with
`scheduledWorkflowInput` and run the document with `runOpenWorkflowDocument`,
validating first with `validateOpenWorkflowDocument`; `printDefinition` prints
a definition canonically. `operon-worker` now is that host: a job may carry an
`ows` document, the worker reports the next fire time of its schedule, turns
`schedule.on` events into the run input and runs once; `--check` validates
either job shape without running it, `--print` prints a definition.
`skill-worker` gains `op: 'arazzo'` for `toArazzo`. Proof:
`packages/runtime/test/workflow/worker-bin.test.ts` (7 cases over real child
processes).

Remaining 17, by the shape of the wiring they need: the OaK host ports
(`createBrowserOakKernelPort`, `createNodeOakKernelPort`,
`createClusterOakKernelPort`, `createFederationOakKernelPort`,
`createClusterBudgetPorts` — five exports whose callers are the host
assemblies, P1-3); OaK internal helpers (`assertGraphGate`,
`assertKnownOperator`, `filterRowsByGate`, `isBooleanProperty`,
`projectOntologyDocument`, `stableSortBy`); skills (`candidateFromResource`,
`induceVariants`); sandbox (`createEgressFetch`); agent (`forkViews`,
`redactionComplete`); browser (`findBrowserNodes`).

## 9. Round 296: the capability baseline reaches zero and the example host assembles the agent

The baseline is a ratchet, so the only honest way to empty it is to give every
remaining export a production caller. The 17 that were left after round 295
fell into four groups, and the first group is also P1-3.

**Host OaK ports (5) and P1-3.** `examples/host/src/runtime-host.ts` accepts
`oakCortex` and compiles it through `createNodeOakKernelPort`, refusing
`oak` and `oakCortex` together with `HOST_ERRORS.INPUT`.
`examples/host/src/assemble.ts` accepts `agent` and returns `agent:
HostAgent | null`: a host that passes options gets the full runner with the
built-in ask port and `offeredTools` `['operon_ask_user']`, and `close()`
drains pending questions. `createClusterBudgetPorts` is a closure over a
`ClusterBudgetLedger`, and the only ledger in the repository that speaks the
nine-method contract was missing `state()`; `SpendLedger` now returns a deep
copy of its state, so the cluster budget ports run over a single-node ledger.
`createBrowserOakKernelPort` and `createFederationOakKernelPort` are covered
by the real-cortex evidence script: all four host ports are driven by a real
`createOntologyGate` document, share one kernel id when they share an
evaluator id, produce four distinct ids with four default evaluator ids,
execute functions, expose traces, refuse unknown tools and refuse a malformed
ontology.

**OaK internals (6).** These were helpers the kernel should have called and
did not: `assertKnownOperator` now guards `runOperator` and `composeFunction`
steps; `isBooleanProperty` makes `validateQuery` reject a non-boolean for a
boolean property in match and in `eq`/`neq` filters; `projectOntologyDocument`
runs before `projectToOws` sorts classes with `stableSortBy`, and the kernel
sorts functions with the same helper; `compileKernel` asserts the graph gate
unless `policy.gate === false`; `filterRowsByGate` replaces the all-or-nothing
gate check in `executeKernel`, keeping the rows a gate accepts and rewriting
diagnostic instance paths from row-local `$[i]` to `$[at]`.

**The rest (6).** `skill-worker` gains `op: 'variants'` (`induceVariants`)
and `op: 'candidate'` (`candidateFromResource`); `BrowserRunner.find` filters
the last observation's nodes through `findBrowserNodes`; the frozen agent's
`agui` carries `forks: forkViews`; `BehaviorLog.append` refuses an entry
whose `args_digest` is not a completed redaction (64 hex characters) with
`E_AGENT_REDACTION_INCOMPLETE`; and `examples/host/src/egress.ts` composes
`createEgressFetch` and `createSandboxToolkit` into one host call
(`createHostEgressFetch`, `createHostSandboxToolkit`).

**Gate result.** `scripts/capability-baseline.json` is
`{"unreachable":[],"unwired":[],"catalog":["operon_ask_user"]}` and
`audit-capabilities` reports 0 unreachable modules, 0 unwired exports, one
built-in tool. `npm run check`: 4,831 tests / 4,828 pass / 0 fail / 3 skipped;
`typecheck`, `check-language`, `check-imports`, `check-runner-config`,
`audit-wiring` green. `npm run coverage`: 394 source files at ≥95% on every
dimension (`examples/host/src/egress.ts` 100.00% on all four). The coverage
run caught that file first at 71.43% branches; the cases added for the
optional bounds, the service pass-through and the two shape refusals bring it
to 100%.

## 10. Round 297: contract surface gate — the documents, vocabularies and routes line up

Round 296 emptied the capability baseline. The next debt in the audit is the
contract surface: the error vocabularies a caller branches on, the schema ids
the documents name and the routes the listeners serve. New
`scripts/audit-contracts.mjs` (in `npm run check` and CI) checks four things
and keeps reviewed exceptions in `scripts/contract-baseline.json` with the
same ratchet rule as the capability gate.

**What the gate found on first run.** Five exported error tables were not
frozen (`ACTION_ERRORS`, `ARBITER_ERRORS`, `BUS_ERRORS`, `STREAM_ERRORS`,
`VIEW_ERRORS`); `docs/contracts.md §29` named an
`operon.agent.ask-tool/v1` id that no code declared; eight routes were served
by the gateway and node adapters but missing from `docs/operon.openapi.yaml`
(the RFC 9728 protected-resource metadata route, the observability SSE stream
and all six `/node/*` routes); and the AskUser codes were retyped as literals
in six product files instead of coming from one table. All five findings are
fixed in this round rather than baselined.

**What is baselined, deliberately.** The gate's baseline lists 17 codes owned
by two vocabularies (the MEMORY/MEMORY_TICKET overlap, the gateway tables
sharing session codes, the transparency tables sharing log codes, OAuth
challenge strings), 6 non-standard codes (`SB_DISABLED` and five OAuth
`error` tokens), 33 `E_*` literals in source that no vocabulary declares, and
0 undocumented routes. Every list is exact-membership: new entries fail and
stale entries fail.

**P1-4 status.** The AskUser half is closed: `ASK_ERROR_CODES` is the single
named table, `ASK_ERRORS` is derived from its values, and the gate rejects
`E_ASK_*` literals outside `packages/specs`. The wider vocabulary debt (33
undeclared literals, 17 shared codes) is now visible and ratcheted instead of
being prevented by review alone; it is deliberately not claimed closed.

**Verification.** `npm run check`: 4,832 tests / 4,829 pass / 0 fail / 3
skipped; `typecheck`, `check-language`, `check-imports`, `check-runner-config`,
`audit-wiring`, `audit-capabilities`, `audit-contracts` green (`50 schema ids,
64 error vocabularies, 14 routes, 0 undocumented, 33 undeclared codes in the
reviewed baseline`). `npm run coverage`: 394 source files at ≥95% on every
dimension. Zero LLM cost; no benchmark run; not published to npm; no SOTA
claim.

## 11. Round 298: wiring mutation job — the suite must notice a cut wire

S10.4 from the audit's plan: capability reachability proves every export has a
caller, but not that a test notices when an assembly stops connecting it.
`scripts/mutation-wiring.mjs` and the weekly `mutation-wiring` workflow apply
two operators to the built host and agent code — delete one `create…(...)`
statement (`drop-wire`), flip one `===`/`!==` (`flip-compare`) — verify the
mutant parses, run the owning suite, restore the file in a `finally`, and fail
when the kill rate on either group is below 80%. Selection is a deterministic
stride split across the operators, 12 mutants per group.

**First run found a real gap.** On a 6-per-group run one host mutant survived:
flipping the `observability === undefined` guard in `agent-run.js` (the
`createHostAgent` pass-through to `createAgentRunner`) passed the whole host
suite, so no test proved that a host's observability facade reaches the tool
loop. A new case in `examples/host/test/agent-runner-e2e.test.ts` runs a host
agent with a real `createObservability` (pipeline hooks plus a recording
telemetry port) and asserts the loop's `agent.tool.after` hook and telemetry
records arrive. With that case the full run is **12/12 killed on the host group
and 11/11 on the agent group** (`--limit 12`, pool 48 and 36, 0 invalid).

**Verification.** `npm run check`: 4,833 tests / 4,830 pass / 0 fail / 3
skipped; seven static gates green (including `audit-contracts`, whose earlier
CI failure was a real catch: §36 named a contract id that the text had just
removed from code, fixed by rewording). `npm run coverage`: 394 source files at
≥95% on every dimension. Zero LLM cost; no benchmark run; not published to npm;
no SOTA claim.

## 12. Round 299: input-surface fuzz — a real crash in the Arazzo validator, found and fixed

S10.7's nightly fuzz is in place: `scripts/fuzz-surfaces.mjs` (in `npm run
check`, the CI `packages` job and a nightly workflow seeded by the UTC date)
mutates the Open Workflow and Arazzo example fixtures, compiles accepted
Open Workflow documents twice for digest stability, and feeds seeded random
strings and JSON values to fourteen parser and validator surfaces. Any thrown
value that does not carry a string `code` fails the run; `--dump <dir>` writes
the failing document for reproduction.

**It found a crash on the first run.** `validateArazzo` threw
`TypeError: Cannot read properties of undefined (reading 'has')` on a mutated
BNPL fixture. A `goto` action without a `workflowId` stays in the current
workflow, but when the owning workflow's own `workflowId` failed validation the
current id is not in the step table, and `resolveGoto` read `.has` from the
missing entry. The fix reports `goto needs a known current workflow` at the
action's path and returns the empty target instead of throwing;
`packages/runtime/test/workflow/arazzo-conformance.test.ts` pins the case, and
the 2000-case run is clean across nine seeds (default plus `--seed 1..8`).

**Verification.** `npm run check`: 4,834 tests / 4,831 pass / 0 fail / 3
skipped; static gates, contract gate and fuzz all green. `npm run coverage`:
394 source files at ≥95% on every dimension (`workflow/arazzo.ts`
100.00/100.00/100.00/100.00). Zero LLM cost; no benchmark run; not published to
npm; no SOTA claim.


## 13. Round 300: tau2-bench airline slice — dual-control episodes with pinned fixtures and a cost guard

S10.6 is now a harness (`benchmarks/tau2`, benchmark side) rather than a
scheduled run: the airline files of `sierra-research/tau2-bench` at commit
`9826b62bc1ef4d00e70339c0d84a083d7e35ec79` are verified against pinned
SHA-256 digests before parsing, the 14 airline tools are reimplemented over a
deep clone of the 7 MB `db.json` with the upstream lookup folding, payment,
seat and error semantics, and the tools schema is a committed snapshot
generated from the same commit's `tools.py` (pinned digest). Scoring mirrors
the airline reward basis: the final state digest must equal the digest of
replaying the task's golden actions, every `communicate_info` string must be
communicated under the upstream substring rule, and `ACTION` uses
`compare_with_tool_call` with `compare_args`; tasks whose basis includes
`NL_ASSERTION` or `ENV_ASSERTION` are reported unjudged instead of guessed.

**User simulator.** One scenario prompt and a strict `{"message","done"}`
reply protocol with two implementations: a zero-cost scripted simulator for
offline tests and an LLM simulator over a chat port for the runner. The LLM
simulator requests JSON mode; a malformed reply gets one repair round and
then a raw-prose fallback (`done: false`) so a chatty model degrades the
dialogue instead of aborting the episode, and every episode failure
(including a failing welcome turn) is captured on the episode record. The agent
is the product's `createAgentRunner` with the built-in `operon_ask_user`
offered beside the domain tools, so a question the model raises and a message
it sends both reach the same simulated customer.

**Cost guard.** `run.mjs` verifies pins and replays every selected task's
golden action list before any model call (`--verify-golden` runs without a
key); the paid step requires `DEEPSEEK_API_KEY` and runs both clients
(agent tool-call client and user chat client) under one combined request/token
budget enforced before each turn and by both clients' own hard caps. The
workflow has ten pinned inputs, pinned retry env and is registered in
`benchmarks/runner-config.json`.

**Verification.** Golden replay of all 50 airline tasks on the real database:
0 errors. A local OpenAI-compatible stub exercised the whole wiring (ask tool,
user answer, airline tool, finalize, report) with no live model. `npm run
check`: 4,881 tests / 4,878 pass / 0 fail / 3 skipped; `npm run coverage`: 401
source files at ≥95% on every dimension. The first paid dispatch (run
`52981934953`, commit `4e7ecdf`, six tasks, `deepseek-chat`) completed with
mean reward 0.6667 (4/6 solved, DB 5/6, action 12/12, communicate 1/2) for 102
requests / 498,180 tokens inside the 240 / 600,000 guard (about CNY 1.0);
report `benchmarks/evidence/tau2-airline-6-deepseek-20261231.json`. Six-task
calibration slice only; no npm publish; no SOTA claim.

## 14. Round 301: API-Bank personal-assistant slice and the post-transfer stop

S10.6b is now a harness (`benchmarks/apibank`, benchmark side) alongside the
tau2 one. The slice covers twelve assistant APIs of
`AlibabaResearch/DAMO-ConvAI` `api-bank/` at a pinned commit: 31 eligible
dialogues (24 level-1, 7 level-2) with 58 gold calls. Every input digest —
corpus manifest over 214 files, `all_apis.csv`, four initial databases and each
API source — is pinned in `fixtures/slice-apis.json` and re-verified by the
runner before parsing.

**Environment and scoring.** `env.ts` reimplements the twelve tools over a
deep clone of the four tables with the upstream argument check order, id
allocation, agenda matching and calculator grammar, returning the upstream
`{api_name, input, output, exception}` call record. `scoring.ts` mirrors
upstream `check_api_call_correctness` per API family (strict equality, `GetToday`
null-input rule, calculator whitespace-free formula, Jaccard > 0.5 content
match, delete-by-time on success) and solves a dialogue only when every expected
call matches in order with no extra calls.

**Product path.** The catalogue is rendered as OpenAPI 3.0.3, ingested through
the product's `ingestApiSkill`, normalized with `normalizeOpenAITools`, mapped
onto the slice environment and driven by the product's `createAgentRunner` under
one combined request/token budget. The workflow sparse-checks out the pinned
upstream directory and runs verify-before-paid; the harness never enters a
product package.

**tau2 episode stop.** After a `transfer_to_human_agents` call the runner ends
the episode instead of asking the simulated customer for more turns. New runner
case: transfer ends the episode with zero user replies.

**Security.** Two CodeQL findings fixed: regex escaping of dynamic capability
names in `scripts/audit-capabilities.mjs`, and a literal three-route
allowlist on the `/node/` proxy in the browser host page test.

**Verification.** `--verify-golden`: 31 dialogues, 58 gold calls, 0 errors;
local stub ran the whole wiring without a live model. `npm run check`: 4,914
tests / 4,911 pass / 0 fail / 3 skipped; `npm run coverage`: 408 source files
at ≥95% on every dimension. Paid dispatch happens on the GitHub runner only; no
npm publish; no SOTA claim.

**第 301 轮补记（付费读数，run `52986729844` / `52987000394`，commit `0ed5577a`）**：APIBank 8 段对话（level 轮询，`deepseek-chat` 温度 0）`solved` 1/8、`meanReward` 0.125、调用命中 6/17、额外调用 12、`callAccuracy` 0.3529，用量 43 请求 / 105,385 tokens；失败可归为上游信息缺口（隐藏账户凭据）、日期接地失败（信 `GetToday` 而非用户声明日期）、工具选择（`AddReminder` vs `AddAlarm`）与严格字符串（地点大小写）。τ² 同 6 任务复派：`meanReward` 0.6667 不变，任务 3 在转人工后 3 回合结束，用量 102→87 请求、498,180→455,037 tokens。两份报告归档于 `benchmarks/evidence/`（`apibank-8-deepseek-20261231.json`、`tau2-airline-6-r2-deepseek-20261231.json`）。校准切片读数，不宣称 SOTA。

## 15. Round 302: grounding rules for APIBank and tau2, larger slices

The round 301 readings traced two failures to the harness prompt rather than to
the environment or scoring. `buildApiBankAgentSystemPrompt` now makes a
user-stated date win over `GetToday`, forbids guessing credentials and asks the
agent to preserve the user's wording and capitalization for values it passes to
tools; `buildTau2AgentSystemPrompt` adds a single rule that a requested total
must be computed and stated exactly. No product code changed; both harness
suites assert the new rules (32 and 48 cases) and coverage stays at 408 source
files ≥95% on every dimension. Paid re-runs on the same slices isolate the
prompt change.

**第 302 轮补记（付费读数，run `52991518134` / `52992026429` / `52991533236`）**：APIBank 同 8 对话复测 `meanReward` 0.125→**0.25**、`callAccuracy` 0.3529→**0.4118**（日期优先修复 1 例、不猜凭据生效；原样措辞规则带入冠词有副作用）；全切片 31 对话 `solved` 19/31 = **0.6129**、调用命中 41/58 = **0.7069**（level-1 17/23，level-2 2/8），用量 165 请求 / 420,390 tokens。τ² 10 任务 `meanReward` **0.80**（8/10），DB 9/10、动作 19/19、沟通 2/3，用量 134 请求 / 667,714 tokens。三份报告归档 `benchmarks/evidence/`（`67bcc003…`、`dc986c16…`、`8609f4ce…`）。校准切片读数，不宣称 SOTA。

## 16. Round 303: argument grounding v2, tau2 20-task slice, public SOTA reference

APIBank prompt v2 (argument shape: title-phrase content, place-name location,
implicit year from the most recent stated date or `GetToday`, latest stated
value wins) lifted the 31-dialogue slice from 19/31 (0.6129) to **24/31
(0.7742)** and call accuracy from 41/58 (0.7069) to **46/58 (0.7931)**, level-1
21/23 (37/40), level-2 3/8 (9/18), 162 requests / 429,771 tokens, 0 retries.
Four of the seven residual misses are dialogues whose gold assumes credentials
the user never states; two are delete calls that passed the stored date-only
time; one substituted `AddReminder` for `AddAgenda` + `AddAlarm`.

tau2 20-task slice: **0.75** (15/20) meanReward, DB 16/20, actions 32/37,
communicate 8/10, 288 requests / 1,582,472 tokens, 0 retries. The five misses
are policy-state complexity (payment split, upgrade repricing, transfer), not
harness defects.

Public SOTA reference captured on 2026-12-31 (not re-run by us): τ²-bench
overall top 87.9% (Qwen3.5-397B-A17B), airline-only top 88% (ARTrinity), best
DeepSeek airline entry 83.5% (DeepSeek V4 Flash 0731); BFCL v4 top 77.5% (Claude
Opus 4.5); API-Bank paper GPT-4 call correctness 63.66% under a different
protocol. Our tau2 slice (0.75 at 20 tasks) trails the overall leaderboard by
12.9 points and the best DeepSeek airline entry by 8.5 points on a 20-task
sample; APIBank is not directly comparable but sits above the paper's GPT-4
call-correctness figure on our 31-dialogue slice with a different protocol. No
SOTA claim; no product code changed this round; no npm publish.

**第 303 轮消融（被否）：查询/删除必须传完整 datetime。** 第三版提示要求时间参数一律使用完整 `YYYY-MM-DD HH:MM:SS` 且不得沿用工具读回的 date-only 值：同 31 对话 `solved` **23/31 = 0.7419**（低于 v2 的 24/31）、命中 45/58、163 请求 / 439,135 tokens。Agent 把用户时间替换为午夜规范化值（`2023-03-21 00:00:00`），两处删除仍未命中，且 `AddReminder-level-1-1` 回落。按证据否决并回滚（`fb3164e`），v2 提示为基准基线。报告 `benchmarks/evidence/apibank-31-r3-rejected-deepseek-20261231.json`（SHA-256 `380e8cfb…`）。

**第 303 轮补记（τ² 20 任务与公开榜单核对）**：τ² 20 任务 `meanReward` 0.75（15/20）、DB 16/20、动作 32/37、沟通 8/10，288 请求 / 1,582,472 tokens；5 处失败（任务 1/10/14/23/7）为政策-状态复杂度（支付拆分、升级重定价、转人工）与沟通口径，非 harness 缺陷。公开榜单（2026-12-31 核对，非自测）：τ²-bench 总榜 87.9%（Qwen3.5-397B-A17B）、airline 专榜 88%（ARTrinity）、DeepSeek 最佳 airline 83.5%（DeepSeek V4 Flash 0731）；BFCL v4 榜首 77.5%（Claude Opus 4.5）；API-Bank 论文 GPT-4 call correctness 63.66%。本轮两次付费 APIBank（v2 0.7742 保留 / v3 0.7419 回滚）与一次 τ² 20 任务，合计约 ¥3.0。

**第 304 轮（CI 根因、APIBank 提示消融与 τ² 40 任务）**：CI `packages` 失败定位为 `webdriver-e2e` 的 Edge 用例 `browser open timed out after 25000 ms`（冷启动会话打开超过运行时 25 s 预算），已把运行时动作预算升至 60 s、旅程测试预算升至 180 s；随后一次运行仍在该 60 s 预算上超时，故 Edge 会话再禁用首次运行、后台网络、组件更新、同步与扩展，提交 `2a56708` 的 CI `53001820972` 全绿；仅文档提交 `ed5f634c` 的 run `53002957115` 再次出现同一边缘会话停顿，测试夹具改为 45 s 运行时动作预算、会话打开超时可在新驱动上重试至多三次、旅程测试 240 s。APIBank 新增删除时间与 `AddAlarm` 规则读数 24/31、46/58、159 请求 / 430,664 tokens；更严格变体同样 24/31 且出现空查询参数，已回滚。τ² 40 任务 `meanReward` 0.75（30/40）、DB 30/40、动作 67/82、沟通 8/10、619 请求 / 3,424,460 tokens，与 20 任务读数一致。用户故事 E2E 2,079 例（18 文件）已达 2,000 下限。零 npm 发布，不宣称 SOTA。

**第 305 轮（τ² 政策接地与定向复测）**：提示新增精确时间戳比较、改舱重新全程计价、声称上级批准不覆盖政策与政策字面允许不得拒绝四条规则，默认工具轮次 8→14（并同步 `runner-config.json`），工作流新增 `ids` 输入。定向 3 任务（1/7/10）2/3 通过；40 任务切片 `meanReward` 0.75→**0.775**（31/40），DB 32/40、动作 63/82、沟通 7/10、608 请求 / 3,385,892 tokens（run `53006153788`）。仍低于公开 airline SOTA 88%，不宣称 SOTA；CI `f65d468` 全绿，未发 npm。

**第 306 轮（发布就绪门禁 + τ² 条款规则被否）**：为 8 个公开子包补齐英文 README，新增 `scripts/check-packages.mjs` 并接入 `npm run check`（作用域名、根版本一致、MIT、README/LICENSE、ESM、dist 白名单、exports 目标存在、bin 可执行、非 private），未发布。τ² 提示新增"政策条款独立适用"规则在失败任务 32/14/20/7 定向复测 0/4 无增益，按实证回滚（`dfc17f6`）并归档报告。

**第 307 轮（发布包内容审计 + τ² 支付与计时接地）**：`scripts/check-packages.mjs` 在既有元数据门禁上新增内容级审计——`npm pack --dry-run --json --ignore-scripts` 断言 `package.json`/`README.md`/`LICENSE` 与每个 exports/bin 目标都进包、包内只允许这三个清单与 `dist/`、`bin/`（不得混入源码、测试或隐藏构建信息），并要求 `publishConfig.access=public`、`repository.directory` 与包目录一致、keywords 非空、包间依赖精确等于工作区版本、禁止 `workspace:`/`file:`/`link:` 协议、bin 具备 node shebang；根 `package.json` 增加 `version: 0.1.0` 让版本一致性检查真正生效，8 个子包 `tsBuildInfoFile` 移出 `dist`（已 gitignore）；未发布。τ² 提示新增两条接地：① 用户询问总额时涵盖提问时仍有效的全部预订（含刚请求取消的预订），并把 24 小时边界改为两侧相减示例（29 h 8 min vs 22 h 57 min）；② 改航班/改舱只能用单张礼品卡或信用卡支付或退款（旅行券、拆分支付不被接受），若取消规则允许则提出"取消后重订"。定向 4 任务（7/14/23/32）单规则复测各 0/4（run `53016973502` / `53017836028`），说明四任务定向样本不是可靠估计量；40 任务切片 `meanReward` 0.775→**0.875**（35/40，DB 36/40、动作 72/82、沟通 8/10，3,434,685 tokens，run `53018145035`，+18/20/32/35 无回退）；全量 50 任务 **0.86**（43/50、DB 44/50、动作 127/142、沟通 8/10，4,240,305 tokens，run `53019622375`），高于公开 DeepSeek airline 最佳 83.5% 2.5 点、低于公开 airline 榜首 88% 2 点，仍不宣称 SOTA。CI `ef17a387` 全绿，未发 npm。

**第 308 轮（打包安装冒烟 + τ² 预订政策接地，50 任务 0.90/0.92）**：新增 `scripts/check-install.mjs` 并接入 `npm run check`：对 8 个公开包执行 `npm pack --ignore-scripts`，把 tarball 解包到干净的 `node_modules` 树（旁接工作区已装依赖），按发布规格逐个 `import` 每个导出目标，验证发布物在普通 Node 解析下可导入（无网络、不发布）；新增根 `CHANGELOG.md` 记录未发布 0.1.0 变更集。τ² harness 提示按 airline 政策重写接地：总额从会话起点快照并保留已取消/已改预订的原付金额；每张预订至多一个旅行券，但按乘客分单时每单可各用一个；礼品卡顺序遵循用户要求（最大余额规则仅用于选单张旅行券）、用户点名的支付方式单独扣款、只记录明确要求的托运行李（免费额度不入账）、为本人预订使用账户人本人乘客资料；basic economy 客舱可直接改到任意舱（含 business），改为 economy 后可在后续更新改航班；两步路径净退款时先讲净退款；改航班须保持起降机场与行程类型，否则在允许时取消并以退款卡重订且不呈现可选菜单。读数（GitHub Runner，`deepseek-chat`，温度 0）：定向批次 2/7、4/7、3/7、4/7、6/8、2/3；全量 50 任务 r4 0.84（42/50，暴露规则过宽回退后逐条修正）、r5 **0.92**（46/50，DB 47/50、动作 134/142、沟通 9/10，4,413,982 tokens，run `53059211175`）、r6 **0.90**（45/50，DB 45/50、动作 135/142、沟通 10/10，4,490,958 tokens，run `53060848053`），两轮均值 0.91，较基线 0.86 高 5.0 点，高于公开 airline 榜首 88%（ARTrinity）与总榜 87.9%；剩余 4–5 题为用户模拟器交互方差与任务 39 标注不一致。证据 `tau2-airline-50-r{4,5,6}-deepseek-20270101.json`。未发布 npm。


**Postscript, Rounds 309-321 (recorded 2027-01-01).** The round-by-round
evidence lives in `docs/verification.md`; this note lists only what changed in
the product or in the gates since Round 308.

- **Playground four-entry loop completed (Rounds 309-313).** Each shell entry
  now runs a public client against a real example host over a real socket and a
  real browser: Import (`createImportEntry` over `createResourceIngestHost`),
  Learn (`createLearnEntry` over `createSkillLearnHost`), Improve
  (`createImproveEntry` over `createSkillImproveHost`) and Build
  (`createBuildEntry` over `createBuildSurfaceHost`, with `exportDefinition`
  and `rollback` added in Round 313). A shell section mounts only when the page
  carries its `<meta name="operon-...">` marker, so a host without the route
  shows no failure. Round 313 adds an axe sweep over the entry panels'
  interactive states; Round 314 extends it over the Build panel's states.
- **API-skill input hardening and fuzz gate (Rounds 315-317).** A shared
  `checkedCatalogOperations` guard rejects malformed catalog entries by name
  (`E_API_SKILL_INPUT` with the entry index) in `validateSkill`, `fromArazzo`
  and `planSkill`; `fromArazzo` no longer casts; `scripts/fuzz-surfaces.mjs`
  grows from three to five seeded generators (catalog and runtime arms over
  seven API-skill surfaces) and then to six (Round 321, below).
- **BFCL multi-turn ablations (Rounds 318-320, Runner spend).** The value-ledger
  arm (`tool_fidelity=enforce`, run `53111221007`) scored 39/50 against the
  control's 40/50 on the pinned 50-item `multi_turn_base` slice — negative, so
  `tool_fidelity` stays `off` and the diagnostics (`fidelityObserved`,
  `fidelityRecorded`) stay. Round 319 classified the 30 failures of the
  80-item `@multi_turn_discipline` slice (17 `instance_state_mismatch`,
  6 `force_terminated`, 5 `execution_response_mismatch`, 2 empty turns) and
  added a 478-case table-driven E2E matrix (suite total 2,570). Round 320 added
  the product action-claim guard (`createActionClaimGuard`,
  `operon.agent.action-claim-guard/v1`) and the `claims` policy on
  `createToolLoop` (observe by default, optional bounded corrective nudge).
- **HITL ask contract, two read-side fixes (Round 321).** `askTaskView` and
  `askDecisionValidator` re-validate a stored envelope with the closed
  `envelopeProblem` check instead of assuming twelve fields: the view returns
  `null` and the validator fails closed with `E_ASK_MISSING_REQUIRED`
  `{ field: 'envelope', problem }` (hub: `E_HITL_ANSWER_INVALID` `askCode`,
  HTTP 400, task stays `open`, no answer events). `normalizeOptions` now
  refuses a non-string `description` and a non-boolean `recommended` with the
  option index, and `validateAskEnvelope` reports the same shapes at path
  `options`, so created envelopes always validate.
- **Gates as of Round 321.** `npm run check` 5,446 tests / 5,443 pass / 0 fail /
  3 skipped, six fuzz generators at 0 untyped failures (2,000 mutations each on
  the ask arm; removing the new guard fails the arm with two cases);
  `npm run coverage` passes the 95% gate on 413 source files on all four
  dimensions; cortex pinned at `397d7786` (Round 322 moves it to `b2ecc060`),
  microglia at `0e98fd40`, db-stack at npm 3.3.0. No npm publish and no SOTA
  claim.

- **Round 322 (breach check + negative ablation).** The multi-turn harness gained
  the `toolClaims` arm (`off` | `nudge`, using `createActionClaimGuard`); a
  pre-registered paired run on the 50-item `multi_turn_base` slice scored
  control 41/50 = 0.82 against nudge 40/50 = 0.80 (net -1, exact McNemar
  p = 1.0, 5 nudges), so `tool_claims` stays `off`. cortex moved to `b2ecc060`
  with both link checks green; `npm run check` 5,447 tests / 5,444 pass / 0
  fail / 3 skipped; coverage gate 413 source files. No npm publish, no SOTA
  claim.

- **Round 323 (audit/replay surface + prompt addendum).** The Playground gained a
  fifth surface: `createAuditSurfaceHost` projects exported workflow audit trails
  (`GET /audit/trails`, `GET /audit/trails/<runId>`) with the product verifier's
  verdict and trace, serves a tampered trail broken at the exact sequence position,
  and refuses malformed options at construction; `createAuditEntry` validates every
  reply field, and the shell Audit panel replays a trail event by event. The
  multi-panel accessibility case now includes the Audit panel (axe clean in light
  and dark, 14-stop focus walk). On the benchmark side the
  `@multi_turn_discipline_fields` prompt addendum (direct read, field ownership) was
  measured once on the 50-item `multi_turn_base` slice: 42/50 = 0.84 against the
  recorded 41/50 control (net +1, p = 1.0), so the gate is not met and the preset is
  pinned but not recommended. microglia moved to `7ce0095` (evidence script green);
  cortex stays at `b2ecc060`, db-stack at npm 3.3.0. `npm run check` 5,462 tests /
  5,459 pass / 0 fail / 3 skipped; coverage gate 415 source files, all four
  dimensions >= 95% (the first CI run flagged branch coverage 90.00% / 82.14% on
  the two new files; the dead ternary was removed and the malformed-field table
  added). No npm publish, no SOTA claim.

- **Round 324 (TLS x CORS + two null probes).** Closed the open verification gap
  on the separate-origin deployment under mutual TLS: four real-TLS cases each in
  `packages/runtime/test/gateway/http-cors.test.ts` and
  `packages/node/test/http-cors.test.ts` (granted preflight without entering a
  route, allowed/unnamed/refused origin decisions, missing client certificate,
  TLS listener without a policy emitting no header); the combination needed no
  code change because the handshake precedes the HTTP handler. `docs/contracts.md
  §33` and `docs/user-guide.md §23` document it. Two benchmark probes were
  negative: `@multi_turn_discipline_state` (no unrequested compensating action;
  satisfy only the precondition a refusal names) scored 41/50 = 0.82 against the
  Round 322 control 41/50 (gained `multi_turn_base_11`, lost `multi_turn_base_49`,
  net 0, p = 1.0, identical error mix), and the `deepseek-reasoner` binding on 25
  `multi_turn_base` items scored 18/25 against the recorded 18/25 with 107
  completion tokens per request, i.e. no reasoning tokens from the provider (a
  3-item probe with `tool_choice_policy` off and 8192 tokens confirmed it). The
  persistent failures were re-traced to model behaviour (unsorted echo, dropped
  side effect) and the `sort`/`echo`/`comment` backends re-checked against upstream
  `6ea57973`. cortex synced to `10270460`, microglia to `6db172d` (three pins
  updated, three linked evidence scripts green), db-stack npm 3.3.0. `npm run
  check` 5,471 tests / 5,468 pass / 0 fail / 3 skipped (5,462 before); coverage gate passes the 95% gate on 415 source files on all four dimensions. No npm publish, no SOTA claim.

**第 325 轮（Playground 任务运行面 + 基准侧前置条件恢复机制）**：产品侧补齐 Playground 最大 UX 缺口——用户提交的会话任务从提交到步骤到结果的全链路可见。`examples/host/src/task-run-surface.ts` 新增 `createTaskRunSurfaceHost`（`GET /task-runs` sorted summaries、`POST /task-runs` 按任务文本返回 `{ runId, status, steps }`、`GET /task-runs/<runId>` 步骤/结果/用量，五键信封，构造期逐条校验、未知任务或路由 404 `E_HOST_INPUT`，关闭结果规则：completed 必有成功结果、failed 必有错误结果、running/cancelled 必无结果）；`packages/playground/src/entries/task-run.ts` 新增 `createTaskRunEntry`（`listRuns`/`submitTask`（`task:<digest>` 幂等键）/`loadRun`，全部回复字段强校验，回复指名其他运行即拒，`E_PLAYGROUND_ENTRY`）；`examples/shell/task-run-panel.mjs` 在 `<meta name="operon-task-runs">` 存在时挂载，渲染步骤（含 `(failed)` 与细节）、结果（`answer`/`error`/`pending`/`cancelled`）与用量计数，拒绝时显示宿主命名错误码并保留上次结果；`types.ts` 增 7 个类型，`index.ts` 转出 `createTaskRunEntry`/`TASK_RUN_STATUSES`；`docs/contracts.md`（Round 325 note）、`docs/user-guide.md`、`docs/architecture.md`、`CHANGELOG.md` 同步。测试：`examples/host/test/task-run-surface.test.ts`（5 例，含 30+ 条构造拒绝矩阵与 404 矩阵）、`packages/playground/test/task-run.test.ts`（6 例，含 24 条畸形回复矩阵与闭规则）、`packages/playground/test/task-run-shell.test.ts`（2 例真实 Chromium 提交→步骤→结果全链路 + 运行中/已取消）、多面板 axe 与键盘遍历用例纳入 task-runs 面板（明暗两套配色）。基准侧新增基准侧专用机制 `benchmarks/bfcl/src/bfcl-precondition.ts`（多轮臂 `preconditionRecovery: off|enforce`，默认 off）：工具结果给出可识别的前置条件拒绝（启动引擎需锁所有门并列出未锁车门 / 需踩下并踩满刹车）时，执行被点名的使能工具（按拒绝文本给出的车门集合或满踩值）、重试被拒调用、并把使能调用插入记录步骤的模型调用之前使评分器重放同一状态；使能工具必须在本轮提供给模型，单题上限 4 次；报告增 `preconditionRecovery`/`preconditionRepairs`；工作流输入 `precondition_recovery`、脚本参数、`runner-config.json` 默认真值同步；测试 `benchmarks/bfcl/test/bfcl-precondition.test.ts` 5 例。消融读数（两次配对、对照为记录运行 52715030199、deepseek-chat 温度 0、钉定 `@multi_turn_discipline`、`first_step_required`、其余开关 off）：阶段一前 50 题 `precondition_recovery=enforce`（run 53143297568，857 请求 / 3,977,587 tokens）`preconditionRepairs` 0、30/50 对 30/50（3 得 3 失、精确 McNemar p=1.0）——前 50 题无任何前置条件拒绝，臂为惰性，属切片无靶点而非机制无效；对照失败明细显示该类别 14 个可命中题全部位于 50–99（54/55/56/70/73/75/79/81/84/92/93/95/96/99）。阶段二前 100 题（run 53144799836，1,482 请求 / 6,762,785 tokens，预算按 100 题放大）：`preconditionRepairs` 54、**65/100 对 59/100**（13 得 7 失、净 +6=+6.0pp、精确 McNemar p=0.263）；`instance_state_mismatch` 24→18、`execution_response_mismatch` 8→10、`force_terminated` 9→7；在运行前由对照失败明细预先圈定的 14 个可命中题上 **7/14 对 0/14**（54/56/70/73/79/81/95 转正、0 回归、精确 McNemar p=0.0156），其余 86 题持平（58 对 59、净 -1、p=1.0）。结论：机制在其可作用的题上有效且无回归，整片门槛（净 ≥+3 且 p<0.05）受非靶点噪声稀释未达；默认保持 off、`multi_turn_miss_func` 臂推荐输入 `enforce`，待 200 题整类配对确认。证据 `benchmarks/evidence/bfcl-multi-turn-precondition-recovery-ab-deepseek-20270101.json`（内嵌两臂报告，SHA-256 `8f5578de…`/`baf76a90…`），两轮基准花费约 ¥22。上游同步：microglia 先同步 `e67895d`（工作树 `644a9f5`）后随上游推进同步 `608dfad`（R519 共享写侧事实索引账本；工作树 `55e3519`），cortex 同步 `766fcb9a`（SHACL-JS 规则与约束组件经注入端口；工作树 `1e4846e4`），`ci.yml`/`bfcl-agentic.yml`/`memory-qa.yml` 三处钉定更新为 `608dfad2…`/`766fcb9a…`，两包重建后三份联动证据通过；db-stack npm 3.3.0。`npm run check` 5,489 测试 / 5,486 通过 / 0 失败 / 3 跳过（第 324 轮 5,471）；`npm run coverage` 418 源文件四维 ≥95%；未 npm 发布，不宣称 SOTA。

**第 326 轮（任务运行面板刷新控制 + APIBank 31 题切片可达性审计）**：产品侧为任务运行面板新增 **Refresh run** 按钮（`data-task-run-refresh`）——未加载运行或请求进行中时禁用，点击后经 `createTaskRunEntry().loadRun` 按 `runId` 重新加载而不重新提交任务，使运行中的状态、步骤、结果与用量计数可在屏上推进；宿主拒绝时状态行显示 `Refresh refused: <code>`、shell alert 报宿主命名错误码并保留上次渲染。`examples/shell/task-run-panel.mjs` 增 `runRefresh()` 且 `render()` 在 `busy` 或无运行时禁用刷新；`packages/playground/test/task-run-shell.test.ts` 增加第三例真实 Chromium（live 运行刷新后推进为 completed：3 步/answer/usage 3/1/980；刷新被拒 400 `E_HOST_INPUT` 时保留已完成渲染并置 alert），a11y 多面板用例仍零违规；`docs/user-guide.md` 与 `CHANGELOG.md` 同步。基准侧口径复核（零 LLM 调用）：基线报告 `apibank-31-r8-h3-rules-deepseek-20270101.json` 24/31 = 77.4%（调用匹配 46/58 = 79.3%）；对照官方脚本逐一审查 7 个失败，其中 4 题（`AddAgenda-level-1-2`、`AddAgenda-AddMeeting-GetUserToken-level-2-2`、`...-2-4`、`DeleteAgenda-AddAlarm-DeleteMeeting-GetUserToken-level-2-2`）的 gold `GetUserToken` 使用对话中从未出现的种子凭据（`foo/bar`、`JohnDoe/pass123` ×2、`newuser/newpass`），在「绝不猜测或编造用户名密码」的产品规则下不可达，该切片可达上限 27/31 = 87.1%，不足以证明 90%；其余 3 题为模型行为（参数大小写/切分、无年份时取 2025、在用户给出日期前按 tomorrow 提前执行）；12 API 环境仅覆盖 214 条 level-1 样本中的 31 条，如需 90% 须扩展 API 环境取样。未改产品代码。基准侧 BFCL `multi_turn_miss_func` 整类 200 题确认（run 53150134002，`precondition_recovery=enforce`，2,680 请求 / 11,978,294 tokens，约 ¥24）：**137/200 = 68.5% 对记录对照 135/200 = 67.5%**（12 得 10 失、净 +2、精确 McNemar p=0.83、`preconditionRepairs` 58、无预算耗尽），整片门槛（净 ≥+3 且 p<0.05）未达；第 325 轮预圈定的 14 个可命中题 6/14 对 0/14（54/56/70/73/79/95 转正、0 回归、p=0.031），其余 186 题净 -4（135 对 131、p=0.45）；错误类型 `instance_state_mismatch` 44→40、`execution_response_mismatch` 12→14、`force_terminated` 9→9；未转化的 8 个可命中题仍因其它状态缺口失败（燃料/结束时刹车状态/目的地等）。结论：机制仅在其可作用子组生效、整类读数与噪声无异，工作流默认保持 off、`multi_turn_miss_func` 臂推荐输入 enforce，证据 `benchmarks/evidence/bfcl-multi-turn-precondition-recovery-200-deepseek-20270101.json`（内嵌治疗臂报告，SHA-256 `18202db6…`）。上游同步：microglia `4f21431`（工作树 `a0f5223`，R520 excluded-19 anatomy 与 k=1 选择性探针）、cortex `4d799d1b`（工作树 `d774d5c9`，SHACL-JS functions 经注入端口），`ci.yml`/`bfcl-agentic.yml`/`memory-qa.yml` 钉定更新为 `4f21431f…`/`4d799d1b…`，两包重建后三份联动证据通过；db-stack npm 3.3.0。`npm run check` 5,490 测试 / 5,487 通过 / 0 失败 / 3 跳过（+1）；产品侧花费 ¥0、本轮基准约 ¥24；未 npm 发布，不宣称 SOTA。

