# Architecture

This document describes the high-level architecture of Operon. Details of every configuration key, error code, API route and experimental reading live in `AgentiX-E/operon-docs`.

## 1. Design position

Operon is a **workflow compiler and runtime with a planning layer**. Two boundaries define it:

1. **The compiler does not understand intent.** `compile()` takes a `WorkflowDocument` and produces a `CompiledProgram` or a list of diagnostics carrying an `instancePath`. It is a pure function: no model calls, no natural-language reading, no wall clock. Understanding intent belongs to the planner, which runs before compilation and whose output must be a workflow definition rather than prose.
2. **Planning proposes; code adjudicates.** Model output is a candidate definition, a set of slots, a list of questions or a ranking. Every acceptance decision — schema validation, policy checks, capability resolution, approval gates, attribution verdicts — is made in code with named error codes. No model verdict directly changes workflow state.

Because the planner produces the same artifact a human author writes, agent-authored and hand-written definitions share one compiler, one conformance suite, one event replay and one crash-injection path.

## 2. Compilation pipeline

```
goal text
  → draft            (planner output: steps, tools, Skills, sub-agent split)
  → definition       (OWS: closed task kinds, closed field set, resolved labels)
  → diagnostics      (structure, expressions, ordering, registry, policy)
  → repair           (bounded; only defects attributable via instancePath)
  → freeze           (content-addressed target program; runs reference it)
  → execute          (step-addressed loop: suspendable, resumable, auditable)
```

Key properties:

- **Closed language.** OWS admits twelve task kinds (`call`, `do`, `fork`, `emit`, `for`, `listen`, `raise`, `run`, `set`, `switch`, `try`, `wait`) and a closed set of shared fields (`if`, `input`, `output`, `export`, `timeout`, `then`, `metadata`). A definition that uses anything else is rejected at compile time with a path-addressed diagnostic.
- **Validation must come with a repair path.** Rejecting an unrepairable definition merely converts a silent error into a stopped service. The pipeline therefore pairs diagnostics with bounded repair: repair only touches defects the diagnostic can attribute to a step, and stops when the budget is exhausted.
- **Frozen target code.** Freezing produces a content digest. A run references the digest rather than a conversation, so "which version of the plan ran" is a checkable question.
- **Sub-workflows are compiled artifacts.** Splitting a definition into child workflows changes the cost of retry, not the success semantics: each child is compiled and run through the same path.

## 3. Package coordinates and dependency layers

All packages live in a pnpm workspace under the `@agentix-e` scope:

| Package | Executable | Role |
|---|---|---|
| `packages/specs` (`@agentix-e/operon-specs`) | none | shared contracts, types and constants; no dependencies |
| `packages/workflow` (`@agentix-e/operon-workflow`) | `bin/operon-worker` | OWS compiler and runtime: `compile()`, the OWI client/runtime contract, worker loop, checkpoints, events |
| `packages/sandbox` (`@agentix-e/operon-sandbox`, private) | `bin/sandbox-gateway` | isolation tiers, provider registry, allowlists and egress control, approvals, HITL channels |
| `packages/skills` (`@agentix-e/operon-skills`) | `bin/skill-worker` | skill retrieval, distillation and editing |
| `packages/agent` (`@agentix-e/operon-agent`) | `bin/agent-worker`, `bin/agent-dispatcher` | planner, bounded repair, execution loop, AskUser, generation replanning, AG-UI bridge, behavior history, outbox dispatch |
| `packages/node` (`@agentix-e/operon-node`) | `bin/operon-node` | single-node composition root |
| `packages/cluster` (`@agentix-e/operon-cluster`) | `bin/operon-cluster` | control-plane edge: route table, problem documents, five-key envelope, PEP, idempotency window, SSE resumption, injected port dispatch |
| `packages/federation` (`@agentix-e/operon-federation`) | `bin/operon-federation` | cross-DC edge: home/mirror sites, immutable references, degraded mirror reads, epoch-fenced promotion and decision parity |
| `packages/gateway` (`@agentix-e/operon-gateway`, private) | `bin/operon-gateway` | view descriptors, AG-UI events, SSE, renderer adjudication, linkage bus |
| `packages/playgroud` (`@agentix-e/operon-playground`) | none (browser library) | browser client: four entries, AG-UI model, SSE stream, view model, data-only render tree and selection client, plus an example DOM shell (`packages/playgroud/shell`) that mounts the tree; talks only to `/gateway/*` routes |

