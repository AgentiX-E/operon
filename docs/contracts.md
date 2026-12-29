# Cross-feature contracts and composition

This document states how the features of Operon connect: the closed contracts each engine exposes, which layer owns each connection, and how the agent and the workflow engine agree at runtime. Package and directory inventory is in [`architecture.md`](architecture.md); user-level behavior is in [`user-guide.md`](user-guide.md); reproduction commands are in [`verification.md`](verification.md).

## 1. Layers and ownership

| Layer | Location | May import | Owns |
|---|---|---|---|
| Contracts | `packages/specs` | nothing | closed vocabularies, port interfaces, pure helpers, error-code constants |
| Engines | `packages/runtime/src/{oak,agent,skills,workflow,sandbox,gateway}` | `specs`, their own directory | one capability each; engines never import each other |
| Composition | `packages/runtime/src/compose` | the six engines, `specs` | the only module allowed to cross engine boundaries: `createOperonRuntime`, plan projections, port adapters |
| Hosts | `packages/{browser,node,cluster,federation}` and application hosts such as `examples/host` | `runtime`, `specs`, their own declared host dependencies | durable storage, HTTP/TLS listeners, host-side memory and OAK adapters, delegation endpoints |
| Benchmarks | `benchmarks/*` | product packages and their own harness | measurement only; never imported by `packages/*` |

Two invariants keep this honest and are enforced by `scripts/check-imports.mjs` and `scripts/audit-wiring.mjs`: an engine directory has no import edge to another engine directory, and `compose` is the only runtime module with edges to the engines (it consumes exactly `agent`, `skills`, `sandbox` and `workflow`). A host is not a composition root: hosts never construct the engines themselves — they pass an environment to `createOperonRuntime`.

## 2. Closed port contracts

Every cross-feature call goes through one of these interfaces. Rich engine surfaces stay inside their engine; the composition layer adapts them to the narrow port the consumer was written against.

