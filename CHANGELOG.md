# Changelog

All notable changes to the Operon public packages are recorded here. The
workspace stays on `0.1.0` until the first npm release; every entry below is
already merged on `master` and verified by `npm run check`.

## Round 351 — irregular lemmas, recall cap 64, hybrid depth ablation and LoCoMo answer-line scoring

- `packages/specs` maps irregular English inflections to their base form before
  the suffix fold (`bought`/`buy`, `sold`/`sell`, `children`/`child`, `took`/
  `take` and 90 more forms whose part of speech is unambiguous), so past forms
  and irregular plurals share one stem. `left`, `felt` and `lives` stay
  untouched because they are also common base words.
- `MEMORY_LIMITS.maxItems` is raised from 32 to 64 (default 8 unchanged) and
  the memory-qa harness accepts `--retrieval-limit` 1..64; federation, cluster,
  node and runtime hosts and their tests follow.
- `benchmarks/memory-qa` extracts the final non-empty answer line before
  scoring a LoCoMo prediction (`extractLoCoMoAnswer`), so chain-of-note
  predictions are scored on their short answer while concise answers pass
  through unchanged.
- Depth-64 weak slice (20 multi-session + 20 temporal-reasoning, cot reader,
  reader 512, deepseek-chat temperature 0, commit `7a770fd7`): lexical
  34/40 = 0.85 (multi-session 14/20, temporal 20/20), hybrid (BM25 + Zhipu
  embedding-3 RRF) 35/40 = 0.875 (multi-session 16/20, temporal 19/20).
  Against Round 350 limit-32 33/40 the paired McNemar p-values are 1.0 and
  1.0; both moves sit inside the per-item fluctuation band.
- Full 120-item reading with hybrid retrieval, limit 64 and cot reader
  (`7a770fd7`): 108/120 = 0.90 (Wilson 95% 0.833-0.942; ssu 17/20, ssa 20/20,
  ms 15/20, ku 19/20, tr 18/20, abstention 19/20; mean session recall 1.0;
  246 requests / 847,010 tokens). Reader budget 1024 read the same 108/120
  (paired leftOnly 2 / rightOnly 2, p=1.0).
- Two cot-prompt wording variants (cross-entry synthesis, date conversion,
  recency, abstention scope) were rejected and reverted: no net gain on the
  weak slice (32/40 and 31/40) and one variant inverted the recency rule into
  dropping distinct counting items.
- LoCoMo 100-item reading under the new protocol (cot reader, final-line
  extraction, limit 64, reader 512): meanF1 0.4897 (from 0.2676 at limit 8
  with the default reader), exact 24/80 = 0.30 (from 11/80 = 0.1375), mean
  evidence recall 0.6943 (from 0.4784), category-5 abstention 19/20; 105
  requests / 320,087 tokens.
- Evidence files: `memory-qa-cot-limit64-lexical-slice-deepseek-20270103.json`,
  `memory-qa-cot-limit64-hybrid-slice-deepseek-20270103.json`,
  `memory-qa-five-categories-cot-hybrid-limit64-deepseek-20270103.json`,
  `memory-qa-five-categories-cot-hybrid-limit64-reader1024-deepseek-20270103.json`,
  `memory-qa-locomo-cot-limit64-deepseek-20270103.json`.

## Round 350 — cascaded suffix folding, recall cap 32 and paired retrieval-depth ablation

- `packages/specs` fixes the shared lexical ranker's English suffix fold:
  `tokenizeMemoryText` applied only one suffix rule per token, so a plural
  gerund stripped its `s` and stopped before `ing` (`wedding` folded to `wed`
  while `weddings` folded to `wedding`). `foldEnglishStem` now applies the full
  fold once and then re-folds only the verb/adverb suffixes (`ing`/`ed`/`ly`),
  so every inflected form lands on one stem while plural forms never double
  strip (`database` and `databases` both stay `databas`). New cases in
  `packages/specs/test/memory-rank.test.ts` and the existing matrix tables pin
  the behaviour.
- `MEMORY_LIMITS.maxItems` is raised from 16 to 32 (default 8 unchanged) in
  `packages/specs/src/index.ts`, so federation, cluster, node and runtime hosts
  accept recall limits and erase id lists up to 32 entries. The memory-qa
  harness accepts `--retrieval-limit` 1..32 and `docs/user-guide.md` records
  the maximum 32. All host tests were updated and still pass.
- Workflow pins are synced to cortex `8e748d6d` and microglia `93d2c9d1` in
  `ci.yml`, `memory-qa.yml` and `bfcl-agentic.yml`; the linked builds pass
  `scripts/cortex-memory-evidence.mjs` and `scripts/microglia-learning-evidence.mjs`
  (zero LLM calls).
- Authoritative five-category run (53326552173, `2efd810b`, cot reader,
  limit 32, `reader_max_tokens` 512, deepseek-chat temperature 0, 246 requests
  / 578,506 tokens) reads 108/120 = 0.90 (Wilson 95% 0.833-0.942):
  single-session-user 17/20, single-session-assistant 20/20, multi-session
  14/20 (0.70), knowledge-update 19/20, temporal-reasoning 19/20, abstention
  19/20; mean session recall 0.99375. Paired against Round 349 (limit 16,
  reader 256): leftOnly 2 / rightOnly 5, exact McNemar p=0.453.