Dependency direction is strictly downward: `specs` depends on nothing; `workflow` depends on `specs`; `sandbox` and `skills` depend on `specs`; `agent` depends on `workflow` and `sandbox` but never imports `skills` (skills are injected through the `SkillIndex` port); `node`, `cluster` and `federation` wire packages together; `gateway` fronts the control and data planes; `playgroud` is the browser client and depends only on `specs`, imports no Node built-in, and never imports a domain or assembly package. Host capabilities (`db-stack`, `cortex`, `microglia`) are consumed through ports and linked locally while those repositories are unpublished; package coordinates do not change when they are released.

**Source status.** `packages/specs`, `packages/workflow`, the private `packages/sandbox`, the private `packages/gateway`, `packages/agent`, `packages/skills`, `packages/node`, `packages/cluster`, `packages/federation` and `packages/playgroud` exist as importable package sources in this repository (305 tests over 93 source files, 100.00% on all four coverage dimensions), and their CI runs the dependency-boundary gate (`scripts/check-imports.mjs`), the test suite and a per-file coverage gate (`scripts/coverage.mjs`, bytes / lines / branches / functions, threshold 95%). `playgroud` implements the browser client: WHATWG SSE decoding, atomic RFC 6902/6901 JSON Patch application that refuses prototype member paths, an AG-UI model (snapshot replacement, deltas applied to the last snapshot, message snapshot merge rules, content-derived idempotent answers), a cursor-addressed session stream that resumes strictly after `lastEventId` and asks for a resync on gaps or drift instead of guessing, hierarchical plan view models with parent links, per-sibling `aria-posinset`/`aria-setsize` and focus traversal plus WCAG contrast checks, a data-only render tree (closed tag/attribute allowlists, every text value a text node, labels looked up by derived key with the key as fallback, nested `role="group"` branches, `aria-expanded` only on parent items, collapsed branches dropped from the tree, WAI-ARIA tree movement keys including Left/Right and visible-label type-ahead that keep the roving tabindex), a selection client that publishes through the bus and refuses withdrawals, and four bounded entries (build, learn, import, improve) that validate the five-key envelope and never decide permissions or outcomes. It carries a session handle and never an Authorization header, and rejects browser-supplied decisions or policies. `packages/playgroud/shell` is the example DOM layer over the package: it reads a server-rendered session handle, renders the tree with `createElement`, `setAttribute` and `createTextNode`, resumes the session stream at its cursor and reconnects, toggles branch collapse state and performs type-ahead via the package's pure tree helpers, and is covered by a real headless-Chromium end-to-end test that runs the real gateway over a real socket (keyboard traversal, branch collapse/expand, type-ahead and selection reach the gateway action path, a live delta updates the DOM, and a session-less boot renders `E_PLAYGROUND_SESSION`). `workflow` implements the OWS compiler and OWI runtime contract — validation, compilation, pure step interpretation, digest-chained journal, CAS runtime with epoch fencing, leases and workers, triggers and read-only projection — and `sandbox` implements tier admission, the provider registry, the five-step egress policy, whitelist persistence, one-time approvals, HITL channels and the normalized gateway. `gateway` implements the projection-only edge: view descriptors dispatched by applicability predicates, pure projections with declared redaction on copies, deterministic renderer arbitration that tells losers, a bounded linkage bus that coalesces slow subscribers into one snapshot, a cursor-addressed stream whose snapshot and resumed tail fold to the same digest and whose resume reports the session's latest position (so a caught-up cursor stays put and an ahead cursor resyncs), the three routes (`POST /gateway/actions`, `GET /gateway/stream`, `GET /gateway/snapshot/{viewId}`) with their named refusals (401 for a browser token, 400 for a browser-supplied decision or policy, 403 without a permit, 404 when the capability is off), and action forwarding that crosses the boundary as an `evaluationId` reference which the dispatcher reloads and re-checks. A thin `node:http` adapter serves the routes over a real socket. In the current sources `agent` and `skills` consume the `workflow` and `sandbox` contracts as port types from `specs`; they never import `db-*`, `operon-lab` or the assembly packages. `packages/agent` exports the assembly surface — `createAgent`, `createWorker`, plan/compile/diagnose/repair/resolve/replan, `interpretStep`/`runGates`/`commitBatch`, `parseVerdict`/`DecisionGuard`, AskUser, AG-UI event folding, `BehaviorLog`, the review protocol, and the outbox (`createOutboxEntry`, `planOutbox`, `dispatchOutbox`) whose entries are keyed by `instanceId + taskPointer + attempt + payload digest` and whose dispatcher delivers in order through an injected sink, stopping at the first failure without dropping the remainder — so a host never re-exports laboratory code. `bin/agent-worker` handles one JSON job (draft or definition, compile or run), `bin/agent-dispatcher` delivers prebuilt entries through a module named by `deliverModule` or `OPERON_AGENT_DISPATCH_MODULE`, and `bin/skill-worker` serves the gates, search, induction and ingestion operations. `packages/node` grounds the single-host assembly root: `resolveCapabilities` turns a profile or a bit object into a sorted bit set and process plan, `capabilityEcho` always emits all four keys and `assertEcho` refuses drift, `ambiguousBins` reports any process listed under two bits, `validateStoragePort` and `createAssembly` enforce the nine-method port and the `created -> ready -> closed` lifecycle, and `createNodeStorage` is the reference `StoragePort`: all nine methods over a digest-chained fsync journal with the fixed write order, content/intent idempotency scopes, monotone checkpoints and fences, deterministic closed-interval folds, prefix views, read-only mirrors and epoch promotion; `apply(position)` is the reference host's local apply step outside the nine-method contract. `bin/operon-node` handles one JSON job (`capabilities`, `assemble`, `append`, `position`), exiting 2 on a malformed job and 1 with the stable refusal code. `packages/cluster` grounds the control-plane edge: `CLUSTER_ROUTES` freezes 97 routes and `resolveRoute` prefers static segments over parameters (so `/workflows/runs/{runId}` never resolves as a three-parameter workflow definition), `problemOf` emits the six-key RFC 9457 document with a closed status table and retryable set, `createEnvelope` accepts exactly `results`/`applied`/`degraded`/`checks`/`explain`, `authenticate` and `authorize` turn a Bearer token through an injected verifier into a frozen principal and enforce scope implication plus the multi-tenant header agreement, `createIdempotencyStore` is keyed by `tenant:subject:Idempotency-Key` so one caller never replays another, replays an identical request digest with `idempotent-replayed: true`, refuses a conflicting digest with 422 and an in-flight duplicate with 409, and expires entries on the injected clock, `readExpectedLsn` checks only the shape and leaves the comparison to `commitCAS`, `createCluster` composes parse → route → authenticate → authorize → CAS shape → idempotency → injected port → envelope or problem, SSE results are framed with `seq` as the frame id and resumed by `Last-Event-ID`, and `createClusterServer` is a minimal `node:http` adapter. `bin/operon-cluster` handles `routes`, `route`, `problem` and `envelope` jobs. `packages/federation` grounds the cross-DC edge without domain branches: `createReference` mints a frozen immutable reference (`epoch`, `lsn`, `contentDigest`, `digest` over the three), `verifyReference` refuses an incomplete, mistyped or tampered reference, `createSite` owns a reference log where the epoch fence (`epoch < maxEpoch`) is a state-machine decision so a demoted or returning home is refused with `E_FEDERATION_EPOCH_FENCED`, a mirror accepts references only in commit order, folds a duplicate delivery instead of applying twice and refuses a different reference at an occupied lsn (`E_FEDERATION_REPLICATION_CONFLICT`) or a gap (`E_FEDERATION_SEQUENCE`), `createFederation` ships references from the home to the mirror, blocks shipping during a partition while the mirror keeps serving `degraded: true`, promotes a mirror only after it has applied the committed prefix, swaps roles and fences the demoted home, and `decisionDigest` / `assertParity` compare cross-DC decision digests. `bin/operon-federation` handles `reference`, `replicate`, `promote`, `read` and `parity` jobs.

