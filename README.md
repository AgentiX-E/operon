# Operon

**Operon compiles natural language into executable, freezable, provable workflows and runs multiple agents on top of them.**

A user states a goal. The planner (`@agentix-e/operon-agent`) turns it into an OWS workflow definition — a closed, typed document — which is validated, resolved against the capability registry, repaired within a bounded budget, and frozen into a target artifact. The runtime executes the frozen definition; every step can be paused, restarted, resumed and audited. When execution reveals that the definition is steering the wrong way, the planner reads the behavior history and produces the next generation while keeping the old one as evidence.

This repository contains the **external documentation** (English) and the importable package sources for the documented contracts: `packages/specs`, `packages/workflow`, the private `packages/sandbox`, the private `packages/gateway`, `packages/agent`, `packages/skills`, `packages/node`, `packages/cluster`, `packages/federation` and `packages/playgroud`. It holds no benchmark harness and no internal design notes; the reproducible lab and the internal plan live in `AgentiX-E/operon-docs`.

## Documentation map

| Document | Audience | Contents |
|---|---|---|
| [`docs/architecture.md`](docs/architecture.md) | architects, reviewers, operators | the compilation pipeline, package coordinates and dependency layers, execution model, three distinct resume channels, storage topologies, the planning/decision boundary, observability and evidence, the root-cause attribution layer, and the formal layer |
| [`docs/user-guide.md`](docs/user-guide.md) | users, workflow authors, integrators | core concepts, getting started, authoring and compiling definitions, running and resuming, generations, skills and sandboxes, configuration, APIs, failures, deployment topologies and limits |
| [`docs/verification.md`](docs/verification.md) | evaluators | where the evidence lives and how each public claim is reproduced |

## Repository separation

| Repository | Contains | Does not contain |
|---|---|---|
| `AgentiX-E/operon` (this repository) | public-facing design documentation: architecture, user guide, verification guide (English); package sources `packages/specs`, `packages/workflow`, `packages/sandbox`, `packages/gateway`, `packages/agent`, `packages/skills`, `packages/node`, `packages/cluster`, `packages/federation`, `packages/playgroud` with their tests and CI gates | assembly package sources, internal plans, measurement logs |
| `AgentiX-E/operon-docs` | the full product whitepaper, the technical design and delivery plan, the reproducible lab (`operon-lab/`) with its evidence files and CI gates | — |

Every number stated in the public documentation is produced by a command in `operon-lab/`; the technical plan records the exact evidence file and the assertion that guards it. The lab and its evidence are the single source of truth.

## Product status

Operon is at the **documented design and POC/lab validation stage**:

- The lab runs 60 suites; the full run is 1,645 assertions with 1,636 passing, 0 failing and 9 marked not-run because optional external backends are absent (a missing backend is recorded as not-run, never as a pass).
- Ten packages are importable from source: `@agentix-e/operon-specs` (zero dependencies, closed vocabularies and port types including the nine-method `StoragePort`), `@agentix-e/operon-workflow` (OWS compiler and OWI runtime: definition validation with `instancePath` diagnostics, closed twelve-kind task set, frozen flat program, pure `stepOnce` interpreter, digest-chained journal, CAS runtime with epochs and barriers, lease-backed workers, three triggers sharing one idempotency domain, read-only projection), the private `@agentix-e/operon-sandbox` (three isolation tiers with assembly-time and resolve-time admission, freeze-once provider registry, five-step egress policy with four human verdicts, a DNS resolver guard that pins public addresses and refuses any private answer, single-entry whitelist store with atomic file persistence, one-time approval tokens with ordered verification, HITL channels and the normalized gateway), the private `@agentix-e/operon-gateway` (view descriptor registry with predicate dispatch, pure projection and declared redaction, deterministic renderer arbitration, bounded linkage bus with slow-subscriber coalescing, cursor-addressed stream and snapshot endpoints that fold to the same digest, and action reference forwarding that refuses browser-supplied decisions), `@agentix-e/operon-agent` (assembly surface: `createAgent`, `createWorker`, plan/compile/diagnose/repair/resolve/replan, pure step interpretation, gates, CAS batch commit, verdict parsing and guard, AskUser, AG-UI folding, behavior history, review protocol) and `@agentix-e/operon-skills` (four skill gates in fixed order, SkillWiki retrieval, alias ledger, ingestion, trajectory induction, bounded refinement, lifecycle triggers) and `@agentix-e/operon-node` (single-host assembly root: capability bits, monotone profiles and the process partition with `resolveCapabilities`, `capabilityEcho`, `assertEcho` and `ambiguousBins`; a lifecycle-checked `createAssembly` over a validated `StoragePort`; and the reference nine-method storage backend over a digest-chained fsync journal with idempotent fold, epoch fence, CAS, monotone checkpoints and fences, deterministic folds, prefix views, read-only mirrors and epoch promotion, plus `apply(position)` for hosts that apply explicitly) and `@agentix-e/operon-cluster` (control-plane edge: the frozen 97-route table across workflow, agent, review, evidence, memory, skills, control, sandbox, gateway and tenant routes, RFC 9457 `problem+json` mapping, the strict five-key envelope, Bearer authentication through injected `verify` with scope implication and multi-tenant header agreement, the caller-scoped `Idempotency-Key` window that replays identical digests, refuses a different payload with 422 and an in-flight duplicate with 409 on a logical clock, and marks a replay with `idempotent-replayed: true`, format-only `expectedLsn` validation that leaves comparison to `commitCAS`, SSE framing with `Last-Event-ID` resumption, injected-port dispatch with the `created`/`read` semantics kept free of domain branches, and a minimal `node:http` adapter; `bin/operon-cluster` drives `routes`, `route`, `problem` and `envelope` jobs) and `@agentix-e/operon-federation` (cross-DC edge over one home and one mirror site: `createReference`/`verifyReference` mint and check immutable frozen references carrying epoch, lsn, content digest and a digest over those fields; `createSite` owns a reference log whose epoch fence is decided inside the state machine (`epoch < maxEpoch`), folds a duplicate reference instead of applying twice, refuses a different reference at an occupied lsn and a reference carried by a fenced epoch; `createFederation` ships references in commit order, blocks shipping during a partition while the mirror keeps serving `degraded: true`, promotes only a mirror that has applied the committed prefix, swaps roles and fences the demoted home; `decisionDigest`/`assertParity` compare cross-DC decision digests; `bin/operon-federation` drives `reference`, `replicate`, `promote`, `read` and `parity` jobs) and the public `@agentix-e/operon-playground` (browser client over the `/gateway/*` routes, with zero runtime dependencies other than `specs`: a WHATWG SSE decoder, atomic RFC 6902/6901 patch application, an AG-UI client model where snapshots replace and deltas apply to the last snapshot with content-derived idempotent answers, a cursor-addressed session stream that asks for a new snapshot on drift, hierarchical plan view models with parent links and per-sibling ARIA positions, focus traversal and WCAG contrast checks, a selection client that publishes `view.select` through the bus and refuses withdrawals, and four bounded entries — build, learn, import and improve — that validate five-key envelopes and never decide permissions or outcomes; it also builds a data-only render tree from the view model with a host label catalog, closed tag/attribute allowlists, text-only nodes, nested `role="group"` branches, `aria-expanded` on parents only, collapsed branches omitted from the accessibility tree, WAI-ARIA tree movement keys (including Left/Right) and visible-label type-ahead, and ships an example DOM shell in `packages/playgroud/shell` that binds that tree to a browser (including branch collapse/expand and type-ahead) and is exercised by a real headless-Chromium test against the real gateway). They are not yet published to npm; consume them by local path. Every package other than `specs` depends only on `specs`; `agent` and `skills` never import each other, `workflow` and `sandbox` never import each other or `agent`/`skills`, and `gateway` imports no domain package (it is a transport adapter over ports), and neither `cluster` nor `federation` imports a domain package (ports and sites are injected by the assembly host). Persistence is a host-injected `StoragePort`, so hosts do not import `operon-node`, `operon-cluster` or `operon-federation`. `playgroud` is a browser-safe public package: it imports no Node built-in, ships no executable, and talks only to the gateway routes.
- The formal layer is checked by three descriptions: a bounded model check, an independent encoding discharged by two SMT solvers, and a TLA+ description cross-checked by TLC. The product side embeds a 7-obligation certificate verifier with no solver, no JVM and no WASM, or an embedded solver, depending on the configured path.
- Workflow definitions can be authored by a planner or written by hand; both compile through the same compiler and are exercised by the same conformance suites.
- **No external LLM attribution benchmark has been run in this repository, and no state-of-the-art claim is made.** External benchmarks are pre-registered for a later phase; the local attribution results come from a deterministic synthetic world and are reported as such.

## Getting started

The reproducible environment lives in `AgentiX-E/operon-docs`:

```bash
git clone https://github.com/AgentiX-E/operon-docs.git
cd operon-docs/operon-lab
npm ci
node run.mjs --list      # the 60 suites
node run.mjs             # run all suites and write evidence/<suite>.json
```

Read the [user guide](docs/user-guide.md) for the concepts and workflows, and the [architecture](docs/architecture.md) for how the pieces fit together.

## Packages and gates

```bash
npm ci                                   # links the workspace packages under node_modules/@agentix-e
node scripts/check-imports.mjs           # dependency boundaries, export surface, private/bin shape
node --test packages/*/test/*.test.mjs   # 305 tests
node scripts/coverage.mjs                # v8 coverage per file: bytes, lines, branches, functions
```

The coverage gate requires at least 95% on every dimension for every source file (currently 100.00% on all four dimensions for all 93 source files); the boundary gate forbids `agent` from importing `skills` (and vice versa), forbids `workflow` and `sandbox` from importing each other or `agent`/`skills`, forbids `gateway`, `cluster` and `federation` from importing any domain package, forbids any package from importing `db-stack`, `operon-lab` or assembly packages, forbids any Node built-in import in `playgroud`, keeps `playgroud` public under the `@agentix-e/operon-playground` name with no bin, keeps `sandbox` and `gateway` private, and requires every declared export and bin. The browser shell test needs a Chromium/Chrome binary (`CHROME_BIN` or a standard binary name) and fails rather than skipping when none is present.