- Depth ablation on the 40-item weak slice at the same commit: limit 16 with
  `reader_max_tokens` 512 reads 28/40 (multi-session 10/20, temporal 18/20) vs
  limit 32 reading 33/40 (multi-session 14/20, temporal 19/20); leftOnly 0 /
  rightOnly 5, exact McNemar p=0.0625. The reader budget alone (512 vs 256 at
  limit 16) changed 29/40 to 28/40, so breadth is the active lever.
- Evidence files: `benchmarks/evidence/memory-qa-five-categories-cot-limit32-deepseek-20270103.json`,
  `memory-qa-cot-limit32-slice-deepseek-20270103.json`,
  `memory-qa-cot-limit16-reader512-slice-deepseek-20270103.json`.

## Round 349 — memory-qa paired backend ablation, official judge/date protocol and cot reader

- `benchmarks/memory-qa` adds a paired memory backend ablation
  (`memoryBackendAblation`; CLI `--memory-backend-ablation`; workflow
  `memory_backend: both`) so one run scores operon product federation and the
  injected cortex-federation backend on identical items with paired McNemar
  summaries. Paired cortex hits resolve back to entry ids by text.
- The LongMemEval judge prompt now uses the official per-type templates from
  `evaluate_qa.py` (general with intermediate steps for single-session and
  multi-session, temporal with the off-by-one day tolerance, knowledge-update
  and abstention unchanged); the reader receives `Current Date: question_date`;
  a `cot` chain-of-note reader variant joins the pinned prompt set.
- Under the new protocol the paired backend run reads federation 30/40 vs
  cortex-federation 33/40 (paired p=0.453, parity within noise).
- Runner readings on the 40-item weak slice: default 13/40 vs cot 25/40
  (paired p=0.00183); cot + limit 16 29/40; lexical vs hybrid 13/40 vs 12/40
  (p=1.0); federation vs cortex 11/40 vs 10/40 (p=1.0). Full five-category run
  (53319649451) reads 105/120 = 0.875 (multi-session 0.55,
  temporal-reasoning 0.90). Evidence files are under `benchmarks/evidence/`.

## Round 348 — Skill2Skills injection diagnostics, deterministic protocol expansion and L5/container E2E

- `packages/runtime/src/skills/skill2skills.ts` now flags prompt-injection
  content: five closed diagnostic codes (`E_SKILL_DOC_INJECTION_INSTRUCTION`,
  `_ROLE`, `_HIDDEN`, `_SCRIPT`, `_TOOL`) are added to the spec vocabulary and
  emitted for the document body and every attached file. The injection matrix
  goes from 3/8 to 8/8 with zero false positives on clean documents.
- New deterministic protocol scripts drive the product APIs and enforce their
  own thresholds: `benchmarks/perception/run.mjs` (18 ticks, recall 14/14,
  compression 56.3x, p95 0.064 ms), `benchmarks/model-select/run.mjs`
  (30/30 selections, 0 violations, 4/4 fault fallbacks),
  `benchmarks/apiskill/run.mjs` (13 operations, 0 signature mismatches, all
  four quality gates pass). `benchmarks/resource2skill/run.mjs` grows to 20
  cases with 15 closed refusal probes and byte-deterministic reruns;
  `benchmarks/skill2skills/run.mjs` grows to 25 cases (injection 8/8, intent
  6/6, retrieval hit@1 20/20).
- `examples/host/test/sandbox-venv-container-e2e.test.ts` executes a
  materialized Python venv inside the container provider on real Docker
  (`python@sha256:3ed2b2d6...`, `pullPolicy: 'never'`), resolving the
  interpreter symlink inside the image and refusing writes into the mount.
- `examples/host/test/browser-tab-story-e2e.test.ts` runs one real headless
  Chrome tab without CDP: 18 perception ticks (14 emitted, 4 suppressed),
  vision degradation, two session turns with an isolated second session and
  local memory recall.
- `benchmarks/memory-qa` samples and reports the five LongMemEval categories
  (new `--ssu-limit`, `--ssa-limit`, `--ms-limit`, `--tr-limit` options and
  workflow inputs, default 0); the parser also accepts the oracle's
  `single-session-preference` rows without scoring them. The first
  authoritative runner run (53312845399, `deepseek-chat`) reads LongMemEval
  83/120 = 69.2% (single-session-user 17/20, single-session-assistant 20/20,
  multi-session 3/20, knowledge-update 16/20, temporal-reasoning 8/20,
  abstention 19/20) and LoCoMo meanF1 0.2676, exact 11/80, abstention 19/20
  over 685 requests / 308,785 tokens; evidence is recorded in
  `benchmarks/evidence/memory-qa-five-categories-deepseek-20270102.json`.
  The registry reports 70 entries and 8 protocols.
- Trailing-slash trimming in `packages/browser/src/model-downloader.ts` and
  `packages/runtime/src/skills/skill2skills.ts` uses a bounded index loop
  instead of `/\/+$/`, clearing the two open CodeQL `js/polynomial-redos`
  alerts (66 and 67).

## Round 346 — Container provider isolation fix, E2E task coverage and acceptance audit