Four capability bits — `agent`, `sandbox`, `skills`, `gateway` — decide which processes a deployment runs. Profiles (`core`, `memory`, `full`) are nested sets over those bits.

## 4. Execution model

- **Step-addressed state.** Every committed position is a position in the frozen program, not a line in a transcript. Resuming a workflow run from a checkpoint is therefore exact.
- **Three "resume" operations are separate contracts.** They differ in key, semantics and idempotency domain:
  - *workflow checkpoint resume* — key `position`; continues execution from an exact step;
  - *event stream resume* — key `lastEventId`; replays events without advancing state;
  - *interaction resume* — key `threadId` / `interruptId` / `answerId`; starts a new run that carries the answer to a suspended question.
  Merging them into one `resume()` is the most common failure in this class of system; the boundary is enforced by separate storage, contracts and error vocabularies.
- **Idempotency and generation.** Each run has an identity and idempotency keys; duplicate delivery is rejected or collapsed. A generation is the frozen definition a run executes. Replanning creates generation `g+1` for future work; a running generation is never rewritten in place, and old generations remain available as evidence.
- **Suspend and ask.** A planner that needs missing information does not guess: it emits a compiled AskUser interaction (question, allowed answers, expiry) and suspends the run. The answer arrives through the interaction resume channel.