| Port | Defined in | Shape | Produced by | Consumed by |
|---|---|---|---|---|
| `IWorkflowClient` | `specs` | `start(def, input, opts)`, `signal(runId, event)`, `inspect(runId)` — all async | `compose` via `toAsyncWorkflowClient(createWorkflowClient(...))` | `agent` (`createAgent({ workflow })`) |
| `SandboxProvider` | `specs` | `run(request)` over the closed eleven-field `SandboxRunRequest` returning the byte-shaped `SandboxRunResult` | `compose` via `createSandboxPort` over the `sandbox` gateway | `agent`, host tool execution |
| `SkillIndex` | `specs` | `retrieve(query, opts?)` returning `SkillEntry[]` (`id`, `path`, `steps`) | `compose` via `createSkillIndexPort` over the `skills` `SkillWiki` | `agent` |
| `BehaviorLog` | `specs` | append-only history: `append`, `read`, `head`, `verify` | `agent` package | `agent` (replanning reads it) |
| `MemoryPort` | `specs` | `remember(entry)`, `recall(query)` | host implementation injected into the environment | `agent` through `createAgent` |
| `OakKernelPort` | `specs` (`operon.oak.port/1`) | `contract`, `list()`, `execute(name, input, options?)` | host adapter (for example a host's cortex adapter) injected into the environment | `agent` and `skills` |
| `StoragePort` | `specs` | nine methods: `append`, `read`, `position`, `fold`, `checkpoint`, `fence`, `mirror`, `view`, `promote` | `node` (`createNodeStorage`), `cluster`, `federation`, or a `db-stack` backed host store | host lifecycle, delegation authority, workflow host state |
| `AgentDelegate` | host packages | one `delegate(request, sessionId)` per node / cluster / federation host | host package | gateway, browser runtime, other hosts |

Port shapes are closed: unknown fields are refused at the boundary with a named code instead of being ignored. The composition adapter returns the engine result unchanged when the port shape and the engine shape are the same bytes (`SandboxProvider` over the sandbox gateway), and narrows deliberately where they differ (`SkillIndex` expands a wiki hit to the full entry the agent executes).

## 3. Agent ↔ workflow contract

The planner runs inside the `agent` engine and proposes a draft. The workflow engine is the only executor of effects. The contract between them has four parts.

**1. Plan projection.** `planToWorkflowDefinition(draft, overrides?)` first normalizes the draft through the agent's own `planToDefinition`, then projects every step to a named workflow step:

| Agent step kind | Definition step | Open Workflow surface |
|---|---|---|
| `set` | `{ set: bindings }` (`name: value` for scalars) | `{ set: bindings }` |
| `call` (`tool` → `call`, `args` → `with`) | `{ call: { tool, with } }` | `{ call: { ... } }` |
| `run` | `{ run: { shell: { command } } }` | refused (`E_COMPOSE_PLAN_UNSUPPORTED`, `surface: 'ows'`) |
| `wait` | `{ wait: { for: event } }` | refused |
| `emit` | `{ emit: { event: { type } } }` | `{ emit: { ... } }` |
| `listen` | `{ listen: { on: { type } } }` | refused |

`planToOpenWorkflowDocument` emits a closed OWS document (`{ document, do: [{ <name>: body }] }`) only when every step is representable on that surface; any other kind or an unlisted field is refused with `ComposeError` code `E_COMPOSE_PLAN_UNSUPPORTED` carrying `step`, `kind` and `field`. Projection is explicit and partial on purpose: a step is never silently dropped or downgraded.

**2. Execution port.** The workflow engine offers a synchronous local client (`WorkflowClient` with `start`, `signal`, `inspect`, `drive`). `toAsyncWorkflowClient(local)` adapts it to the async `specs.IWorkflowClient`: `start`, `signal` and `inspect` resolve immediately with the same results, and both views share one idempotency table, so a key spent through either view conflicts with `E_WORKFLOW_IDEMPOTENT_CONFLICT` on the other. The agent receives only the async port; `drive` stays with the host and the composition root.

**3. Assembly.** `createOperonRuntime(environment)` constructs, in order:

1. the durable runtime — `createRuntime({ journal, epoch })` (in-memory journal by default, or an injected durable `Journal`);
2. the worker — `createWorker({ runtime, functions?, workerId?, leaseTicks?, epoch? })`;
3. the local workflow client and its async adapter shared with the agent;
4. the sandbox port and the optional skill index port;
5. the agent — `createAgent({ workflow: asyncClient, sandbox, history, skillIndex?, memory?, oak?, limits? })`.

The returned runtime is `{ agent, workflow, sandbox, skills, submitPlan }`. `workflow` exposes `runtime`, `worker`, `client` (the async port), `local` and `drive`. `submitPlan(draft, input?, { start?, drive? })` is the one-step path from a plan to a driven run: project to a definition, `client.start(definition, input, startOptions)`, `workflow.drive(runId, driveOptions)`, and return `{ definition, runId, position, digest, run }`.

**4. Authority and replay.** Every accepted effect is a journaled workflow decision with an `(opId, idempotency key)` pair; replay of the same decision folds instead of re-executing, and the workflow's position and digest are the authority the host delegate records. The agent's history is append-only and separate from the workflow journal: the journal answers "what ran", the behavior log answers "what was tried and how it turned out". Neither is rewritten by the other.

## 4. Composition environment

`OperonEnvironment` is the entire input a host supplies:

| Field | Required | Default | Notes |
|---|---|---|---|
| `sandbox` | yes | — | `{ registry, providerId, declaredTier?, available?, profile? }`; `registry` must expose `get()`; missing or malformed input raises `E_COMPOSE_ENVIRONMENT_INVALID` |
| `journal`, `epoch` | no | in-memory journal, journal epoch | durability and fencing for the workflow runtime |
| `functions`, `workerId`, `leaseTicks`, `nowTick` | no | engine defaults | host function registry and worker knobs |
| `history` | no | fresh `BehaviorLog` | inject a durable log to carry generations across restarts |
| `skills` | no | no skill index | a `SkillWiki` is adapted to `SkillIndex` |
| `memory`, `oak`, `limits` | no | none / engine defaults | host adapters and agent limits passed through |

Composition refuses an invalid environment at construction, before any engine is built; it never falls back to a different provider or tier.

## 5. Hosts, bin contracts and the gateway edge

- **Hosts.** `browser`, `node`, `cluster` and `federation` each own their transport and durability: the `browser` package runs the agent kernel in a tab or worker and optionally drives a CDP page; `node` owns the digest-chained single-node `StoragePort` and HTTP surface; `cluster` adds the replicated control plane and consistency fence; `federation` adds home/mirror sites, references and epoch-fenced promotion. A host also implements the runtime and host side of memory and OAK through its own cortex adapter module; `runtime` never names cortex.
- **Application host.** `examples/host` shows the application side of the boundary: `createRuntimeHost(options)` registers and freezes the sandbox provider registry, maps `sandboxTier` (default `S2`) to both the runtime sandbox environment and the node assembly's admission check, constructs `createOperonRuntime`, and mounts the node server with an agent delegate whose executor (`createRuntimeEffectExecutor`) sends `run` effects to the runtime sandbox port and `tool` effects to a host tool table.
- **Bins.** `agent-worker` accepts `execute: { runtimeModule, environment?, runId? }`, imports a module exporting `createOperonRuntime`, calls it with `environment`, and routes `run` effects to `runtime.sandbox` and `wait`/`listen` inspection to `runtime.workflow.client`. `agent-dispatcher` calls the default-exported `deliver(entry)` of its configured module. `sandbox-gateway` loads a default-exported sandbox provider. `scripts/audit-wiring.mjs` resolves every bin factory back to a product export and fails when one has no owner.
- **Gateway edge.** `gateway` is a projection and transport layer, not an engine participant: it is not imported by `compose`. A host constructs it with injected `views`, `bus`, policy ports and an `agentDelegate` (for example `createRemoteAgentDelegate` over mutual TLS to a node, cluster or federation delegate endpoint) and mounts `createGatewayServer`. This keeps the rule that the gateway never executes agents and never decides policy itself.

## 6. Change rules and verification

- Adding a field to a closed request or a new task kind is a contract change: it needs a named error code for refusals, tests on both the accepting and refusing path, and a matching update to `docs/architecture.md` or this document.
- Dependency direction changes are verified by `node scripts/check-imports.mjs` (boundaries, export surface, browser safety) and `node scripts/audit-wiring.mjs` (package matrix, engine isolation, bin owners, composition consumers, host isolation).
- Behavior contracts are verified by the named cases in `packages/runtime/test/compose/plan.test.ts` and `runtime.test.ts` (all kinds, overrides, OWS refusals, environment validation, `submitPlan`), `packages/runtime/test/workflow/async-client.test.ts` (shared idempotency across views), `packages/runtime/test/agent/*` (kernel, delegation, forks, review), host end-to-end suites in `packages/{node,cluster,federation}/test/*-e2e.test.ts`, and `examples/host/test/runtime-host.test.ts` (real HTTP, real storage files, idempotent replay).

## 7. Replay authority and untrusted web content

- **Delegate replay across restarts.** `createNodeAgentDelegate` owns the durable replay index for `agent.effect:<opId>` records. Before the first execution it reads the journal once (`after: -1`) and answers any committed `opId` from that index with the original `{ value, authority: { position, digest } }`; only an uncommitted key reaches the executor, and the resulting append is still the single authority for the position and digest. A read failure fails closed with `E_NODE_DELEGATE_STORAGE` and never executes the effect, so a restart never repeats a side-effecting `run` or `tool`.
- **Web content risk.** `web_search` output is untrusted data. `assessWebContentRisk` maps text to a deterministic frozen report (`none`/`medium`/`high` with weighted signals and digest), and `reviewWebSearchRisk` reads only the `results` and `pages` text fields of a web_search output, skips the confirmation when no signal fires, and otherwise requires an explicit user `continue`; missing or malformed confirmation fails closed as `stop`. The network hop itself stays behind the egress policy's `ask` channel, so authorization precedes any fetch.
- **Verification mapping.** `packages/node/test/delegate.test.ts` (restart replay, journal index, read failure), `packages/runtime/test/sandbox/content-risk.test.ts` (signal catalogue, levels, extraction, confirmation), and `examples/host/test/user-stories-e2e.test.ts` (all six user stories, run by `.github/workflows/user-stories-e2e.yml`).

## 8. Layered sandbox providers, admission and named degradation

The sandbox engine keeps the closed eleven-field `SandboxRunRequest` and the two-name `SANDBOX_TOOL_NAMES` surface unchanged; new execution capabilities arrive as registered `SandboxProvider` implementations behind the same request.

| Provider id | Tier | Capabilities | Isolation | Notes |
|---|---|---|---|---|
| `just-bash` | `J` | `shell`, `fs` | pure-JS shell with in-memory / read-only overlay filesystems | deterministic execution limits mapped from `limits` (`wallMs` → `maxExecutionTimeMs`), no network unless an explicit allowlist is configured, snapshots the virtual filesystem for `artifacts`/`sbomDigest` |
| `monty` | `M` | `python`, `python-runtime` | crash-isolated Python bytecode VM pool | no host fs, network, env or subprocess; pinned `osPolicy` (epoch datetime, UTC, zero sleep, seeded random) so equal snippets yield equal bytes |

Admission is deterministic: `resolveProviderAdmission` filters registered providers by tier class (`providerTierClass('M') === 'J'`, and `M` sorts before `J`), then by id; production profiles still refuse the `J` class, while development profiles may use it. When `python-runtime` is requested and no `M` provider is admitted (for example Monty is not installed), the gateway refuses with `E_SANDBOX_CAPABILITY_MISSING` carrying `missing: 'python-runtime'`, `reason: 'monty-unavailable'` and `suggestedTier: 'J+D'` instead of crashing at import time. A development fallback writes `checks['degrade.decision']`, `checks['degrade.missing']` and `checks['degrade.suggestedTier']` into the result so degradation is auditable; an unknown selection at construction raises `E_SANDBOX_PROVIDER_UNKNOWN`.

## 9. Skill2Skills normalization, validation and two-stage dispatch

`parseSkillBody` and `validateFrontmatter` implement the Agent Skills specification: required `name` (≤64 lowercase hyphenated, matching the directory name) and `description` (≤1024), optional `license`, `compatibility`, `allowed-tools`, nested `metadata`; frontmatter and fenced code blocks never count as action steps.

`normalizeToGateVocabulary` maps a skill document to the closed gate vocabulary with five named rules — `R-ORDER` (numbered steps precede headings), `R-PARTITION` (fetch → middle → produce), `R-READ` and `R-PRODUCE` (synthesized only from evidence lines in the body, English word-boundary regex plus Chinese keywords), and `R-EVIDENCE` (every synthesized step cites rule, line, token and snippet). A document with no extractable action step is refused with `E_SKILL_NO_STEPS`; when no action rules fire the result is `referenceOnly`.

Skill retrieval is two-stage and never uses the hierarchy as a filter: flat BM25 recall over `candidateK` (50) candidates, then a soft category rerank that multiplies the flat score by `1 + λ * normalizedRouteScore` (`λ = 0.25`, route buckets from `skills/<platform>/<category>/<id>`), sorting by score then path then digest. A wrong or missing route only lowers the prior; it never drops a candidate. The flat and route indexes rebuild only when the wiki gains nodes.

## 10. Node assembly: package plane, supply-chain scan, git tool and merge callbacks

- **Package plane.** Dependencies are declared only through `scripts/requirements.txt` (PEP 508), `scripts/package.json` and PEP 723 `# /// script` blocks; the host resolves them with `python3 -m pip install --no-build-isolation --target ... -r requirements.txt`, `npm install` followed by `npm ls --offline --json --all` (a non-empty `problems` array is a failure even when exit 0), and `uv run --no-project <script>`. `mount()` yields a read-only overlay view of `scripts/` plus the SBOM digest; mounting an unresolved result raises `E_NODE_PACKAGE_RESOLVE`.
- **Supply-chain scan.** Six fixed patterns (`clickfix`, `curl-pipe-shell`, `base64-exec`, `obfuscated-eval`, `credential-harvest`, `external-installer`) scan text files up to 1 MiB while skipping `.git`, `node_modules`, `.operon` and binary content. A hit is recorded in `compatibility.securityScan` with `disposition: 'hitl-review'`; the scan never quarantines, edits or deletes.
- **Git remote contract.** `resolveGitConfig` supports `github`, `github-enterprise`, `gitlab` and `gitlab-ee` (public defaults `github.com` / `gitlab.com`; enterprise requires an explicit host), deriving `apiBaseUrl` (`https://api.github.com`, `https://<host>/api/v3`, `https://<host>/api/v4`), the PR contract (GitHub `POST /repos/<owner>/<repo>/pulls` with `Authorization: Bearer`; GitLab `POST /projects/<urlencoded owner/repo>/merge_requests` with `PRIVATE-TOKEN`) and refusing literal tokens (`ghp_`, `github_pat_`, `glpat-`) as `credentialRef` / `webhookSecretRef`.
- **Minimal git tool.** Eight allowed subcommands (`status`, `rev-parse`, `log`, `switch`, `add`, `commit`, `push`, `fetch`), fifteen forbidden ones, denial of `-c` (except `switch -c`), `--config-env`, `--exec-path`, `--upload-pack`, `--receive-pack`, `--no-verify`/`-n`, force pushes and any push to the main branch. Commits require `skill:<name>:<12hex>`; the environment is rebuilt from six allowlisted keys plus `GIT_CONFIG_COUNT=1` credential-helper injection reading a `0600` credential file, and output is redacted for URL userinfo, auth headers and token shapes (including hyphenated GitLab `glpat-` tokens and `github_pat_`/`gh*_` tokens).
- **Merge callbacks.** `createCallbackBus` verifies GitHub HMAC-SHA256 (`X-Hub-Signature-256`) and GitLab `X-Gitlab-Token` with constant-time comparison, publishes only merged events targeting the main branch, deduplicates by delivery id (a re-delivery is acknowledged with `published: false, duplicate: true`; the same id with a different payload raises `E_NODE_CALLBACK_CONFLICT`), assigns monotonic sequence numbers and HLC keys, exposes resumable SSE frames (`id`, `event`, `data` with `Last-Event-ID`), and applies events idempotently per node; a missing convergence function fails closed with `E_NODE_CALLBACK_UNWIRED`.

Verification: `packages/runtime/test/sandbox/language-providers.test.ts`, `packages/runtime/test/skills/skill-pipeline.test.ts`, `packages/node/test/assembly-package-git.test.ts`, `packages/node/test/assembly-callback.test.ts`, and `scripts/sandbox-capability-matrix.mjs` (canonical evidence in `benchmarks/evidence/sandbox-capability-matrix-20261229.json`, including negative capability probes and a host-CPython oracle comparison).

## 11. Skill import pipeline and PR projection trunk

- **Import pipeline.** `createSkillImport({ wiki, registry?, plane?, dispatcher?, author?, readFiles? })` composes the runtime primitives into nine audited stages — `ingest` → `declare` → `manifest` → `normalize` → `gates` → `review` → `project` → `index` → `evidence` — and stops at the first refusal with that stage's named code (`E_SKILL_NO_STEPS`, `E_SKILL_UNSAFE`/`UNEXECUTABLE`/`INCOMPLETE`/`NO_LIFT`, `E_SKILL_REVIEW_REQUIRED`, `E_SKILL_MANIFEST_INPUT`/`DIGEST`, or `E_NODE_SKILL_IMPORT_INPUT`/`SOURCE`). Nothing is fabricated: an absent holdout stays `E_SKILL_NO_LIFT`; an approval is bound to the review digest and refused for self-review (`E_REVIEW_SELF_REVIEW`); a supply-chain hit is recorded in `compatibility.securityScan` with `disposition: 'hitl-review'` and requires a non-blank human `note` before projection; the projected node uses the canonical namespace `skills/<platform>/<category>/<id>` with `id` derived from the content manifest digest; the `index` stage is diagnostic (retrieval rank of the projected node); the `evidence` stage re-reads the directory and refuses `E_SKILL_MANIFEST_DIGEST` when the manifest no longer reconciles. The result carries per-stage records, digest, manifest digest, review id, frontmatter issues, flagged pattern ids and normalization evidence.
- **PR projection trunk.** `createSkillWorkflow({ remote, git, worktree, resolveToken, submitPr })` implements one collaboration trunk for four profiles (`resource2skill`, `skill2skills`, `skillopt`, `skilllens`): best-effort `fetch origin <main>`, branch creation from `origin/<main>` under the configured `featurePrefix` (existing branch reused), byte-exact package copy into the target path, `skill:<name>:<12hex>` commit, push, provider PR/MR built by `buildPrRequest`. Profiles differ only in write posture: `skilllens` refuses with `E_NODE_SKILL_WORKFLOW_READONLY`, `skillopt` requires a non-empty `audit` array (`E_NODE_SKILL_WORKFLOW_AUDIT`) written to `edit-log.json` in the package, `resource2skill` flags files above 1 MiB as `lfsRequired`. Tokens are resolved at call time, live only inside the request passed to `submitPr`, and never appear in a proposal (headers are not returned; the result carries URL, method and body only). `converge(event)` fetches `origin/<main>` and reports the fetched head digest for the callback bus's three-node convergence.
- **Verification.** `packages/node/test/assembly-skill-import.test.ts` (stage funnel, refusals for every named code, HITL note gate, self-review refusal, manifest drift, seam failures), `packages/node/test/assembly-skill-workflow.test.ts` (real offline repository flow, branch reuse, GitLab contract, LFS/audit profile rules, git/token/PR failure mapping, convergence), and the two CI acceptance scripts `scripts/skill-pipeline-acceptance.mjs` (5000-skill deterministic corpus: funnel, nine four-gate probes, normalization evidence origins, flat vs soft-rerank retrieval with Wilson intervals and exact sign test, saturation curve) and `scripts/git-workflow-acceptance.mjs` (three write profiles plus read-only refusal, merge webhooks, duplicate/conflict/signature/non-merged handling, SSE resume, three-node convergence to one head digest, eight forbidden-command probes, zero token leaks). Evidence: `benchmarks/evidence/skill-pipeline-acceptance-20261229.json` and `benchmarks/evidence/git-workflow-acceptance-20261229.json`.

## 12. Packaging reproducibility and SBOM evidence

- **Pip SBOM.** `createPackagePlane().resolve` runs pip with `--report <tmp>/report.json`; `parsePipReport` turns the report's `install` array into SBOM entries (`name`, `version`, `digest` from `archive_info.hashes.sha256` when the artifact carries one, otherwise a deterministic digest of name and version like npm entries). The report file is additive evidence: a missing or unreadable report never turns a successful install into a failure.
- **Linear PEP 723 parsing.** `parsePep723` scans the inline metadata block linearly (key, `=`, bracket, quote pairing) instead of using lazy-quantifier regular expressions, so untrusted script text cannot trigger polynomial backtracking.
- **Acceptance script.** `scripts/packaging-repro.mjs` (run in CI) installs a local Python package and a local npm package offline through the host plane and reports: same-machine same-lock agreement (two resolves, one digest), fresh-directory agreement, no-lock agreement, honest cross-platform non-exercise on a single runner, cache-missing offline arms for pip and npm (fail closed with `E_NODE_PACKAGE_RESOLVE`), optional uv/PEP 723 arm, SBOM coverage (`localpkg` and `local-dep` present with digests), manifest tamper rejection via `verifySkillManifestFiles`, six-pattern scan regression with a clean benign text, and the full nine-stage import over the fixture. Evidence: `benchmarks/evidence/packaging-repro-20261229.json`.


## 13. Extended user-story end-to-end suite

`examples/host/test/user-stories-extended-e2e.test.ts` completes the user-story E2E verification to **1004 cases** (501 in `user-stories-e2e.test.ts` plus 503 in the extended file; `user-stories-e2e.yml` runs both files). Every case runs against real modules, real temporary directories and real git repositories with zero LLM calls. The 503 extended stories span:

- **Skill import pipeline.** Input validation and source refusals, frontmatter compliance recording across platforms, bilingual normalization to the closed op vocabulary, gate and holdout refusals, approval/self-review refusals, the six supply-chain flag patterns with and without a human note (`compatibility.securityScan` stays `hitl-review`), declaration detection for requirements/package.json/PEP 723, manifest drift and injected-snapshot seams, dispatcher index diagnostics, idempotent re-import, provenance defaults and a platform/category namespace grid.
- **PR projection trunk.** Profile metadata, three write profiles end to end on offline repositories (branch creation, `skill:<name>:<12hex>` commit, push, GitHub/GitLab/enterprise PR contract), LFS threshold boundary, SkillLens read-only refusal, SkillOpt audit requirements, target-path/name validation, token non-disclosure, branch reuse, manifest/commit binding, convergence and git/token/PR failure mapping.
- **Git contracts and tool surface.** Provider-neutral config defaults and hosts, 34 invalid-config refusals, feature-branch assertions, PR request shapes, all 15 forbidden subcommands, argument injection, force push and main-branch push denials, switch/commit-message/add-path validation, credential-file permissions and 0600 enforcement, purified environment, redaction, and real repository read/write lifecycles.
- **Merge-callback bus.** Construction validation, GitHub HMAC and GitLab token verification, publication envelopes, ignored/unmerged/non-main handling, delivery dedupe and payload conflicts, monotonic and backwards-clock HLC keys, SSE frames and cursor parsing, node callback idempotency, unwired/refusing convergence and secret non-disclosure.
- **Host package plane.** PEP 723 parser matrix (including adversarial linear-time input), pip report parsing, npm listing parsing, declaration detection per source, mount/resolve validation and an offline pip cache-miss refusal.
- **Layered sandbox.** Tier classes, provider admission ordering and degradation, admission posture, registry freezing, just-bash shell/limits/mount/network/capability behaviour over overlay filesystems, Monty injected-pool determinism/timeouts/failures, and gateway selection/routing/degraded checks with the closed eleven-field request contract.
- **Cross-feature compositions.** Import-to-PR-to-merge-to-webhook-to-three-node convergence chains across four providers, platform-independent refusal matrices, nested-file scan attribution, review actor and note rules, GitLab base branch and custom prefixes, edit-log shapes, sandbox request validation and frozen-snapshot contracts.

Typecheck: `npx tsc -p examples/host/tsconfig.test.json --noEmit`. Full gate: `npm run check` (3380 tests, 3377 pass, 3 skip, 0 fail) and `npm run coverage` (threshold 95% per dimension).