- `packages/runtime/src/sandbox/container-provider.ts` now nests mounts and
  isolation fields under Docker's `HostConfig` and sets `NetworkMode: 'none'`.
  Passing `Binds`, `ReadonlyRootfs`, `CapDrop`, `SecurityOpt` and
  `NetworkDisabled` at the top level was silently ignored by dockerode, so a
  real container run had no environment mount, a writable root filesystem,
  all capabilities and networking enabled. `ContainerHostConfig` is exported
  and the fake-engine assertions were updated.
- `packages/node/src/env-store.ts` no longer strips execute bits when sealing
  an environment (`0444` -> executable files stay `0555`, and `setWritable`
  restores `0755`); the container provider chmods its per-run scratch
  directory to `0777` so a capability-dropped root process can write when the
  host user is non-root.
- `examples/host/test/sandbox-environment-e2e.test.ts` runs the container
  provider against real Docker with a pinned Alpine digest and
  `pullPolicy: 'never'`; it asserts the read-only `/operon/env` mount, the
  read-only root filesystem, dropped capabilities, no network interface,
  scratch write plus cleanup, and the skill-digest mismatch refusal. The
  environment directory is sealed `0555` rather than created by the env
  store; a materialized venv inside the container remains unverified.
- `benchmarks/E2E-REGISTRY.json` grows to 65 entries and adds explicit
  `tasks` mappings covering T1-T15; `scripts/audit-e2e-registry.mjs` fails if
  any task has no registered entry and CI now runs the audit. The mislabeled
  `l1.engines.vision` row now points at the runtime visual suite.
- `packages/node/test/http-session.test.ts` is split into seven cases to meet
  the plan's section 6.1 reference count.
- `docs/contracts.md` Round 346 note documents the nested `HostConfig`
  contract, the `ContainerHostConfig` export, executable-preserving
  environment sealing and the `tasks` field on registry entries;
  `docs/verification.md` Round 346 records the audit findings, the G1-G21 gap
  receipt, and the still-open section 6.3 authoritative protocol gaps. The
  `model-release` workflow was dispatched on GitHub for a dry run (run
  `53304188746`): the `check` job verified the descriptor and the release
  plan while the `release` job was skipped as designed; the file-releasing
  path is still unverified.

## Round 345 — Plan DoD reconciliation: perception boundary tests

- `packages/specs/test/perception.test.ts` gains a boundary test: visibility
  `partial`/`hidden` with empty text, zeroed signals and a tick change each
  bind the canonical digest, and a re-normalized envelope with that digest is
  stable.
- `packages/browser/test/perception.test.ts` gains two tests: a control-only
  change emits an envelope while a visibility-only change is suppressed, and
  a `null` previous snapshot is the initial observation.
- `docs/verification.md` Round 345 records the T1-T15 DoD audit (test-file
  equivalents for the three renamed suites, protocol evidence files) and the
  resulting 8/8 case counts for both perception files.

## Round 344 — Resilient Microsoft Edge installation in CI

- `.github/workflows/ci.yml` enables `pipefail` and retries the Microsoft key
  fetch (`curl --retry 8 --retry-all-errors --retry-delay 5`) and refuses an
  empty keyring before adding the Edge apt source; the unretried fetch hit
  HTTP 429 and broke the packages job at `apt-get update` with
  `NO_PUBKEY EB3E94ADBE1229CF`.

## Round 343 — Coverage gate failure diagnostics

- `scripts/coverage.mjs` now writes the failing TAP tail (last 400 lines),
  the runner stderr tail and the exit status or signal synchronously with
  `writeSync` before exiting; the previous buffered `process.stderr.write`
  followed by `process.exit` dropped the end of the output (only ~1,800 TAP
  lines reached the CI log) and hid the failing test.
- `docs/verification.md` Round 343 records the CI run 53292404909 coverage
  failure diagnosis and the local pass (458 files, every dimension >= 95%).

## Round 342 — Protocol evidence result files and the registry evidence gate

- `benchmarks/evidence/{proactive-window-decisions,resource2skill-gates,skill2skills-lint-and-edit,session-memory-adapters,model-release-dry-run}-20270102.json`
  record the deterministic `--run --out` result (`operon.bench.protocol/1`,
  `status: passed`, metrics and rows) of every registered local protocol.
- `benchmarks/E2E-REGISTRY.json` protocols now carry `evidence` alongside
  `{ id, protocol, script, needsNetwork, cases }`.
- `scripts/audit-e2e-registry.mjs` verifies each evidence file exists, parses
  as JSON, and matches the protocol schema, name, passed status and registry
  case count inside `npm run check`.
- Docs: `docs/contracts.md` Round 342 note, `docs/architecture.md`,
  `docs/user-guide.md`, `docs/verification.md` and this changelog.

## Round 341 — E2E registry, benchmark protocol scripts and host wiring examples

- `benchmarks/E2E-REGISTRY.json` (`operon.e2e.registry/1`) registers 32
  layered entries (L0 contracts through L7 protocols) covering ten required
  features plus eight layers, and five deterministic benchmark protocols.
- `benchmarks/{proactive,resource2skill,skill2skills,session-memory,model-release}/run.mjs`
  support `--list` (closed case table), `--run` (deterministic protocol over
  product dist APIs with metrics and `--out`) and `--llm` (reports
  `skipped: needs-network` with exit code 3 when `DEEPSEEK_API_KEY` is absent).