## 5. Storage, cluster and federation

- **Single node.** `@agentix-e/operon-node` runs the workflow, agent and gateway processes over local durable storage. Evidence chains, checkpoints and audit records are append-only and content-addressed.
- **Cluster.** `@agentix-e/operon-cluster` replicates authority events, checkpoints and audit chains through a Raft log built on `db-stack`. Followers reject writes with `E_NOT_LEADER`; retries are idempotent; the cluster survives leader loss and full restart.
- **Federation.** `@agentix-e/operon-federation` maintains a read-only mirror of a home cluster. Writes go only to the current home; references are immutable and carry the epoch, so promotion advances the epoch and the state machine fences the demoted home (`E_FEDERATION_EPOCH_FENCED`); shipping is blocked during a partition while reads from the mirror continue with `degraded: true`; promotion requires the mirror to have applied the committed prefix; backfill reconciles history and cross-DC decisions are compared by digest. The package sources implement this over injected sites; wiring a real multi-DC log remains the assembly step over `db-federation`.
- **Host integration.** Host repositories supply identity, policy decisions and durable stores through explicit ports. Policy is evaluated by the host PDP; Operon enforces the decision and records the authority context. Fail-closed is the default: an unverifiable approval or policy check blocks the action.

### The generic persistence port

Every assembly receives persistence as one nine-method `StoragePort` declared in `@agentix-e/operon-specs`: `append`, `read`, `position`, `fold`, `checkpoint`, `fence`, `mirror`, `view`, `promote`. There is no tenth method; a backend that cannot support a method refuses with `E_STORAGE_UNSUPPORTED` rather than fabricating success.

- **Writes follow one fixed order:** idempotent fold → epoch fence → compare-and-set. Swapping any two steps produces either a rejected legitimate retry, a livelock, or two writers in different epochs.
- **Idempotency has two scopes:** `content` (default) binds a key to one payload digest and refuses a different payload with `E_STORAGE_IDEMPOTENCY_CONFLICT`; `intent` folds retries that express the same intent and keeps the first writer's payload.
- **Reads report their barrier.** `read` returns the observed `position`, the backend's `appliedPosition` and `barrier: satisfied | pending`; `view` reports `asOf` alongside `appliedPosition`; `position()` separates `committedPosition` from `appliedPosition`. A committed entry is never presented as an applied one.
- **Hosts own the backend.** A replicated-log host maps `append` to a proposal whose CAS and idempotency checks run at apply time inside the state machine, reads behind a `waitForApplied` barrier, `fence` and `promote` to epoch records in the log, `mirror` to immutable-reference copy, and `fold` / `view` to deterministic replay of the applied prefix. A single-node backend uses an fsync'd digest-chained log with the same contract.
- **Assembly stays separable.** `operon-node`, `operon-cluster` and `operon-federation` consume `StoragePort`; a host such as NovaDB can implement the port and assemble only `@agentix-e/operon-agent` and `@agentix-e/operon-skills` without importing any assembly package. The full contract — request and receipt shapes, error codes, and the backend mapping — is specified in `OPERON-TECHNICAL-PLAN.md` §3.10.

