# Operon

**Operon compiles natural language into executable, freezable, provable workflows and runs multiple agents on top of them.**

A user states a goal. The planner (`@agentix-e/operon-agent`) turns it into an OWS workflow definition — a closed, typed document — which is validated, resolved against the capability registry, repaired within a bounded budget, and frozen into a target artifact. The runtime executes the frozen definition; every step can be paused, restarted, resumed and audited. When execution reveals that the definition is steering the wrong way, the planner reads the behavior history and produces the next generation while keeping the old one as evidence.

This repository contains the **external documentation** only: the high-level architecture and the user guide. It holds no implementation, no benchmark harness and no internal design notes.

## Documentation map

| Document | Audience | Contents |
|---|---|---|
| [`docs/architecture.md`](docs/architecture.md) | architects, reviewers, operators | the compilation pipeline, package coordinates and dependency layers, execution model, three distinct resume channels, storage topologies, the planning/decision boundary, observability and evidence, the root-cause attribution layer, and the formal layer |
| [`docs/user-guide.md`](docs/user-guide.md) | users, workflow authors, integrators | core concepts, getting started, authoring and compiling definitions, running and resuming, generations, skills and sandboxes, configuration, APIs, failures, deployment topologies and limits |
| [`docs/verification.md`](docs/verification.md) | evaluators | where the evidence lives and how each public claim is reproduced |

## Repository separation

| Repository | Contains | Does not contain |
|---|---|---|
| `AgentiX-E/operon` (this repository) | public-facing design documentation: architecture, user guide, verification guide (English) | code, tests, internal plans, measurement logs |
| `AgentiX-E/operon-docs` | the full product whitepaper, the technical design and delivery plan, the reproducible lab (`operon-lab/`) with its evidence files and CI gates | — |

Every number stated in the public documentation is produced by a command in `operon-lab/`; the technical plan records the exact evidence file and the assertion that guards it. The lab and its evidence are the single source of truth.

## Product status

Operon is at the **documented design and POC/lab validation stage**:

- The lab runs 60 suites; the full run is 1,645 assertions with 1,636 passing, 0 failing and 9 marked not-run because optional external backends are absent (a missing backend is recorded as not-run, never as a pass).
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