- `scripts/audit-e2e-registry.mjs` validates the registry schema, unique ids,
  required feature and layer coverage, entry file existence, non-empty
  assertions/datasets/gates, protocol `--list` agreement and deterministic
  `--run` pass; `npm run check` now runs it after `audit-contracts`.
- `examples/host/src`: `createVisionHost`, `createSkillsPlaneHost` and
  `createSessionHost` show custom VLM injection, skills plane construction
  with a default wiki and scripted two-turn sessions; covered by
  `examples/host/test/proactive-host-e2e.test.ts` (3 cases).
- Docs: `docs/contracts.md` Round 341 note, `docs/host-integration.md`,
  `docs/user-guide.md`, `docs/verification.md` and this changelog.

## Round 340 — Content-addressed skill environments on the node plane

- `node`: `skills-plane.ts` adds `materializeEnvironment`, `verifyEnvironment`
  and `gcEnvironments` backed by the host `EnvironmentStore`, a `skillsRoot`
  realpath containment guard (`skillDir is outside skillsRoot`), a
  location-independent skill content digest, and `OPERON_ENV_ROOT` /
  `OPERON_SKILLS_ROOT` / `OPERON_PKG_*` parsing with `E_NODE_CONFIG` on
  invalid values. `NODE_SKILLS_PLANE_DEFAULTS` and `NODE_SKILLS_ENV` gain
  the package policy keys; a missing environment reports `E_NODE_CONFIG`
  with `OPERON_ENV_ROOT is required for environment operations`.
- `node/http.ts`: `NODE_SKILLS_PATHS` adds the three environment routes
  (`/node/skills/environments:materialize`, `:verify`, `:gc`),
  `NODE_HTTP_ROUTES` grows 19 → 22, and `E_NODE_CONFIG` maps to 501.
- `bin/operon-node`: `skills-env-materialize`, `skills-env-verify` and
  `skills-env-gc` job operations (12 → 15), wired through `--serve`.
- `node/index.ts`: exports `PACKAGE_ADAPTERS`, `PackageAdapterId` and the
  `NodeSkillsEnvironment` type; `scripts/check-imports.mjs` registers the
  environment store exports.
- Tests: `packages/node/test/skills-env-http.test.ts` (7 cases) plus updated
  route tables and defaults assertions; total suite and coverage recorded in
  `docs/verification.md`.

## Round 339 — Node skills plane, skills HTTP routes and job operations

- `node`: `skills-plane.ts` exports `NODE_SKILLS_PLANE_DEFAULTS`,
  `NODE_SKILLS_ENV`, `createNodeSkillsPlane` and
  `createNodeSkillsPlaneFromEnv` over the Resource2Skill/Skill2Skills
  assemblies and runtime skill tools, with closed option validation, injected
  provider seams, default approval/lift propagation for document imports,
  deterministic offline behaviour and a closed `E_NODE_SKILLS_*` failure
  vocabulary.
- `node/http.ts`: `NODE_SKILLS_PATHS`, eight new routes (resources import,
  validate, optimize, extend, document import, wiki search, vision annotate,
  model select), unified `{ ok, result }` envelopes, 400/405/501/502 mapping
  and 19 total `NODE_HTTP_ROUTES`.
- `bin/operon-node`: eight skills/vision/model job operations and `--serve`
  plane assembly from `OPERON_MODEL_*` / `OPERON_SKILLS_*` with exit 2 on
  half configuration.
- `docs/operon.openapi.yaml`: documents all eight node routes; the contract
  audit now accepts colon-containing OpenAPI path keys. `scripts/check-imports.mjs`
  registers the new node exports.
- `specs`/`runtime`/`browser`: no source change; skills surfaces reuse the
  existing resource, skill2skills, vision and model-selection contracts.

## 0.1.0 — unreleased

### Release readiness

- Eight public packages (`@agentix-e/operon-specs`, `-runtime`, `-browser`,
  `-node`, `-cluster`, `-federation`, `-playground`, `-otel`) ship ESM with
  type declarations, an English README, MIT license and a `dist`-only file
  whitelist; `scripts/check-packages.mjs` audits their metadata and packed
  tarball contents, and `scripts/check-install.mjs` imports every export target
  from those tarballs under plain Node resolution.
- The browser axis exposes the in-tab agent runtime (`@agentix-e/operon-browser`)
  with dual-end memory, delegation to the gateway authority and a reference
  host page, plus optional CDP and W3C WebDriver page control on
  `@agentix-e/operon-browser/page-control`.

### Runtime and hosts

- `specs`: closed vocabularies and deterministic validators shared by every
  package (contracts, access projection, memory tickets, observability, ask,
  review, AG-UI events).
- `runtime`: agent loop, workflow, skills, sandbox providers (JIT, Docker,
  gVisor), gateway projection, HTTP/SSE streaming, rate-limited provider
  retries and injection ports for identity, memory, OaK and LLM providers.