## 6. Observability and evidence

- **Write model.** Immutable journal entries record facts with idempotency keys, content digests, spans, status, guardrails and evaluations. Twelve internal verbs cover the execution vocabulary; storage accepts only `operon.*` attributes and marks spans `authoritative: false`.
- **Read model and protocol projection.** Views are derived from the write model. The same vocabulary projects bidirectionally to OpenTelemetry GenAI semantic conventions and OpenInference without storing either in the journal, so external convention changes do not force migrations.
- **Live stream.** AG-UI event streams over SSE carry a monotonic `id` and event type per chunk; `lastEventId` resumes a stream without advancing run state. The view gateway adjudicates what a renderer may see; the Playground is one client of that contract.
- **Evidence packs and sign-off.** Runs, approvals, replays and attestations can be packaged as content-addressed evidence. A signing and freeze flow distinguishes `dryrun` (no side effects), release signing, and freezing (blocks scheduling changes); signatures are off by default.
- **Attribution layer.** Root-cause attribution is a read-only analysis over the trace model: edges are classed `compiled`, `observed` or `inferred`; anomalies are either `residual` (value disagrees with its declared inputs) or `unknown` (declared edge missing); states are `source`, `dormant`, `propagated` and `clean`. Candidate root causes are verified by real counterfactual replay — substituting the expected value and recomputing downstream — and attribution records are advisory (`writesToSelectRound: false`). When the replay budget is exhausted without a flip, the verdict is `unattributed`, never a guess. Storage contracts exist for node, cluster and federation; seven AG-UI events project the attribution stream, and a static, fully escaped host view is rendered without remote scripts.

## 7. Formal layer

The bounded behavior of the workflow core is described three ways and checked by independent tools:

1. an executable model with invariants, exhaustively explored up to a fixed depth;
2. a second, encoding-based description whose seven obligations are proved unbounded (`unsat`) by two independent SMT solvers, z3 in-process and cvc5 as a separate binary — with no depth parameter;
3. a TLA+ description checked by TLC, which must reproduce the same state count and the same verdicts on the same configurations and mutants.

The proof layer records what a proof checker actually achieved per (prover, obligation) pair; a claim is never rounded up. The artifact is a certificate binding the digests of the proved sources to the verdicts, parity results, provenance, blind spots and cost. Its portable core is 6,652 bytes (4,705 compact) and is identical on machines with or without optional tools. The product has two paths, both shipped and asserted:

- a **certificate verifier** (no solver, no JVM, no WASM) that refuses a certificate whose sources drifted, whose obligations are incomplete, whose checker counts are inconsistent, whose summary has no supporting claims, or that carries a wall clock; and
- an **embedded solver** path (about 41.4 MB WASM, no subprocess) that re-derives the obligations in-process.

A checker binary and TLA+ never ship in either path. A known blind spot is declared explicitly rather than silently omitted.

## 8. Failure semantics

- Every rejection has a named error code partitioned by domain (`E_*` prefixes). Codes are catalogued and checked by the docs gate; a code in the documentation must be implemented or listed as declared-only.
- Missing optional backends produce `NOT RUN` records with a reason and a reproduce command, never a green assertion. Evidence files distinguish "passed", "failed" and "not run".
- Determinism is a design requirement of the lab: results come with paired statistical tests, bootstrap confidence intervals, multiplicity correction and deterministic digests; wall-clock numbers are evidence about a machine, not design constants.

## 9. Non-goals and boundaries

- The compiler does not generate or interpret natural language; the planner does, and its output is always a document.
- Attribution never rewrites the optimization decision that produced the trace.
- The system does not depend on Docker or Helm for its documented deployment paths.
- LLM and embedding usage sits behind provider-agnostic interfaces so a provider can be replaced without changing the contracts.
- The current stage is design validation plus a reproducible lab. Product release and external-benchmark state-of-the-art claims are separate decisions backed by their own gates.