- `runtime` workflow process isolation: `createProcessRuntime({ envPolicy })` keeps
  the host environment out of Open Workflow `shell` and `script` children (default
  allow-list `PATH`, `LANG`, `TZ`, plus the workflow's declared `environment`), gives
  every call a private scratch `HOME` / `TMPDIR` that is removed on every exit path,
  refuses a child that cannot start with `E_WORKFLOW_OWS_RUNTIME` naming the
  executable, and requires a read-only marker for container bind mounts of protected
  host paths.
- `runtime` agent surfaces: AskUser v1.1 adds the derived `Other` row and
  `freeText` answers with the eight-code refusal order, the optional metadata
  carrier (`E_ASK_METADATA_INVALID`) and a shared HITL `ask` bridge
  (`buildAskTask` / `askDecisionValidator` / `askTaskView`) whose read and
  validate paths re-check a stored envelope and fail closed on a malformed one;
  the tool loop adds the action-claim audit with an opt-in bounded corrective
  nudge, the tool value ledger diagnostics, and a profile-agnostic tool-choice
  policy, all pure and provider-free.
- `node`, `cluster`, `federation`: independent host assemblies over
  `@agentix-e/db-node`, `@agentix-e/db-cluster` and `@agentix-e/db-federation`
  3.3.0 (durable journal, mTLS cluster with fencing, multi-cluster mirror reads
  and epoch-fenced promotion).
- `node`/`specs` package plane and environments: declared skill dependencies are
  planned as argv-only commands (twelve adapters: npm, pnpm, yarn, bun, pip, uv,
  poetry, pipenv, pdm, pipx, conda, mamba; eleven declaration sources) with no
  shell, no `uv run`, no `pip --target` and no `--no-build-isolation`, and a
  strict plane refuses a missing, conflicting, drifted, unpinned, PnP, editable,
  denied-channel or multi-Python lock with one of twelve `PACKAGE_ERRORS` codes.
  Installs land in a content-addressed, read-only environment keyed by
  `computeEnvironmentKey` (`operon.env.manifest/1`): staging under `<root>/.tmp`,
  an `O_EXCL` `<key>.lock` (`E_NODE_ENV_BUSY`), contents sealed before the
  atomic `rename` and the published root sealed to `0555` after it, a per-file
  `verify` over digests, sizes and symlink targets (`E_NODE_ENV_TAMPERED`),
  `list`/`gc`, and a resolver that exposes only allow-listed `pathEntries` with
  `PYTHONNOUSERSITE`/`PYTHONDONTWRITEBYTECODE`/`VIRTUAL_ENV`/`CONDA_PREFIX`.
  `createPackagePlane` requires an environment store (or `OPERON_ENV_ROOT` on the
  import path; `E_NODE_CONFIG` when absent) and reports a resolver `binding`;
  the SBOM is built from installed metadata (`sbomFromEnvironment`: node
  `node_modules`, pip `--report`, conda-meta).
- `runtime` request-bound sandbox environments: `SandboxRunRequest` adds the
  twelfth field `environment: { key }` (key-only, 64 lowercase hex), the
  host-injected `EnvironmentResolver` port resolves it into a closed binding
  (`E_SANDBOX_ENV_MISSING` / `E_SANDBOX_ENV_MISMATCH` / `E_SANDBOX_ENV_INVALID`,
  never a host environment fallback), `buildEnvVars` composes an ordered `PATH`
  plus per-run `HOME`/`TMPDIR` and allow-listed variables only, and
  `assertExecutableInside` refuses executables outside the environment root or
  fixed system directories (`E_SANDBOX_ENV_EXEC_OUTSIDE`). Providers declare
  `describe()` (`filesystem`, `envBinding`, `network`); the gateway refuses a
  bound request on any provider that is not `rootfs` with `envBinding`
  (`E_SANDBOX_ENV_UNSUPPORTED`). `createContainerSandboxProvider` is the
  reference rootfs provider (read-only environment mount at `/operon/env`,
  read-only root filesystem, `CapDrop: ['ALL']`, `no-new-privileges`, no
  network, per-run scratch at `/work`, python-image selection by runtime
  version, multiplexed log decoding, `E_SANDBOX_ENGINE_UNAVAILABLE`). A `run`
  effect's `environmentKey` fills the request field and malformed keys are
  refused before any port call.
- `playground`: dependency-free browser client for the four entries, session
  stream, AG-UI model, accessible render tree, review drafts, observability and
  the `agent.ask` panel, with an external example DOM shell. The shell's Import
  section drives the import entry against the example host's Resource2Skill
  surface (`createResourceIngestHost`: resource list, `ingest` and wiki lookup)
  and renders extractor progress, every quality gate and the wiki nodes. The
  Learn section drives the learn entry against the example host's SkillLens
  surface (`createSkillLearnHost`: run history, candidate induction and
  review-token registration) and shows per-step support, the hold-out
  comparison and refusals, keeping approval closed until the review token is
  typed. The Improve section drives the improve entry against the example
  host's reflection surface (`createSkillImproveHost`: failure runs, bounded
  edit proposals and trial evaluation) and shows the edit steps, each trial's
  baseline and candidate, the accepted or rejected verdict, the lift and the
  rejection count that suppresses a repeated direction. The Build section
  drives the build entry against the example host's conversational build
  surface (`createBuildSurfaceHost`: goal to planned run, steps, diagnostics,
  frozen definition, lineage, replan, trigger, export, rollback and plan
  diff) and enables replan, trigger, export, rollback and the diff comparison
  only for the actions the entry's phase allows; a frozen run exports its
  definition and an unmet run rolls back to a generation the lineage recorded. The shell's stylesheet
  is a token set with light and dark schemes, a visible focus ring and no
  colour-only state.
- `otel`: OpenTelemetry-compatible projection helpers, opt-in and zero-cost
  when unused.

- `playground`/example host: an audit/replay surface — `createAuditSurfaceHost`
  (`GET /audit/trails`, `GET /audit/trails/<runId>` over the five-key envelope,
  importing every trail through `importWorkflowAudit` and serving a tampered trail
  with the verifier's `{ ok: false, seq, reason }`), the public `createAuditEntry`
  client (`listTrails`, `loadTrail`; closed trace status vocabulary) and the shell
  Audit panel with First/Previous/Next/Last replay of the selected event.
- `benchmarks/bfcl`: `@multi_turn_discipline_fields` prompt preset (discipline plus
  direct-read and field-ownership rules), pinned in `benchmarks/runner-config.json`;
  measured at 42/50 on the `multi_turn_base` slice against the recorded 41/50 control
  (net +1, p = 1.0) and therefore not adopted into the recommended configuration.
- `node`/`runtime`: the TLS listener options (`tls: { key, cert, ca? }`) and the
  CORS allowlist compose; tests now cover the separate-origin deployment over
  mutual TLS on both the gateway and the node listener (granted preflight,
  allowed/unnamed/refused origin, missing client certificate, TLS without a
  policy), and the user guide documents the `--tls-*` flags beside the CORS
  allowlist.
- `benchmarks/bfcl`: `@multi_turn_discipline_state` prompt preset (no
  unrequested compensating action; satisfy only the precondition a refusal
  names), pinned by content hash and measured at 41/50 on `multi_turn_base`
  against the recorded 41/50 control (net 0, p = 1.0), not adopted; a
  `deepseek-reasoner` binding diagnostic on 25 `multi_turn_base` items scored
  18/25 against the recorded 18/25 with no reasoning tokens reported by the
  provider.
- `playground`/example host: a task-run surface — `createTaskRunSurfaceHost`
  (`GET /task-runs`, `POST /task-runs` by task, `GET /task-runs/<runId>` over
  the five-key envelope, validating every run once at construction and closing
  the outcome rule per status), the public `createTaskRunEntry` client
  (`listRuns`, `submitTask`, `loadRun`; closed status vocabulary, increasing
  step indexes, outcome rule) and the shell Task runs panel that submits a task
  and renders the steps, the answer or the error and the usage counters.
- example host: every surface handler (`task-run`, `audit`, `build`, `skill-improve`,
  `skill-learn`, `resource-ingest`) reads its route path through a shared
  `requestPath` guard, so a malformed `path` (number, object, array) or method is
  answered with the surface's typed `E_HOST_INPUT` refusal instead of throwing an
  untyped `TypeError`; a non-object `query` on the build surface is ignored.
- `playground`/example host: the task-run panel's **Refresh run** button reloads
  the loaded run by `runId` through `loadRun` (disabled before any run exists
  and while a request is in flight), so a running task's status, steps,
  outcome and usage counters advance without resubmitting the task; a refused
  reload shows `Refresh refused: <code>` in the status line with the host's
  name and keeps the last rendered run.
- `specs`: perception, proactive and session contracts — `operon.perception/1`,
  `operon.proactive.request/1`, `operon.proactive.decision/1` and
  `operon.session.turn/1` with frozen vocabularies, limit tables, URL credential
  scrubbing, credential-shaped sessionId refusal, injected canonical hashes and
  deep-frozen normalizers.
- `runtime`: `createProactiveController` (switch offline by default, spoken
  ledger, visibility/confidence gate, `open loop:` lexical grounding prefilter,
  optional injected gate, local/remote recall counts that fail closed to zero)
  and `createSessionLedger` (digest-chained per-session turns with increasing
  ordinals, cap eviction, `beforeTurn` recall context, deterministic write-behind
  `flush` with stop-on-failure).
- `browser`: driver-free perception — `dhash`/`hammingDistance`,
  `captureSnapshot`, `diffSnapshots`, `buildEnvelope` — and optional proactive
  and session wiring on `createBrowserAgentRuntime` (`perceive`, `consult`,
  session context merged into `recall`/`propose`).

## Round 338 — Model descriptors, verified downloads, same-origin proxy, models CLI and release workflow

- `specs`: `operon.model.descriptor/1` (`MODEL_DESCRIPTOR_SCHEMA`,
  `MODEL_DESCRIPTOR_LIMITS`, `MODEL_RUNTIME_BROWSER_BACKENDS`,
  `MODEL_NODE_EXECUTION_PROVIDERS`, `normalizeModelDescriptor`) and six
  `E_BROWSER_MODEL_*` codes in `BROWSER_ERRORS`.
- `browser`: isomorphic `model-downloader.ts` with streamed, SHA-256 verified
  downloads from ordered sources, zero-request warm caches, retries and
  timeout bounds, batch cache cleanup, in-memory `extractZipArchive` with
  traversal/size guards, `restoreArchive`, single-call `createModelLoader`,
  and `createBrowserVision` wiring for injected or declarative model sources.
- `node`: root-confined atomic `createFileModelCache`, descriptor loader and
  offline `verifyModelCache`; `createModelProxy` plus `GET /node/models/<sha>`
  with sha whitelist, immutable headers, ETag/304 and server-side Bearer
  credentials; `operon-node models list|verify|setup`; `--serve` mounts the
  proxy from `OPERON_MODELS_DIR`.
- `models/` and releases: two pinned Florence-2 descriptors (int8 and fp16)
  with real digests from `onnx-community/Florence-2-base-ft`,
  `scripts/publish-model-release.mjs` (dry-run, archive verification,
  download, `gh release create` with immutable and `rolling-` tag rules) and
  `.github/workflows/model-release.yml`.

- `runtime`: `toArazzo` normalizes omitted optional step inputs and outputs,
  and `validateAskEnvelope` rejects malformed `actorScope` values, closing
  two input-surface fuzz findings with regression tests.

### Verification

- `npm run check` runs 5,944 tests (5,941 pass, 3 skipped) and the coverage
  gate holds 95% on all four dimensions across 454 source files; zero LLM
  calls.

## Round 337 — Resource2Skill pre-stages, API2Skill and the distill provider

- `specs`: `operon.skill.distill/1` and `operon.resource2skill.wiki/1` with
  closed resource, evidence, gate, kind and verification vocabularies,
  `RESOURCE2SKILL_ERRORS`/`SKILL_ACCEPT_ERRORS`, `SKILL_DISTILL_LIMITS` and the
  `normalizeSkillDistillCandidate` single validation door.
- `runtime` (`skills` namespace): deterministic evidence extraction for five
  resource kinds (`extractResourceEvidence`, `sampleKeyframes`), the distill
  provider registry and deterministic provider, the four-stage pipeline
  (`createResource2Skill`, `RESOURCE2SKILL_STAGES`), the five ordered acceptance
  gates with wiki deduplication (`evaluateResourceAcceptance`,
  `candidateDedupDigest`) and multi-modal wiki packaging
  (`buildResourceWikiPackage`).
- `node`: `createOpenAICompatibleDistillProvider` over chat completions with
  redaction and one timeout bound, and `createResource2SkillImport` composing
  `RESOURCE2SKILL_IMPORT_STAGES` (13 stages), temporary materialization,
  cleanup, opt-in model selection and opt-in online acquisition.
- `examples/host`: `createDemoResource2Skill` wires the deterministic or
  OpenAI-compatible distill provider from `OPERON_MODEL_*` and exposes an
  optional `fetchImpl` seam for host tests.

### Verification

- `npm run check` runs 5,906 tests (5,903 pass, 3 skipped) and the coverage
  gate holds 95% on all four dimensions across 450 source files; zero LLM
  calls.

## Round 336 — Playground session entry, host session surface and shell panel

- `playground`: Entry 7 `createSessionEntry({ transport, sessionId })` over
  `/sessions/turns`, `/sessions/summary` and `/sessions/recall` with
  `SESSION_ENTRY_PATHS`, closed option keys (`E_PLAYGROUND_CONFIG`),
  `sessionIdProblem` validation (`E_PLAYGROUND_SESSION`) and strict per-call
  input and reply validation (`E_PLAYGROUND_ENTRY`). Every call names its
  session explicitly in the body or query — never derived from the opaque
  transport handle — and `select` clears cached turns/summary/recall.
- `examples/host`: `createSessionSurfaceHost({ memory? })` and
  `SESSION_SURFACE_PATHS` project one runtime `createSessionLedger` and one
  node `createNodeSessionHost` onto the five-key envelope, mapping malformed
  requests and `E_NODE_SESSION_INPUT` to `E_HOST_INPUT`, node failures to
  `E_HOST_SESSION_FAILED`, a recall without a memory host to
  `E_HOST_SESSION_UNWIRED` (after validating the request shape) and unknown
  routes to 404 `E_HOST_INPUT`.
- `examples/shell`: `createSessionPanel` loads the advertised default session,
  renders the ordinal summary and turns, appends turns, recalls memory before
  the next turn and switches sessions by explicit id; the panel mounts only
  when `<meta name="operon-sessions">` is non-empty.
- `playground` test harness: `/sessions/*` proxy routes, async entry replies
  and meta placeholder replacement for real Chromium shell tests.

### Verification

- `npm run check` runs 5,820 tests (5,817 pass, 3 skipped) and the coverage
  gate holds 95% on all four dimensions across 443 source files; zero LLM
  calls.

## Round 335 — Skill2Skills document and code tools

- `specs`: `operon.skill.rewrite/1` with closed operations
  (`validate`/`fix`/`optimize`/`extend`/`import`), the nineteen
  `SKILL_DOC_DIAGNOSTICS` codes, `SKILL_REWRITE_ERRORS` and
  `SKILL_REWRITE_LIMITS`, plus `normalizeSkillRewritePlan` and
  `normalizeSkillRewriteResult` (rename, empty/overlong text and unsafe,
  duplicate or overlong paths refused; results deep-frozen).
- `runtime`: `validateSkillDocument`, idempotent `fixSkillDocumentSync`,
  `optimizeSkillDocumentSync`, `optimizeSkillDocument`, `extendSkillDocument`,
  `planSkillExtension`, `applySkillExtension`, `optimizeSkillFromTraces`,
  `createDeterministicSkillRewriter` and
  `createOpenAICompatibleSkillRewriter` (`temperature: 0`, JSON-only replies,
  truncation refusal, redacted errors, string or resolver API key). Rewrites
  are re-validated and compared by diagnostic code set against a baseline
  recomputed in the same file context when files are introduced.
- `node`: `createVmCodeCheck()` (`node:vm` compile-only JavaScript,
  `JSON.parse` for JSON), `SKILL2SKILLS_IMPORT_STAGES` and
  `createSkill2Skills({ wiki, rewriter?, codeCheck?, author?, dispatcher?,
  modelSelector?, rewriteModels? })` with `validate`, `fix`, `optimizeSync`,
  `optimize`, `extend`, `importDocument` (validate, materialize, run the nine
  baseline stages, clean up, no wiki write on refusal) and
  `optimizeFromTraces`; a model selection binding is recorded only when a
  rewrite actually ran.
- `examples/host`: `createDemoSkill2Skills` over a demo wiki, deterministic by
  default and OpenAI-compatible when the three `OPERON_MODEL_*` variables are
  present.

### Verification

- `npm run check` runs 5,807 tests (5,804 pass, 3 skipped) and the coverage
  gate holds 95% on all four dimensions across 441 source files; zero LLM
  calls.

## Round 334 — node proactive authority and session surface

- `node`: `createNodeProactiveAuthority` commits one closed decision per `opId`
  to the journal (receipt position is the monotonic authority, optional
  `expectedAuthority` is a compare-and-swap append, one in-flight promise per
  `opId` plus a bounded replay cache, `local-prefilter` and `remote-recall`
  branches with ticket-degraded and `E_REMOTE_DENIED` outcomes),
  `markSpoken` records a unique spoken entry, and `createNodeSessionHost`
  appends turns through the shared ledger and sends the closed
  `SessionContext` (`beforeTurn` at the next ordinal) on memory recall.
- `node` HTTP: `POST /node/proactive/consult`, `POST /node/proactive/spoken`,
  `POST /node/session/turn`, `POST /node/session/recall` and
  `GET /node/session/summary` (route table eleven entries, documented in
  `docs/operon.openapi.yaml`) with closed option checks and
  `E_NODE_PROACTIVE_*` / `E_NODE_SESSION_*` refusals.
- `examples/host`: `createDemoSkillSteward` wiring proof over a demo wiki and
  dispatcher.

### Verification

- `npm run check` runs 5,763 tests (5,760 pass, 3 skipped) and the coverage
  gate holds 95% on all four dimensions across 438 source files; zero LLM
  calls.

## Round 332 — vision text providers and dynamic model selection

- `specs`: `operon.vision.text/1`, `operon.vision.annotation/1` and
  `operon.model.select/1` with frozen capability/limit/error vocabularies,
  `normalizeVisionAnnotation` (`invalid-annotation:<path>`), `normalizeVisionInput`
  (image or 1..64 frames with copied bytes), `normalizeVisionRequest`,
  `normalizeModelSelectionRequest` and `normalizeModelSelectionPlan` with
  deep-frozen outputs and closed error details.
- `runtime`: shared vision provider registry and Florence-2 adapter
  (`createVisionProviderRegistry`, `createFlorence2VisionProvider`, closed
  `ready`/`absent`/`degraded` outcomes), visual frame resource construction
  (`visualResourceFromFrames`, `frameText`, `visualText`) and dynamic model
  selection (`createModelSelector`, `selectModelHeuristically`,
  `selectModelBinding`, `resourceSelectionFeatures` with hard constraints,
  deterministic score, cache and fallback labels).
- `browser`: `createBrowserVision`/`resolveVisionSwitch`/`OPERON_VISION` with
  zero calls when disabled, `createBrowserAgentRuntime({ vision })` and
  `annotateImage`, plus re-exports of the shared vision provider surface; no
  dependency added and no ONNX/transformers import.
- `node`: `createOpenAICompatibleVisionProvider` (OpenAI-compatible image
  annotations, key redaction, timeout/truncation refusal),
  `createNodeVisionRegistry`, `createOpenAICompatibleModelAdvisor`
  (`temperature: 0`, JSON-only replies) and `createNodeModelSelector`.
- `examples/host`: `describeVisualFrames`, `createDemoModelRouter` and
  `createDemoVisionHost` wiring proof.
- `runtime` `skills` proactive steward: `createProactiveSkillSteward`
  (`consider` / `reviewTraces` / `reviewHealth` / `recordOutcome` / `census` /
  `status` / `setEnabled`, disabled by default with zero dispatcher, trace or
  health calls), `resolveProactiveSkillsSwitch` reading `OPERON_PROACTIVE_SKILLS`;
  `examples/host` exports `createDemoSkillSteward` over a demo wiki and
  dispatcher.

### Verification

- `npm run check` covers the unit, contract, wiring, capability and seeded
  input-surface fuzz gates (six generators: Open Workflow, Arazzo, random
  strings/JSON, API-skill catalog and runtime, AskUser/HITL/action-claim); the
  user-story E2E suite runs more than 2,500 cases across dedicated files in
  `examples/host/test`, including the table-driven matrix suite, and the
  benchmark harnesses live only under `benchmarks/`. The workspace's own gate
  runs 5,763 tests (5,760 pass, 3 skipped) and the coverage gate holds 95% on
  all four dimensions across 438 source files.
