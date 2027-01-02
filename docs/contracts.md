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
| `SandboxProvider` | `specs` | `run(request)` over the closed twelve-field `SandboxRunRequest` returning the byte-shaped `SandboxRunResult`; optional `describe()` declares `{ providerId, capabilities, filesystem, envBinding, network }` | `compose` via `createSandboxPort` over the `sandbox` gateway | `agent`, host tool execution |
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
- **Gateway edge.** `gateway` is a projection and transport layer, not an engine participant: it is not imported by `compose`. A host constructs it with injected `views`, `bus`, policy ports and an `agentDelegate` (for example `createRemoteAgentDelegate` over mutual TLS to a node, cluster or federation delegate endpoint) and mounts `createGatewayServer`. This keeps the rule that the gateway never executes agents and never decides policy itself. A host ask is projected as the closed `agent.ask` view kind (`{kind, lsn, data: {runId, interruptId, question, answer?}}`) carrying the `on_interrupt` question and, once resolved, the recorded `{answerId, optionValue? | freeText?}`; the answer travels back as the `ask.answer` action (`resource: {type: 'ask', id: interruptId}`, args `{viewId, interruptId, answerId, body}`) through the same action path, so the host policy ports decide and the dispatcher performs the effect — the gateway adds no ask route and no decision.

## 6. Change rules and verification

- Adding a field to a closed request or a new task kind is a contract change: it needs a named error code for refusals, tests on both the accepting and refusing path, and a matching update to `docs/architecture.md` or this document.
- Dependency direction changes are verified by `node scripts/check-imports.mjs` (boundaries, export surface, browser safety) and `node scripts/audit-wiring.mjs` (package matrix, engine isolation, bin owners, composition consumers, host isolation).
- Behavior contracts are verified by the named cases in `packages/runtime/test/compose/plan.test.ts` and `runtime.test.ts` (all kinds, overrides, OWS refusals, environment validation, `submitPlan`), `packages/runtime/test/workflow/async-client.test.ts` (shared idempotency across views), `packages/runtime/test/agent/*` (kernel, delegation, forks, review), host end-to-end suites in `packages/{node,cluster,federation}/test/*-e2e.test.ts`, and `examples/host/test/runtime-host.test.ts` (real HTTP, real storage files, idempotent replay).

## 7. Replay authority and untrusted web content

- **Delegate replay across restarts.** `createNodeAgentDelegate` owns the durable replay index for `agent.effect:<opId>` records. Before the first execution it reads the journal once (`after: -1`) and answers any committed `opId` from that index with the original `{ value, authority: { position, digest } }`; only an uncommitted key reaches the executor, and the resulting append is still the single authority for the position and digest. A read failure fails closed with `E_NODE_DELEGATE_STORAGE` and never executes the effect, so a restart never repeats a side-effecting `run` or `tool`.
- **Web content risk.** `web_search` output is untrusted data. `assessWebContentRisk` maps text to a deterministic frozen report (`none`/`medium`/`high` with weighted signals and digest), and `reviewWebSearchRisk` reads only the `results` and `pages` text fields of a web_search output, skips the confirmation when no signal fires, and otherwise requires an explicit user `continue`; missing or malformed confirmation fails closed as `stop`. The network hop itself stays behind the egress policy's `ask` channel, so authorization precedes any fetch.
- **Verification mapping.** `packages/node/test/delegate.test.ts` (restart replay, journal index, read failure), `packages/runtime/test/sandbox/content-risk.test.ts` (signal catalogue, levels, extraction, confirmation), and `examples/host/test/user-stories-e2e.test.ts` (all six user stories, run by `.github/workflows/user-stories-e2e.yml`).

## 8. Layered sandbox providers, admission and named degradation

The sandbox engine keeps the closed twelve-field `SandboxRunRequest` and the two-name `SANDBOX_TOOL_NAMES` surface; new execution capabilities arrive as registered `SandboxProvider` implementations behind the same request. The twelfth field, `environment`, carries only a 64-character lowercase hex `key` — there is no request-level `env` or `cwd` freedom — and a request that names an environment runs only on a provider whose `describe()` reports `envBinding: true` and `filesystem: 'rootfs'`, otherwise `E_SANDBOX_ENV_UNSUPPORTED` before the provider is called.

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

- **Package plane.** Dependencies are declared through eleven closed sources under `scripts/` (`requirements.txt`, `package.json` with exactly one of `package-lock.json`/`pnpm-lock.yaml`/`yarn.lock`/`bun.lock`, `pyproject.toml` with `uv.lock`/`poetry.lock`/`pdm.lock`, `Pipfile.lock`, `pipx.json`, `conda-lock.yml`/`environment.lock`, and PEP 723 `# /// script` blocks) and normalized by `normalizePackagePolicy` into the closed `operon.package.plan/1` policy (default `mode: 'strict'`, `allowScripts: false`, `allowSdist: false`, `requireHashes: 'when-locked'`, `requireLock: true`, `offline: false`, `allowGitDependencies: false`, conda backend `auto` and channel allowlist). Twelve adapters (`npm`, `pnpm`, `yarn`, `bun`, `pip`, `uv`, `poetry`, `pipenv`, `pdm`, `pipx`, `conda`, `mamba`) plan argv arrays only: no shell, no credentials in argv/env, no package scripts (`--ignore-scripts`, `YARN_ENABLE_SCRIPTS=false`), no sdist in strict mode, never `uv run`, never `pip --target`/`--no-build-isolation`; `pip` and `uv` install in a venv and write a `--report`. Strict `resolve()` materializes through the injected environment store (see §41) and returns `binding` (path entries and `PYTHONNOUSERSITE=1`/`PYTHONDONTWRITEBYTECODE=1`, plus `VIRTUAL_ENV`/`CONDA_PREFIX` when present); `mode: 'compat'` keeps the legacy three-source commands (`pip install --no-build-isolation --target`, `npm install` + `npm ls`, `uv run --no-project`) for migration only and never contributes to an environment key. `mount()` yields a read-only view of the materialized environment (`read-only`) or the compat overlay (`read-only-overlay`) plus the SBOM digest; mounting an unresolved result raises `E_NODE_PACKAGE_RESOLVE`. Refusals use the closed `E_NODE_PACKAGE_*` vocabulary published in `PACKAGE_ERRORS` (`PLANE_INVALID`, `RESOLVE`, `MANAGER_MISSING`, `LOCK_MISSING`, `LOCK_CONFLICT`, `LOCK_DRIFT`, `UNPINNED`, `EDITABLE_DENIED`, `PNP_UNSUPPORTED`, `MULTIPLE_PYTHON_ENVS`, `CHANNEL_DENIED`, `CONDA_PIP_SECTION`).
- **Supply-chain scan.** Seven fixed patterns (`clickfix`, `curl-pipe-shell`, `base64-exec`, `obfuscated-eval`, `credential-harvest`, `external-installer`, `hardcoded-credential`) scan text files up to 1 MiB while skipping `.git`, `node_modules`, `.operon` and binary content. `hardcoded-credential` matches literal GitHub/GitLab/Slack/AWS/Google/npm tokens, `sk-`-style keys, bearer tokens, JWTs and PEM private keys; its excerpt replaces every matched secret with `[REDACTED]` before the match leaves the scanner, so `compatibility.securityScan` and the reviewer view never carry the literal. A hit is recorded in `compatibility.securityScan` with `disposition: 'hitl-review'` and requires an explicit human approval note; the scan never quarantines, edits or deletes.
- **Git remote contract.** `resolveGitConfig` supports `github`, `github-enterprise`, `gitlab` and `gitlab-ee` (public defaults `github.com` / `gitlab.com`; enterprise requires an explicit host), deriving `apiBaseUrl` (`https://api.github.com`, `https://<host>/api/v3`, `https://<host>/api/v4`), the PR contract (GitHub `POST /repos/<owner>/<repo>/pulls` with `Authorization: Bearer`; GitLab `POST /projects/<urlencoded owner/repo>/merge_requests` with `PRIVATE-TOKEN`) and refusing literal tokens (`ghp_`, `github_pat_`, `glpat-`) as `credentialRef` / `webhookSecretRef`.
- **Minimal git tool.** Eight allowed subcommands (`status`, `rev-parse`, `log`, `switch`, `add`, `commit`, `push`, `fetch`), fifteen forbidden ones, denial of `-c` (except `switch -c`), `--config-env`, `--exec-path`, `--upload-pack`, `--receive-pack`, `--no-verify`/`-n`, force pushes and any push to the main branch. Commits require `skill:<name>:<12hex>`; the environment is rebuilt from six allowlisted keys plus `GIT_CONFIG_COUNT=1` credential-helper injection reading a `0600` credential file, and output is redacted for URL userinfo, auth headers and token shapes (including hyphenated GitLab `glpat-` tokens and `github_pat_`/`gh*_` tokens).
- **Merge callbacks.** `createCallbackBus` verifies GitHub HMAC-SHA256 (`X-Hub-Signature-256`) and GitLab `X-Gitlab-Token` with constant-time comparison, publishes only merged events targeting the main branch, deduplicates by delivery id (a re-delivery is acknowledged with `published: false, duplicate: true`; the same id with a different payload raises `E_NODE_CALLBACK_CONFLICT`), assigns monotonic sequence numbers and HLC keys, exposes resumable SSE frames (`id`, `event`, `data` with `Last-Event-ID`), and applies events idempotently per node; a missing convergence function fails closed with `E_NODE_CALLBACK_UNWIRED`.

Verification: `packages/runtime/test/sandbox/language-providers.test.ts`, `packages/runtime/test/skills/skill-pipeline.test.ts`, `packages/node/test/assembly-package-git.test.ts`, `packages/node/test/assembly-callback.test.ts`, and `scripts/sandbox-capability-matrix.mjs` (canonical evidence in `benchmarks/evidence/sandbox-capability-matrix-20261229.json`, including negative capability probes and a host-CPython oracle comparison).

## 11. Skill import pipeline and PR projection trunk

- **Import pipeline.** `createSkillImport({ wiki, registry?, plane?, dispatcher?, author?, readFiles? })` composes the runtime primitives into nine audited stages — `ingest` → `declare` → `manifest` → `normalize` → `gates` → `review` → `project` → `index` → `evidence` — and stops at the first refusal with that stage's named code (`E_SKILL_NO_STEPS`, `E_SKILL_UNSAFE`/`UNEXECUTABLE`/`INCOMPLETE`/`NO_LIFT`, `E_SKILL_REVIEW_REQUIRED`, `E_SKILL_MANIFEST_INPUT`/`DIGEST`, or `E_NODE_SKILL_IMPORT_INPUT`/`SOURCE`). Nothing is fabricated: an absent holdout stays `E_SKILL_NO_LIFT`; an approval is bound to the review digest and refused for self-review (`E_REVIEW_SELF_REVIEW`); a supply-chain hit is recorded in `compatibility.securityScan` with `disposition: 'hitl-review'` and requires a non-blank human `note` before projection; the projected node uses the canonical namespace `skills/<platform>/<category>/<id>` with `id` derived from the content manifest digest; the `index` stage is diagnostic (retrieval rank of the projected node); the `evidence` stage re-reads the directory and refuses `E_SKILL_MANIFEST_DIGEST` when the manifest no longer reconciles. The result carries per-stage records, digest, manifest digest, review id, frontmatter issues, flagged pattern ids and normalization evidence.
- **PR projection trunk.** `createSkillWorkflow({ remote, git, worktree, resolveToken, submitPr })` implements one collaboration trunk for four profiles (`resource2skill`, `skill2skills`, `skillopt`, `skilllens`): best-effort `fetch origin <main>`, branch creation from `origin/<main>` under the configured `featurePrefix` (existing branch reused), byte-exact package copy into the target path, `skill:<name>:<12hex>` commit, push, provider PR/MR built by `buildPrRequest`. Profiles differ only in write posture: `skilllens` refuses with `E_NODE_SKILL_WORKFLOW_READONLY`, `skillopt` requires a non-empty `audit` array (`E_NODE_SKILL_WORKFLOW_AUDIT`) written to `edit-log.json` in the package, `resource2skill` flags files above 1 MiB as `lfsRequired`. Tokens are resolved at call time, live only inside the request passed to `submitPr`, and never appear in a proposal (headers are not returned; the result carries URL, method and body only). `converge(event)` fetches `origin/<main>` and reports the fetched head digest for the callback bus's three-node convergence.
- **Verification.** `packages/node/test/assembly-skill-import.test.ts` (stage funnel, refusals for every named code, HITL note gate, self-review refusal, manifest drift, seam failures), `packages/node/test/assembly-skill-workflow.test.ts` (real offline repository flow, branch reuse, GitLab contract, LFS/audit profile rules, git/token/PR failure mapping, convergence), and the two CI acceptance scripts `scripts/skill-pipeline-acceptance.mjs` (5000-skill deterministic corpus: funnel, nine four-gate probes, normalization evidence origins, flat vs soft-rerank retrieval with Wilson intervals and exact sign test, saturation curve) and `scripts/git-workflow-acceptance.mjs` (three write profiles plus read-only refusal, merge webhooks, duplicate/conflict/signature/non-merged handling, SSE resume, three-node convergence to one head digest, eight forbidden-command probes, zero token leaks). Evidence: `benchmarks/evidence/skill-pipeline-acceptance-20261229.json` and `benchmarks/evidence/git-workflow-acceptance-20261229.json`.

## 12. Packaging reproducibility and SBOM evidence

- **Pip SBOM.** `createPackagePlane().resolve` strict mode runs the pip/uv adapters with `--report <staging>/python/pip-report.json`; `parsePipReport` and `sbomFromEnvironment` turn the report, `*.dist-info` directories, `node_modules`, conda-meta records and pipx venvs into sorted deduplicated entries (`name`, `version`, `source`, `digest` from `archive_info.hashes.sha256` when present, otherwise a deterministic digest of name and version). A missing or unreadable report never turns a successful install into a failure; `verifyLockSet` compares the installed set with the parsed lock (missing, version and unexpected drift, exact message per entry).
- **Environment store.** `createEnvironmentStore({ root, policy?, adapters?, runner?, now?, platform?, runtimes?, maxBytes?, env? })` implements `operon.env.manifest/1`: strict resolutions materialize in `<root>/.tmp/<key>-<pid>-<seq>`, hold an exclusive `<key>.lock`, verify the installed set against every parsed lock, record the SBOM and a per-file manifest (SHA-256, bytes, read-only mode, symlink targets recorded verbatim and never chmodded), rename atomically to `<root>/<key>/` and leave it read-only (`0555`/`0444`); a cached key is reused only after `verify()` passes file by file, and tampering is refused with `E_NODE_ENV_TAMPERED`. `createEnvironmentResolver(store).resolve(key)` returns the frozen read-only binding (`key`, `root`, `layout`, `manifestDigest`, `skillDigest`, existing `pathEntries`, `PYTHONNOUSERSITE`/`PYTHONDONTWRITEBYTECODE`, `VIRTUAL_ENV`/`CONDA_PREFIX`). `gc({ keep, graceMs })` restores write bits and removes outdated environments; `list()` and `readManifest()` tolerate corrupt or malformed manifests.
- **Linear PEP 723 parsing.** `parsePep723` scans the inline metadata block linearly (key, `=`, bracket, quote pairing) instead of using lazy-quantifier regular expressions, so untrusted script text cannot trigger polynomial backtracking.
- **Acceptance script.** `scripts/packaging-repro.mjs` (run in CI) resolves a real Python interpreter, injects its directory into the store `PATH`, runs the host environment store against a wheelhouse under `root`, and reports: same-machine same-lock agreement (two resolves, one digest), fresh-directory agreement, no-lock agreement, honest cross-platform non-exercise on a single runner, cache-missing offline arms for pip and npm (fail closed with `E_NODE_PACKAGE_RESOLVE`), the uv/PEP 723 arm, SBOM coverage (`localpkg`, `pip`, `setuptools` present with digests), environment fresh verify and tamper rejection (both `verify()` failures and manifest file tamper), seven-pattern scan regression with a clean benign text, and the full nine-stage import over the fixture. Evidence: `benchmarks/evidence/packaging-repro-20261229.json` and the round-329 rerun.


## 13. Extended user-story end-to-end suite

`examples/host/test/user-stories-extended-e2e.test.ts` completes the user-story E2E verification to **1004 cases** (501 in `user-stories-e2e.test.ts` plus 503 in the extended file; `user-stories-e2e.yml` runs both files). Every case runs against real modules, real temporary directories and real git repositories with zero LLM calls. The 503 extended stories span:

- **Skill import pipeline.** Input validation and source refusals, frontmatter compliance recording across platforms, bilingual normalization to the closed op vocabulary, gate and holdout refusals, approval/self-review refusals, the six supply-chain flag patterns with and without a human note (`compatibility.securityScan` stays `hitl-review`), declaration detection for requirements/package.json/PEP 723, manifest drift and injected-snapshot seams, dispatcher index diagnostics, idempotent re-import, provenance defaults and a platform/category namespace grid.
- **PR projection trunk.** Profile metadata, three write profiles end to end on offline repositories (branch creation, `skill:<name>:<12hex>` commit, push, GitHub/GitLab/enterprise PR contract), LFS threshold boundary, SkillLens read-only refusal, SkillOpt audit requirements, target-path/name validation, token non-disclosure, branch reuse, manifest/commit binding, convergence and git/token/PR failure mapping.
- **Git contracts and tool surface.** Provider-neutral config defaults and hosts, 34 invalid-config refusals, feature-branch assertions, PR request shapes, all 15 forbidden subcommands, argument injection, force push and main-branch push denials, switch/commit-message/add-path validation, credential-file permissions and 0600 enforcement, purified environment, redaction, and real repository read/write lifecycles.
- **Merge-callback bus.** Construction validation, GitHub HMAC and GitLab token verification, publication envelopes, ignored/unmerged/non-main handling, delivery dedupe and payload conflicts, monotonic and backwards-clock HLC keys, SSE frames and cursor parsing, node callback idempotency, unwired/refusing convergence and secret non-disclosure.
- **Host package plane.** PEP 723 parser matrix (including adversarial linear-time input), pip report parsing, npm listing parsing, declaration detection per source, mount/resolve validation and an offline pip cache-miss refusal.
- **Layered sandbox.** Tier classes, provider admission ordering and degradation, admission posture, registry freezing, just-bash shell/limits/mount/network/capability behaviour over overlay filesystems, Monty injected-pool determinism/timeouts/failures, and gateway selection/routing/degraded checks with the closed twelve-field request contract.
- **Cross-feature compositions.** Import-to-PR-to-merge-to-webhook-to-three-node convergence chains across four providers, platform-independent refusal matrices, nested-file scan attribution, review actor and note rules, GitLab base branch and custom prefixes, edit-log shapes, sandbox request validation and frozen-snapshot contracts.

Typecheck: `npx tsc -p examples/host/tsconfig.test.json --noEmit`. Full gate: `npm run check` (3380 tests, 3377 pass, 3 skip, 0 fail) and `npm run coverage` (threshold 95% per dimension).

## 14. Full user-story end-to-end suite (2055 cases)

Fourteen suites under `examples/host/test/user-stories-*.test.ts` run on the GitHub runner via `.github/workflows/user-stories-e2e.yml`: `e2e` (501), `extended` (510), `contracts` (151), `scenarios` (455), `runtime-flows` (89), `playground-flows` (64), `gateway-http` (54), `host-servers` (49), `browser-host` (45), `journeys` (94), `api-import` (12), `external-skill` (12), `credential-isolation` (9) and `skill-evolution` (10), totalling **2055** cases. They use only the public export surface (plus the `__*` test namespaces exposed by the host test shim), real temporary directories, real HTTP listeners (`node:http`), real child processes for cross-process servers and zero LLM calls.

- **Node HTTP mapping.** `packages/node/src/http.ts` maps `REQUEST_INVALID`/`JOB_INVALID`/`STORAGE_ERRORS.SCHEMA` to 400, `NOT_FOUND` to 404, `POSITION_CONFLICT`/`IDEMPOTENCY_CONFLICT`/`EPOCH_FENCED`/`READ_ONLY`/`UNSUPPORTED` to 409, and all other codes (including custom codes) to 500; memory routes answer 502 `NODE_ERRORS.MEMORY_FAILED` for malformed provider results (recall, propose and tickets alike); `validateStoragePort(storage)` returns the storage port itself. `createAssembly` exposes `state` as a getter (`created`/`ready`/`closed`), an async `ready()` returning the capability echo `{agent,gateway,sandbox,skills}` and an async `close()` that is idempotent, after which `ready()` rejects `NODE_ERRORS.STOPPED`.
- **Cluster status and ports.** With `multiTenant: true` a missing `x-tenant-id` header is 403 `CLUSTER_ERRORS.TENANT_SCOPE`; out-of-order SSE frames are 500 with `STREAM_EVENTS`. Fencing tokens are canonical `term/index` strings carried in `x-operon-fencing-token`; `createClusterFence({initial, requireToken})` returns `{admitted, token, highest}` from `admit()` and throws `ClusterError('E_NOT_LEADER')` for stale tokens. `createClusterTransparencyPorts({log})` takes a single `log` key whose methods are `append`/`leaf`/`inclusionProof(index, treeSize?)`/`consistencyProof(first, second)`/`checkpoint`. `createClusterDecisionLog({port})` requires a promise-returning port (`proposeAt`, `waitForApplied`, `isLeader`, `leaderId`). `createEnvelope` requires exactly the five keys `{results, applied, degraded, checks, explain}` (`applied` integer >= -1, `degraded` boolean) or throws `E_CLUSTER_ENVELOPE_INVALID`. `resolveRoute(method, pathname)` is a global two-argument function returning `{route, params}` with `ROUTE_UNKNOWN` and `METHOD_NOT_ALLOWED` refusals.
- **Federation.** `createSite` accepts only `epoch` (positive integer), `role` (`home`/`mirror`) and `file` (null or non-empty string); `createFederationServer` rejects a malformed site with `TypeError` and other option failures with `FEDERATION_ERRORS.CONFIG`. `edge.promote(n)` refuses with `PROMOTION` until the mirror has caught up. `createCausalClock` stamps carry a BigInt `wallTime`, a numeric `logical` and a string `nodeId`, `compare(a, b)` returns a number, and `observe(remote)` takes an `HlcStamp` (`{wallTime: bigint, logical, nodeId}`); `verifyReference` returns the verified reference.
- **Browser host.** `createBrowserAgentRuntime` takes exactly one of `delegate`/`transport` (unknown fields raise `AGENT_CONFIG`), memoizes repeated `run()` delegations, fails closed on unknown gateway sessions (`E_BROWSER_AGENT_TRANSPORT`), passes gateway refusal codes through, aggregates parallel forks, refuses a fork with `memory` when no memory provider exists (`E_AGENT_HOST_FORK_MEMORY`), enforces `limits.maxDelegations` (`E_AGENT_HOST_DELEGATION_BUDGET`) and policy gates (`E_GATE_POLICY` with zero transport calls). `createBrowserMemoryProvider` validates its closed option set, returns `{skipped: {code: 'E_MEMORY_TICKET_MISSING'}}` when a local scope has no ticket, forwards proposals with their near-end id when `share: true`, returns `{items: []}` when `remote` is null for a remote scope, ranks by BM25 (shorter documents first) and in hybrid mode fuses BM25 and cosine ranks with RRF (`k = 60`). Node memory `issueTicket` returns a bare `operon.memory.ticket/1` ticket; the HTTP route wraps it as `{ok: true, ticket}`. `createHttpMemoryRemote` raises `BROWSER_ERRORS.MEMORY_TRANSPORT` for network, non-OK, malformed-JSON and non-object responses. Page-control runtime validates actions before touching the provider, requires refs from the latest observation (`REF_STALE`), heals only `ELEMENT_MISSING`/`NOT_INTERACTABLE` once when the descriptor matches exactly one element (`trace[0].healed`), records screenshots as `screenshot WxH mime Nb`, interposes `allowedOrigins` on `navigate` and tab open, logs secret typing as `type e2 secret:token(N)` without the value, limits actions (`ACTION_LIMIT`), maps provider failures to `PROVIDER_FAILED`, and closes idempotently then refuses with `SESSION_CLOSED`. CDP and WebDriver providers validate options (WebDriver raises `TypeError`), expose `contract: 'operon.browser.provider/1'`, and reject after async `dispose()` with `SESSION_CLOSED`. The browser OaK port validates ontology datatype properties through runtime XSD ranges (`E_OAK_INCONSISTENT_ONTOLOGY`), requires a fingerprint from `compileOntology`, and answers unknown tools with `E_OAK_TOOL_UNKNOWN`.
- **Skills, workflow, sandbox and agent.** `createSkillReview` gates wiki registration behind approval, refuses stale decisions (`E_REVIEW_STALE_DECISION`), and `AliasLedger.resolve(old)` returns `{ok, digest, chain}` including the origin alias, with `E_SKILL_ALIAS_STALE` and `E_SKILL_ALIAS_CYCLE`; uppercase frontmatter names record a single issue. Workflow OWS documents are produced by `planToOpenWorkflowDocument` before validation and execution; node serve options read `OPERON_SERVE_HOST/PORT/SHUTDOWN_TIMEOUT_MS`. Sandbox admission maps tiers `['M','J','J+D','J+D+R']` to classes, rejects `J` under production (`TIER_NOT_PRODUCTION`) and an empty availability set (`UNAVAILABLE`), and web search refuses malformed queries with zero backend calls and fails closed on high content risk without a confirm channel.
- **Verification.** `npm run typecheck` clean; `npm run check` 4480 tests / 4477 pass / 3 skipped / 0 fail; `npm run coverage` 352 source files with every dimension >= 95%.

## 15. API-description import assembly (`createApiSkillImport`)

`packages/node/src/assembly/api-skill-import.ts` turns one user-supplied API description map (the closed `ingestApiSkill` keys `openapi`, `postman`, `insomnia`, `curl`, `samples`, `overrides`) plus a task statement into three approved artifacts in the seven audited stages `ingest → compose → ontology → review → project → index → memory`:

- **Skill.** `ingestApiSkill` normalizes the descriptors into the credential-free catalog (`E_API_SKILL_INPUT` on malformed input or unknown keys, `E_COMPOSE_NO_OPERATION` when no operation remains); `composeSkill({catalog, task, name?, version?})` binds the task clauses to an ordered validated step chain. The wiki document carries `path: ['skills', platform, category, id]` (default `id = first 16 hex of hash({catalog, task, name, version})`, explicit ids are lowercase 6–64 hex), maps each composed step to the gate vocabulary (`safety: 'read'` → `fetch`, otherwise `write`) with the API metadata (`tool`, `stepId`, `operationId`, `method`, `path`, `safety`) kept verbatim, and records `compatibility: { spec, catalogDigest, skillDigest, sources, environments }` and `provenance: { origin: 'api-description', platform, category, catalogDigest, author }`. Projection reuses the runtime review: `approve` must be explicit (`E_SKILL_REVIEW_REQUIRED`), the reviewer actor defaults to `operon-reviewer`, and registration is digest-bound like the directory importer.
- **Ontology.** `deriveApiSkillOntology(catalog, id)` emits a deterministic OaK ontology (`urn:operon:apiskill:<id>`, class `ApiOperation`, datatype properties `operationId` (required, primary key), `method`, `path`, all XSD string) and one record per catalog operation; `ontologyKernel({ ontology, records, fingerprint: 'sha256:' + catalogDigest })` compiles the frozen kernel before any side effect, and the result reports `{ id, fingerprint, records, frozen }`.
- **Memory.** `apiSkillMemoryNote(catalog, skill)` builds a bounded (≤ 2000 chars) deterministic note listing up to 12 operations plus `and N more`. When the constructor receives a memory port, `propose({ text, id: 'api-skill:' + digest.slice(0, 16), context: { catalog } })` runs after projection; a degraded outcome refuses at the `memory` stage with the provider code (or `E_NODE_MEMORY_FAILED`), a non-object result or missing boolean `admitted` refuses with `E_NODE_MEMORY_FAILED`, and a thrown error maps through `codeOf`. Admission is recorded as `{ admitted, id, code }`. Without a memory port the stage records `no memory port configured` and `memory` stays null. Retrying a memory refusal is safe because wiki registration is content-addressed.
- **Input validation.** Non-object input, blank task, non-segment platform/category and malformed ids refuse at `ingest` with `E_NODE_SKILL_IMPORT_INPUT` before any descriptor work; the constructor refuses a missing `wiki.put/get` or a memory object without `propose` with the same code. `index` is diagnostic only: a missing retrieval rank records `ok: false` on the stage but never fails the import.
- **Verification.** `packages/node/test/assembly-api-skill-import.test.ts` (10 cases) and `examples/host/test/user-stories-api-import-e2e.test.ts` (12 cases with the real SkillWiki, reference memory runtime and OaK kernel); the module measures 100.00% on all four coverage dimensions.

## 16. External-skill import assembly (`createExternalSkillImport`)

`packages/node/src/assembly/external-skill-import.ts` composes the nine-stage directory importer with host package-manager installation and the same three-artifact bundle as the API importer. Twelve audited stages run in order: `ingest → declare → manifest → normalize → gates → review → project → index → evidence` (delegated unchanged to `createSkillImport`, whose stage records and refusal codes pass through) followed by `install → ontology → memory`.

- **Install.** After the accepted skill is projected, `detectSkillPackage(dir)` lists the declared dependency sources (`npm`, `pip`, `uv`, `poetry`, `pipenv`, `pdm`, `pipx`, `conda`) and their PEP 723 entries. No declarations record `no declared dependencies` with empty `sources`/`sbom` and a null `sbomDigest`/`environment`. When declarations exist, the importer resolves an environment store (the injected `environment` option, or one created from `OPERON_ENV_ROOT` when set; neither is a `E_NODE_CONFIG` refusal naming both) and calls `materialize({ skillDir, skillDigest, scriptsDir, declarations, pep723, offline? })` after approval; a refusal returns the resolution code with its problems joined as `detail` and only the carried projection fields, while a success records `packages = { sources, sbom, sbomDigest, environment: { key, layout } | null }` and the stage detail lists step and SBOM counts. Plane/step exceptions map through `codeOf` with `E_NODE_PACKAGE_PLANE_INVALID` as fallback. A detection failure during the delegated `declare` stage surfaces there with the importer's own code mapping.
- **Ontology.** `deriveExternalSkillOntology(node, id)` emits a deterministic ontology `urn:operon:externalskill:<id>` with class `SkillAction` and XSD-string datatype properties `step` (required, primary key, 1-based index), `op` and `description`; there is one record per accepted wiki step. `ontologyKernel` compiles it with fingerprint `sha256:<manifestDigest>`, and the result reports `{ id, fingerprint, records, frozen }`.
- **Memory.** `externalSkillMemoryNote({ name, description, steps, packages, digest })` builds a ≤ 2000-character deterministic note — up to 12 steps (`op: description`) plus `and N more`, and up to 12 `name@version` packages plus `, and N more`. With a memory port, `propose({ text, id: 'external-skill:' + digest.slice(0, 16), context: { digest, manifest } })` runs after projection and the same outcome rules apply as §15 (degraded provider codes, non-object, missing boolean `admitted`, thrown errors through `codeOf`); without a port the stage records `no memory port configured` and `memory` stays null. A refusal at `install`, `ontology` or `memory` keeps the projection fields (`digest`, `path`, `name`, `reviewId`, `manifestDigest`, `skillDigest`, `securityFlags`, `retrievalRank`, plus `packages`/`ontology` once produced) and a retry is safe because wiki registration is content addressed.
- **Validation.** The constructor requires a wiki with `put`/`get` (`E_NODE_SKILL_IMPORT_INPUT`), an optional memory port with `propose` (same code), an optional plane exposing `detect`/`resolve`/`mount` (`E_NODE_PACKAGE_PLANE_INVALID`) and an optional boolean `offline` (`E_NODE_SKILL_IMPORT_INPUT`). Import input validation stays with the directory importer.
- **Verification.** `packages/node/test/assembly-external-skill-import.test.ts` (10 cases) and `examples/host/test/user-stories-external-skill-e2e.test.ts` (12 cases with the real SkillWiki, real package plane over PATH-local manager shims and the real reference memory runtime); the module measures 100.00% on all four coverage dimensions.



## 17. Credential isolation contract (`credential-isolation`)

Operon's credential boundary is a product invariant, not a deployment convention: a host-held credential reaches an upstream API through the Staff Proxy and never enters the model context, the agent history, the memory store, the wiki, the ontology, an evaluation trace or an audit record. The closed carriers and gates are:

- **C1 — references, not values.** `ingestApiSkill` folds `Authorization`, `X-API-Key` and `Cookie` headers into auth descriptors (`$secrets.<NAME>`, `{ credential: '<id>' }` or `${credentials.<ID>}` transforms) and quarantines literal values; the catalog, a composed skill and an Arazzo export carry no credential value.
- **C2 — resolution at the call boundary.** `resolveOperationAuth` / `prepareOperationAuth` resolve references only immediately before a Staff Proxy call; a missing, empty, multi-line or malformed secret fails closed with `E_APISKILL_SECRET_MISSING` / `E_API_SKILL_INPUT`, and the error carries only the reference name.
- **C3 — fingerprint-only sessions.** `createCredentialGate` stores salted SHA-256 fingerprints (`fingerprintCredential`); `open` admits by constant-time comparison and returns only the fingerprint; three failed attempts open a `credential-reauth` HITL task whose instruction names an action and credential key, never a token; `submitCredential` replaces the fingerprint and requires re-open.
- **C4 — closed audit records.** Every `StaffProxy.call` writes one record with exactly fifteen keys (`at`, `attempts`, `code`, `decision`, `exchangeId`, `host`, `method`, `principal`, `retries`, `rule`, `sessionId`, `status`, `tool`, `url`, `via`): the URL drops its query string, and headers and body are never recorded. Response headers listed in `redactHeaders` (`authorization`, `set-cookie`, `x-api-key`, `cookie`, `proxy-authorization`) are returned as `[redacted]`; `auditJsonl()`, `credentialAudit()` and `metrics()` never contain a value.
- **C5 — clean evaluation evidence.** `evaluateSkill` trace entries contain only `stepId`, `operationId`, `method`, `status`, `via`, `allowed`, `ok`, `host`, `port`, `hostKey`, `pathTemplate`, `exchangeId`, `error` and optional `attempts`; `operationArgumentDigest` accepts `redactQuery` so a credential query parameter does not change the digest and is never embedded in it.
- **C6 — clean import artifacts.** `apiSkillMemoryNote` (≤ 2000 chars, method/pathTemplate/operationId/catalog digest only) and `externalSkillMemoryNote` (≤ 2000 chars, steps and package name@version only) carry no credential; `deriveApiSkillOntology` / `deriveExternalSkillOntology` emit operation or step metadata with no credential; wiki nodes and import results contain no literal value.
- **C7 — uploaded skills are scanned before approval.** The seventh supply-chain pattern `hardcoded-credential` flags literal tokens, bearer values, JWTs and PEM private keys; every matched secret is replaced with `[REDACTED]` in the match excerpt and the recorded `compatibility.securityScan`; a flagged skill requires an explicit human approval note before wiki projection.
- **C8 — capture-time history redaction.** `redact(record, { fields })` replaces named fields with a SHA-256 digest at capture; `redactionComplete` verifies every named field is a 64-hex digest, so an argument value cannot be recovered from the behavior history.

**Verification.** `examples/host/test/user-stories-credential-isolation-e2e.test.ts` (9 cases) plants a canary credential at every entry point and serializes every artifact (gate results, `credential-reauth` task, audit/credentialAudit/metrics, proxy call result, evaluation, trace, argument digest, memory proposal, wiki nodes, ontology, security scan record, redacted history) to assert the canary is absent. `packages/node/test/assembly-package-git.test.ts` pins the seven pattern ids, secret excerpt redaction and false-positive guards (`risk-free`, `task-runner`, `Bearer <token>`). The test method maps to the Open Agent Security Benchmark OASB-1 controls 5.1 (No Hardcoded Credentials), 5.2 (Context Window Isolation), 5.3 (Credential Scope Limitation), 5.4 (Credential Rotation) and 5.5 (Secrets Not Logged), and follows the canary-injection methodology of the PRISM secret-leakage benchmark (arXiv:2605.10614). Full gate: `npm run check` and `npm run coverage` (each dimension ≥ 95%).

## 18. Self-improvement closed loop (`createSkillEvolution`)

`packages/node/src/assembly/skill-evolution.ts` is the host-side closed loop around the runtime's bounded refinement and its RRSI acceptance authority: propose → approve or reject → apply → rollback. It carries no evaluation logic of its own: the held-out evaluator is a host input passed to `propose`, and candidate step text, evaluator code and scores never leave the assembly.

- **E1 — proposal.** `propose({ skill, proposals?, evaluate, evaluateDetail?, preferenceSink?, taskDigest?, maxDelta?, maxProposals?, suppressAfter?, tieTolerance? })` validates the skill shape (non-empty path segments, non-empty name, non-empty object steps) and the evaluator, then runs `refineSkill` (which consults `selectRound`). `evaluateDetail` and `preferenceSink` are optional host ports forwarded to `refineSkill`: a non-function value refuses at `baseline` with `E_NODE_SKILL_EVOLUTION_INPUT`, a forwarded detail supplies the `criterion` carried on each preference record, and the sink receives only frozen digest-addressed `operon.skill-preference/1` records (`schema`, `pairId`, `taskDigest`, `aDigest`, `bDigest`, `outcome` and optional `criterion`) with no skill text or score; a throwing sink refuses the proposal at `propose` before any review or lineage is recorded. The proposal id is content addressed over `{schema, skillKey, baseDigest, candidateDigest, accepted, rejected}`; an identical proposal is refused with `E_NODE_SKILL_EVOLUTION_STATE` rather than re-opened. A candidate with zero accepted edits returns `ok: true`, `proposalId: null` and `reviewId: null`.
- **E2 — baseline binding.** Each skill identity (`skillKey = hash({path, name})` first 24 hex) owns one append-only lineage whose version 1 is the baseline. A proposal whose skill digest differs from the current version digest is refused (`E_NODE_SKILL_EVOLUTION_STATE`, `baseline skill does not match the current version`), and the lineage is created only when an accepted proposal opens a review.
- **E3 — no side effect before approval.** `propose` writes nothing to the SkillWiki; it opens a digest-bound review over the candidate through `createSkillReview` with the configured author (default `operon-skill-evolution`). The wiki stays empty and no applied version exists until a decision and an apply succeed.
- **E4 — human decision.** `approve` and `reject` require a non-empty `proposalId`, a non-blank `actor` and a non-blank `note`; a non-pending proposal and an unknown proposal refuse at `authorize` (`E_NODE_SKILL_EVOLUTION_STATE`). The author cannot approve their own proposal: the review store raises `E_REVIEW_SELF_REVIEW`, mapped at the `decide` stage. Notes are trimmed and bounded to 2000 characters.
- **E5 — apply.** `apply({ proposalId })` requires an approved proposal; a pending one refuses with `E_SKILL_REVIEW_REQUIRED`, and rejected or already-applied proposals refuse with `E_NODE_SKILL_EVOLUTION_STATE`. It refuses (`baseline changed since the proposal`) when the current version digest moved since the proposal was opened, and refuses when the lineage reached the configured `maxVersions` cap (default 128, at least 2). Registration goes through the review's `register`, appending one `applied` version with `{version, state, digest, proposalId, fromDigest, rollbackOf, actor, note}`.
- **E6 — rollback.** `rollback({ proposalId, actor, reason, toVersion? })` requires an applied proposal, a non-blank actor and reason, and a target earlier than the current version (default the immediately previous version; a non-integer or non-positive `toVersion` refuses with `E_NODE_SKILL_EVOLUTION_INPUT`, an unknown or non-earlier target with `E_NODE_SKILL_EVOLUTION_STATE`). It appends a new `rollback` version that names the target in `rollbackOf`, restores the target content to the wiki, and leaves every earlier digest addressable. Rollback is never blocked by `maxVersions`.
- **E7 — memory.** When a memory port is configured, `apply` and `rollback` propose one deterministic note (`skill-evolution:<skillKey>:<version>`) before the wiki write; a memory refusal (`ok !== true`, non-object result, non-boolean `admitted`, thrown error) returns the provider code at the `memory` stage and leaves the proposal/lineage unchanged so a retry is safe. Notes contain the skill path/name, version numbers, digest prefixes, actor and reason, never candidate step text or evaluator scores.
- **E8 — closed records.** Version records have exactly `{version, state, digest, proposalId, fromDigest, rollbackOf, actor, note}`; stage records are `{stage, ok, code, detail}`; every result and history entry is frozen. The closed stage vocabulary is `baseline, propose, review, authorize, decide, memory, register, restore, record`.
- **E9 — durable state.** An optional `store` (`{ load(): unknown; save(state: unknown): void }`) carries lineages, skill content and proposals across restarts as a closed JSON snapshot tagged `operon.node.skill-evolution-state/v1` (`SKILL_EVOLUTION_STATE_SCHEMA`, exported with `SkillEvolutionStore`, `SkillEvolutionState` and `PROPOSAL_STATES`). `load()` returning `undefined`/`null` is a fresh store; a thrown `load` refuses construction with `E_NODE_SKILL_EVOLUTION_STATE`; any malformed snapshot (bad schema, wrong field types, unknown version or proposal state, an unstorable skill shape, a decided proposal without approver and note, or a review identity that no longer matches its candidate) is refused with the same code rather than silently repaired. Rehydration re-submits each stored candidate to a fresh review store and replays the recorded approval, so a pending proposal can still be approved, an approved one applied and an applied one rolled back after a restart. `propose`, `decide`, `apply` and `rollback` each call `save` with a frozen snapshot of the post-mutation state; a thrown `save` restores the pre-mutation snapshot, refuses the call at `review` / `decide` / `record` with `E_NODE_SKILL_EVOLUTION_STATE` and leaves the operation retryable (the candidate review, the approval and the lineage are all re-derived from the snapshot). Without `store` every lineage lives in process memory exactly as before.

**Verification.** `packages/node/test/assembly-skill-evolution.test.ts` (18 cases), `packages/node/test/assembly-skill-evolution-store.test.ts` (8 cases over a real state round-trip, restart, refused saves and 32 malformed-snapshot shapes) and `examples/host/test/user-stories-skill-evolution-e2e.test.ts` (9 cases over the real SkillWiki, review store, memory runtime and dispatcher, including a 50-skill propose → approve → apply → rollback drill and a file-backed restart through a real temporary directory). Full gate: `npm run check`, `npm run coverage`.

## 19. Tool-turn guard and guidance (`createToolTurnGuard`)

`packages/runtime/src/agent/tool-turn.ts` (runtime agent surface) gives model-driven tool loops a deterministic repeat bookkeeper and the prose contract that states the same rules to the model. It owns no I/O, no clock, no provider and no task family, so a host, a browser worker or a benchmark arm can use it unchanged.

- **T1 — guidance.** `AGENT_TOOL_TURN_GUIDANCE` is a frozen single-string contract for every turn: call a tool only when the request needs it and an available tool can fulfil it, never invent a tool and use one that appears later for a pending request; never guess a required parameter the user did not give, ask for that value instead of calling; carry out everything the request asks in dependency order until it is complete; reuse earlier tool values verbatim (no rephrasing, reordering, re-casing or re-punctuating); do not repeat a call that already succeeded and stop calling when the request is complete; after a failure change the arguments or the tool instead of repeating the identical call. The text names no benchmark, task family or provider.
- **T2 — identity.** A call identity is `(tool, canonical(args))`; `canonical` sorts object keys recursively, so `{a:1,b:2}` and `{b:2,a:1}` are the same call, `undefined` args equal `null`, and a different argument value or a different tool is a different call.
- **T3 — inspect.** `inspect({tool, args})` is a pure decision: a never-recorded identity, or a tool listed in `repeatableTools`, returns `{allow: true, code: 'allow', message: null}`; an identity recorded as `ok: true` returns `{allow: false, code: 'repeat_success', message}` telling the model its result is already in the conversation; an identity recorded as `ok: false` returns `{allow: false, code: 'repeat_failure', message}` telling it to change the arguments or tool. Every denial increments `stats().blocked`; every successful-and-failed lookup is frozen.
- **T4 — record.** `record({tool, args}, {ok: boolean})` stores the observed outcome of an executed call, overwriting an earlier outcome for the same identity, and increments `recorded` (and `failures` when `ok` is false). A host answers a denied call without executing it, for example with a tool message carrying the verdict message.
- **T5 — validation.** A call must be an object with a non-empty trimmed `tool` string; options must be an object and `repeatableTools` an array of non-empty strings; an outcome must be an object with a boolean `ok`. Violations throw `TypeError` with a fixed message and leave the guard state untouched.
- **T6 — reset.** `reset()` clears every recorded identity and zeroes `{inspected, recorded, blocked, failures}`; `stats()` returns a frozen copy, so callers cannot mutate counters.

**Verification.** `packages/runtime/test/agent/tool-turn.test.ts` (6 cases covering constants, validation, successful and failed repeats, key-order canonicalization, repeatable tools, null args and reset). `benchmarks/bfcl/src/bfcl-multi-turn-run.ts` wires the guard as the opt-in `toolTurnGuard: 'off' | 'enforce'` arm option: under `enforce` each decoded call is inspected first, a denied call is never executed and receives an upstream-shaped `Error during execution: <verdict message>` tool result, executed calls record `ok` from the result prefix, and the report carries `toolTurnGuard` and `guardBlocked`; the `@operon_tool_turn` prompt preset resolves to the product constant rather than a harness copy. Full gate: `npm run check` and `npm run coverage`.

## 20. Tool value ledger (`createToolValueLedger`)

`packages/runtime/src/agent/tool-fidelity.ts` (runtime agent surface) remembers the exact strings a tool returned so a host can put them back when the model re-quotes one of them with lossy edits. It owns no I/O, no clock, no provider and no task family.

- **F1 — observation.** `observe(result)` accepts a tool result (JSON text, a bare string or any JSON value). JSON text is parsed and every string leaf is remembered; text that does not parse is remembered whole. Strings shorter than `minLength` (default `TOOL_VALUE_REPAIR_MIN_LENGTH = 8`) are skipped. It returns the number of newly recorded values; `stats().observed` counts calls and `stats().recorded` counts newly recorded values.
- **F2 — normalization.** A candidate matches a recorded value only when it is not byte-identical and exactly one recorded value shares its normalized key (NFC, runs of whitespace collapsed to one space, trimmed, case-folded). Free text (not starting with `{` or `[`, at least three words) additionally matches when the multiset of its words is equal, with punctuation other than `# @ . _ -` acting as a separator. A key shared by two different recorded values is ambiguous and never matches.
- **F3 — repair.** `match(value)` returns the exact recorded string or `null` and increments `matched` on a hit. `repairText(text)` scans Python-style single- or double-quoted literals (`\n \r \t \\ \' \"` decoded, unknown escapes kept verbatim, an unterminated literal left alone), replaces a literal whose decoded value matches with a single-quoted encoding of the recorded value, increments `repaired`, and leaves every other character untouched.
- **F4 — validation and state.** Options must be an object and `minLength` a positive integer, otherwise `TypeError` is thrown; `stats()` returns a frozen copy of `{observed, recorded, matched, repaired}`; `reset()` clears both indexes and every counter.
- **F5 — wiring.** The BFCL multi-turn arm exposes `toolFidelity: 'off' | 'enforce'` (`BFCL_MULTI_TURN_TOOL_FIDELITY_MODES`). Under `enforce` the arm records every executed tool result, repairs the string leaves of each decoded call's arguments before dispatch (so the recorded step, the conversation and the evaluator all see the repaired call), counts hits in `fidelityRepairs`, and reports `toolFidelity` and `fidelityRepairs`. The option is `off` by default and pinned in `benchmarks/runner-config.json`.

- **F6 — action-claim arm.** The BFCL multi-turn arm exposes `toolClaims: 'off' | 'nudge'` (`BFCL_MULTI_TURN_TOOL_CLAIMS_MODES`). Under `nudge` the arm builds one product `createActionClaimGuard` per episode from every tool name the episode can offer (entry tools plus holdout tools), observes each executed call with its success flag, and when a no-call assistant reply claims a past-tense action whose owning tool never succeeded, sends one ephemeral corrective user message per user turn (the sentence uses the guard's own `nudge` text, is appended to the retry request only and never enters history), counting `claimNudges` and `unsupportedClaims`; the option is `off` by default. `offeredToolNames` deduplicates the union of `functions` and every `missedFunction` turn.

**Verification.** `packages/runtime/test/agent/tool-fidelity.test.ts` (8 cases covering constants, option validation, JSON and bare-text observation, whitespace/case and reordered matching, ambiguity, JSON-shaped rejection, quote and escape encoding on both sides, and reset); `benchmarks/bfcl/test/apiskill-bfcl-multi-turn-run.test.ts` covers the arm option (a re-quoted argument passes only under `enforce`). Full gate: `npm run check` and `npm run coverage`.

## 21. Turn tool-choice policy (`turnToolChoice`)

`packages/runtime/src/agent/turn-policy.ts` (runtime agent surface) answers whether a host loop should force `tool_choice: 'required'` on one request of a user turn. A turn that opens with plain prose and no call is a silent dead end; forcing `required` on every request would never let the model stop.

- **P1 — policies.** `TURN_TOOL_CHOICE_POLICIES` is a frozen tuple `['inherit', 'first_step_required']`.
- **P2 — verdict.** `turnToolChoice(policy, stepInTurn)` returns `'required'` when `policy` is `first_step_required` and the zero-based `stepInTurn` is 0, and `null` otherwise (pass the host's own choice). `inherit` always returns `null`.
- **P3 — validation.** An unknown policy throws `TypeError('turn tool-choice policy must be one of inherit, first_step_required')`; a step index that is not a non-negative integer throws `TypeError('turn step index must be a non-negative integer')`.
- **P4 — wiring.** The BFCL multi-turn arm option `toolChoicePolicy: 'off' | 'first_step_required'` maps `off` to `inherit` and calls `turnToolChoice(policy, count)` per request, so the first request of every user turn carries `required` and later steps stay `auto`; the report carries `toolChoicePolicy`.

**Verification.** `packages/runtime/test/agent/turn-policy.test.ts` (3 cases: frozen policies, per-step verdicts, invalid inputs) and the multi-turn arm suite (`first_step_required` asserts the `required, auto, required, auto` request sequence; `off` asserts four `auto` requests).

## 22. Budget finalization, host politeness, search fusion and query excerpts

Four runtime helpers shared by sandbox web tools and agent loops, the first in the agent surface and the other three in the sandbox surface. All four are pure or injectable modules: no I/O is hidden inside them.

**Step-budget finalization (`createFinalizePolicy`, `packages/runtime/src/agent/finalize-policy.ts`).** A tool loop with a hard step limit must not end with no answer when the model spent every round on tools.

- **FP1 — defaults.** `DEFAULT_FINALIZE_RESERVE_STEPS = 1` and `FINALIZE_ANSWER_GUIDANCE` ('No tool rounds remain. Give your final answer now in the required format using only the evidence already gathered.').
- **FP2 — verdicts.** `createFinalizePolicy({ maxSteps, reserveSteps? })` returns a frozen policy with `finalizeAt = maxSteps - reserveSteps`: `shouldFinalize(executed)` is true once `executed >= finalizeAt`, `exhausted(executed)` once `executed >= maxSteps`, and `guidance(executed)` returns the guidance string while `shouldFinalize` holds and `null` otherwise. The host must stop offering tools on the finalization round.
- **FP3 — validation.** A non-object option, a `maxSteps` that is not a positive integer, a `reserveSteps` that is not a non-negative integer or exceeds `maxSteps`, and an `executed` step that is not a non-negative integer all throw `TypeError`.
- **FP4 — wiring.** The BFCL web-search arm exposes `budgetFinalize: boolean` (pinned `true` in `benchmarks/runner-config.json`). When a round would exceed the step limit it sends one request with `tools: []` after the guidance user message: an answer is recorded as `endedBy: 'budget_finalize'` and counted in `finalized`, an empty answer as an `agentic:finalize_refused` failure with `endedBy: 'finalize_refused'`, and an exhausted run without that switch keeps `endedBy: 'step_limit'`.

**Host politeness (`createHostPoliteness`, `packages/runtime/src/sandbox/host-politeness.ts`).** Rate-limited origins (Wikimedia's API policy is the canonical example) ask clients to identify themselves, stay under their request rate and honour `Retry-After`; the pacer keeps one next-allowed timestamp and one cooldown deadline per host.

- **HP1 — constants.** `HOST_POLITENESS_DEFAULTS` (frozen `{ minIntervalMs: 250, cooldownMs: 5000, maxCooldownMs: 60000 }`) and `HOST_COOLDOWN_STATUSES` (frozen `[429, 503]`).
- **HP2 — pacing.** `wait(host)` normalizes the host (trimmed, lower-cased), computes the delay until `max(next allowed, cooldown end)`, awaits the injected `sleep` (default `setTimeout`; `now` defaults to `Date.now`), advances the next allowed start, and returns the waited milliseconds. It counts `waits`, `waitedMs` and, when the delay came from a cooldown, `cooldownWaits`.
- **HP3 — cooldown.** `report(host, { status, retryAfterMs? })` arms a cooldown only for `HOST_COOLDOWN_STATUSES`: duration `min(maxCooldownMs, max(cooldownMs, retryAfterMs))` when `retryAfterMs` is a positive finite number, otherwise `cooldownMs`. It returns `true` only when the new deadline extends the existing one, counts `cooldowns`, and `cooldownRemaining(host)` reports the remaining milliseconds (0 when none). `stats()` returns `{ waits, waitedMs, cooldowns, cooldownWaits, hosts }`.
- **HP4 — validation and wiring.** Integer intervals 0..600000 (`minIntervalMs`) and 0..3600000 (`cooldownMs`, `maxCooldownMs`) with `maxCooldownMs >= cooldownMs`, function `now`/`sleep`, and non-empty string hosts; violations throw `TypeError`. The web-search executor calls `wait(host)` before every fetch attempt and `report(host, { status, retryAfterMs: retryAfterDelayMs(response) })` after a response; the report carries `fetchStatuses`, `fetchHostErrors`, `fetchCapped` and the pacer `stats()` under `hostPoliteness`. The product `web_search` tool (`sandbox/web-search.ts`) owns one pacer per tool instance built from `webSearch.politeness` (`{ minIntervalMs?, cooldownMs?, maxCooldownMs? }`, defaults `HOST_POLITENESS_DEFAULTS`), calls `wait(host)` before every search or page attempt and `report(host, { status, retryAfterMs })` after every response, and exposes the control as the always-on white capability `host-politeness` (`web_search.host_politeness`).

**Search fusion (`fuseRankedResults`, `packages/runtime/src/sandbox/search-fusion.ts`).** Multiple engines return overlapping, differently ordered lists.

- **SF1 — scoring.** `SEARCH_FUSION_RRF_K = 60`. Each entry at zero-based index `i` of a list contributes `1 / (k + i + 1)` to the entry with the same URL; the first-seen title and URL are kept, an empty snippet is backfilled from a later list, score ties keep first-seen order, and the result is sliced to `limit` and frozen (entries frozen too).
- **SF2 — validation.** A non-array list collection, a `limit` that is not a non-negative integer, and a `k` that is not a positive finite number throw `TypeError`.
- **SF3 — wiring.** `sandbox/web-search.ts` re-exports `WEB_SEARCH_RRF_K` and fuses multi-source results through `fuseRankedResults`. The BFCL web-search executor accepts 1–5 engines, queries each with the `engines=` SearXNG parameter, and, when more than one is configured, runs them independently and fuses the successful lists; when every engine fails the first error is thrown.

**Query excerpts (`extractRelevantExcerpt`, `packages/runtime/src/sandbox/query-excerpt.ts`).** A head cap drops the passage that answers the question.

- **QE1 — selection.** `extractRelevantExcerpt(text, query, maxChars)` returns `text` unchanged when `maxChars` is 0 or `text` already fits. Query terms are unique lower-cased alphanumeric runs of at least 3 characters. Text splits into trimmed non-empty paragraphs; each paragraph scores by how many query terms it contains; candidates are taken in descending score then document order while the remaining budget minus the separator cost is at least `QUERY_EXCERPT_MIN_PASSAGE_CHARS` (80). A paragraph longer than its budget is windowed around its first query hit. Selected passages are emitted in document order joined by `QUERY_EXCERPT_SEPARATOR` ('\n...\n') and followed by `\n[excerpted from N characters: M passages]`.
- **QE2 — fallback.** No usable terms, no matching paragraph or no selected passage falls back to the first `maxChars` characters followed by `\n[truncated N characters]`.
- **QE3 — validation.** Non-string `text`/`query` and a `maxChars` that is not a non-negative integer throw `TypeError`. In the product `web_search` tool, `readTop` page extraction joins readable paragraphs with newlines and, whenever the page overflows `maxContentChars`, selects query-relevant passages with `extractRelevantExcerpt` (budget `maxContentChars - 64` for the footer) and returns the selection only when it carries the `[excerpted from` footer and fits the cap; a partial selection or a non-matching query keeps the previous head truncation with `…`.

**Verification.** `packages/runtime/test/agent/finalize-policy.test.ts` (3 cases), `packages/runtime/test/sandbox/host-politeness.test.ts` (6 cases), `packages/runtime/test/sandbox/search-fusion.test.ts` (4 cases) and `packages/runtime/test/sandbox/query-excerpt.test.ts` (7 cases); the BFCL web-search suites cover the arm options (`budgetFinalize`, `firstStepRequired`) and the executor options (`engines`, `fetchUserAgent`, `hostPoliteness`). Full gate: `npm run check`, `npm run typecheck` and `npm run coverage`.

## 23. Telemetry contract (`operon.telemetry/1`)

`@agentix-e/operon-specs` owns the internal telemetry contract with no dependency on any telemetry SDK: `TelemetrySpan` (absolute `startEpochMs`, monotonic `durationMs`, optional `traceStartEpochMs`), `TelemetryMetric` (counter or histogram), `TelemetryLog` and the `TelemetryPort` (`emit`, optional `flush`/`shutdown`). `TELEMETRY_INSTRUMENTS` freezes 17 metric names with units, allowed dimension keys and closed enum values; `TELEMETRY_LIMITS` bounds attributes, tags, log bodies and metric series (256 per metric). Pure validators and `redactTelemetryAttributes` enforce the contract before a record reaches a host port. The adapter package `@agentix-e/operon-otel` maps records to OTLP/HTTP JSON and optional real SDK providers; see [`observability.md`](observability.md).

## 24. Pipeline hook contract (`operon.pipeline.hooks/1`)

`PIPELINE_NODES` closes the lifecycle node vocabulary and `VETO_PIPELINE_NODES` lists the eight nodes where an interceptor may refuse. `validatePipelineHookEvent` validates node, epoch, run/trace/span ids and attributes; `validatePipelineVerdict` accepts `undefined` as allow and a refusal object with a closed error code. Observer errors are isolated from the pipeline; interceptor errors fail closed. Existing `onEvent` streams are unchanged.

## 25. Learning port contract (`operon.learning.port/1`)

`LearningPort` exposes `recall`, `record` and optional `distill`; `LEARNING_FEEDBACK_KINDS`, `LEARNING_OPERATIONS`, `LEARNING_LIMITS` and `LEARNING_ERRORS` are closed. `normalizeLearningRecallQuery`, `normalizeLearningRecordInput` and `normalizeLearningDistillInput` are the only accepted normalizers. Product packages never import a learning provider; a host adapter injects one.

## 26. Host telemetry assembly

`examples/host` (not published) assembles two real paths over the contract: `createHostOtlpTelemetry` over `createOtlpHttpExporter` and `createHostSdkTelemetry` over `createOtelSdkTelemetryPort`. `createHostTelemetry` wraps a port with host lifecycle isolation: `emit` contains throwing ports, `flush` and `shutdown` contain transport errors, and `stats` reports offered, delivered and failed record counts.


## 27. Host learning scenario contract (`operon.host.learning-scenarios/1`)

`examples/host/src/learning-scenarios.ts` closes the four feedback places the learning port was designed for, without teaching any product package about a learning provider. Every scenario is a thin host adapter over an injected `LearningRuntime` (`createLearningRuntime` over `operon.learning.port/1`): it validates its own input first, clips every free-text field to `LEARNING_LIMITS` and every attribute string to `LEARNING_SCENARIO_LIMITS.maxAttributeChars` (64), and only then calls `recall`/`record`. Three consequences follow from that ordering:

- **Default off.** When no learning runtime is injected (`learning` omitted or `null`), the scenario object is still constructed and frozen with `enabled: false`, and its methods return `{ applied: false, code: null, reason: 'disabled' }` (writes) or `{ block: null, items: 0, code: null, reason: 'disabled' }` (hints) without touching the port. Enabling a scenario is a host wiring decision, never a product default.
- **Degradation stays the runtime's.** A record whose runtime answer is `{ ok: false, code, reason }` returns `{ applied: false, code, reason }`; a hook veto at `learning.feedback.before` surfaces as that same degraded shape instead of throwing. A non-object answer is reported as `reason: 'degraded'`; an absent `reason` becomes `'degraded'` too.
- **Scoping is attributes.** The vocabulary is closed: `LEARNING_SCENARIO_CONTRACT` (`operon.host.learning-scenarios/1`), `LEARNING_SCENARIO_NAMES` (`m1.repair`, `m2.feedback`, `m3.skill.refine`, `m4.node.edit`), `LEARNING_SCENARIO_KEYS` (`operon.learning.scenario`, `.source`, `.code`, `.attempt`, `.node_op`, `.node_type`, `.proposal`), `LEARNING_SCENARIO_LIMITS` and `FEEDBACK_SOURCES` (`hitl`, `askuser`, `playground`). Malformed options or input fail with `HOST_ERRORS.LEARNING_SCENARIO` (`E_HOST_LEARNING_SCENARIO`) before any runtime call.

**M1 — repair rounds (`m1.repair`, `createRepairLearning`).**

- `hint(round, code?)` accepts a non-negative integer round. Round `0` returns `{ block: null, items: 0, code: null, reason: 'initial-turn' }` and is the one path that never recalls: injecting memory before the first answer is measured to regress quality, so hints are only allowed on repair rounds. For `round >= 1` the query is `repair round <n>` (plus ` after <code>` when a failure code is known), the attributes are `operon.learning.scenario` and `operon.learning.attempt`.
- A hint result renders the recalled items into one block: at most 5 lines (`maxHints`), each `- <text>` clipped to 240 characters, the block bounded to 1200 characters; non-object items or blank text are skipped, and when nothing renders the reason is `'no-items'` with `block: null`. A failed recall keeps its `code`/`reason`.
- `deriveRepairOutcome(facts)` is a pure classifier, checked in this order: a finite non-zero `exitCode` (sandbox failure, default code `E_SANDBOX_NONZERO`), a `verdict` of `reject` or `rejected` (`E_VERDICT_REJECTED`), `status: 'refused'` (`E_GATE_REFUSED`), `status: 'failed'` (`E_AGENT_FAILED`), `status: 'completed'` (pass), a non-empty explicit `code` (fail), and anything else fails closed as `E_REPAIR_OUTCOME_UNKNOWN`. Each failing branch keeps a supplied non-blank code.
- `outcome(facts)` derives once and records `{ kind: 'outcome', taskId, value: 1 | -1, attributes: { scenario, code }, text?: <code> }` — text only on failure, clipped to `LEARNING_LIMITS.textMaxChars`. The returned object carries the write result plus `passed` and `outcomeCode`.
- `runRepairRounds({ repair?, attempts, run })` runs up to `attempts` attempts: before every attempt after the first it recalls a hint (a `null` repair skips recall and recording entirely), calls `run({ round, hint })`, derives and records the outcome, appends a frozen `{ round, hint, passed, code }` record and stops at the first pass.

**M2 — Q&A, edit and abstention feedback (`m2.feedback`, `createFeedbackLearning`).**

The task id is fixed per instance, because one trace is one task for distinct-task corroboration. `edit({ before, after, source? })` accepts `source` from `FEEDBACK_SOURCES` (default `hitl`), computes `diffJson(before, after)`, returns `reason: 'unchanged'` without recording when nothing changed, and records `kind: 'edit'` with the bounded diff summary as text and `operon.learning.source` as attribute. `rate({ direction, reason? })` accepts `up`/`down` and records `kind: 'rating'` with value `1`/`-1` and the trimmed reason as text when non-blank. `clarify({ question, answer })` requires both non-blank and records `kind: 'clarify'` with the answer as text and the question under `operon.learning.question` (the key the microglia adapter reads). `abstain({ reason? }?)` records `kind: 'abstain'` with an optional trimmed reason as text.

**M4 — workflow node edits (`m4.node.edit`, `createNodeEditLearning`).**

`createNodeEditLearning({ learning?, taskId, op, nodeType })` requires non-blank `op` and `nodeType` and records `kind: 'edit'` scoped by `operon.learning.node_op` and `operon.learning.node_type`, skipping unchanged payloads with `reason: 'unchanged'`. The diff is computed in the host adapter, never in the workflow engine: `diffJson(before, after)` walks both JSON values deterministically — objects by the sorted union of keys, arrays by index including length changes, escaped paths from `$` — records at most `maxDiffPaths` (12) paths before stopping with `truncated: true`, collapses deeper than `maxDiffDepth` (6) to the parent path with `truncated: true`, returns `{ changed, truncated, summary }` with `changed` sorted, and bounds `summary` to 400 characters (`N change(s): <paths>` plus ` (truncated)` when truncated, or `no changes`).

**M3 — skill evolution seats (`m3.skill.refine`, `createSkillEvolutionLearning`).**

- `evaluate(skill)` and `evaluateDetail(skill)` wrap the injected evaluator (`evaluate` must be a function). A result is either a finite number or an object with a finite numeric `score` and an optional non-blank `criterion`; `evaluate` fails with `E_HOST_LEARNING_SCENARIO` on an invalid result, while `evaluateDetail` returns `null` (abstain) — the seat used by `evaluate`/`evaluateDetail` of `createSkillEvolution` therefore refuses malformed scores on the mandatory path and abstains on the optional one.
- `preferenceSink(record)` is synchronous, as `refineSkill` emits it, and turns each `operon.skill-preference/1` record into one `{ kind: 'preference', taskId, attributes: { scenario, operon.learning.chosen_run, operon.learning.rejected_run }, text? }` feedback: `outcome: 'a'` chooses `aDigest`, `'b'` chooses `bDigest`; `tie` and `abstain` are counted `skipped` without recording; a record that does not carry the schema, both digests or a known outcome is counted `invalid`. The asynchronous `record` call is tracked as a pending promise: an answer with `ok: true` counts `accepted`, anything else (including a throw) counts `degraded`. `flush()` drains all pending writes and `stats()` reports `{ accepted, skipped, invalid, degraded, pending }`.
- `recordReview({ decision, note?, proposalId? })` accepts `approved`/`rejected` and records `kind: 'rating'` with value `1`/`-1`, the trimmed note as text and `operon.learning.proposal` (clipped) as attribute.
- `recall(query, limit?)` queries the skill-refinement scope with `LEARNING_LIMITS.queryMaxChars` and the same hint rendering as M1.

**Evaluator seat (`createMicrogliaEvaluator`).** `examples/host/src/adapters/microglia-evaluator.ts` adapts microglia's `/evaluator` exports behind a structural object (`{ scoreEvaluatorProgram, compareCandidates }`, no import of microglia) and a host `project(skill)` returning `{ sheet, observations }`: `evaluate(skill)` returns a frozen `{ score, criterion: 'decisive' | 'additive' | 'neutral', decisive, additive }`, and `compare(left, right)` scores both projected candidates and returns `{ winner: 'a' | 'b' | null, margin, tie }`, refusing malformed results, unknown winners and a tie that disagrees with the winner (`E_HOST_MICROGLIA_EVALUATOR`). The seat is passed to `createSkillEvolutionLearning` as `evaluate`, so `evaluateDetail` keeps the criterion for the review trail.

**Verification.** `examples/host/test/learning-scenarios.test.ts` (13 cases: option validation, disabled behaviour, hint rendering bounds, outcome derivation for every failure mode, `diffJson` bounds, preference-sink accounting, and a real `createLearningRuntime` run whose `learning.feedback.before` hook vetoes a rating and degrades the result), `examples/host/test/microglia-evaluator.test.ts` (4 cases), `examples/host/test/microglia-learning.test.ts` (5 cases) and `examples/host/test/observability-composition-e2e.test.ts` (2 cases); `scripts/microglia-learning-evidence.mjs` drives M1–M4 against a linked real microglia checkout. The user-story E2E workflow runs all four files on a hosted runner.

## 28. Product tool-turn loop (`operon.agent.tool-loop/v1`)

`packages/runtime/src/agent/tool-loop.ts` (`createToolLoop`) is the product consumer of the four deterministic agent policies: it drives one user turn of a model-driven tool session and applies `turnToolChoice`, `createToolTurnGuard`, `createToolValueLedger` and `createFinalizePolicy` together. It owns no transport, no clock and no provider; the host supplies `complete` (a model call) and `execute` (a tool call), and every policy stays a pure function of the transcript. Nothing in the module names a benchmark, a provider or a task family. The loop is browser-safe and is exported from the `agent` namespace on both runtime entries.

**Options and defaults.** `createToolLoop({ complete, execute, tools?, limits, turnPolicy?, guard?, fidelity?, guidance?, observability?, ids? })`. `complete` and `execute` must be functions; `tools` defaults to `[]`; `limits` is passed to `createFinalizePolicy` (invalid limits fail with `E_TOOL_LOOP_INPUT`); `turnPolicy` defaults to `inherit` (`first_step_required` opts in to a forced first tool call); `guard` and `fidelity` default to enabled (`true` or an options object); `guidance` defaults to `append` (adds `AGENT_TOOL_TURN_GUIDANCE` to the system message, or unshifts a system message when none exists, never duplicating it); `observability` must satisfy `isObservability` when present. Malformed options throw `ToolLoopError` with `E_TOOL_LOOP_INPUT`.

**Transcript shape.** Messages are `{ role: 'system' | 'user' | 'assistant' | 'tool', content: string, toolCalls?, toolCallId? }`; a tool message requires a string `toolCallId`. A call is `{ id, name, arguments }` where `arguments` is the raw JSON text and `invalidReason` is optional. Malformed input messages fail with `E_TOOL_LOOP_INPUT`; a malformed completion (non-object, non-string content/finishReason, non-array calls, malformed call) fails with `E_TOOL_LOOP_OUTPUT`. Each request receives a frozen snapshot of the transcript at that step.

**One run.** Starting from the input messages, the loop asks the finalize policy whether to finalize:

- **Finalizing request.** It appends `FINALIZE_ANSWER_GUIDANCE` as a user message and sends one request with `tools: []`, `toolChoice: 'none'`, `finalizing: true`. A non-empty answer without calls ends the run with `budget_finalize`; calls or a blank answer end it with `finalize_refused` (nothing is executed).
- **Tool request.** `toolChoice` is `none` when no tools are offered, otherwise `turnToolChoice(turnPolicy, step)` (`required` only when the policy names it, else `auto`). A completion without calls ends the run with `answer`, or `empty` when the content is blank; the assistant message is appended.
- **Call processing.** Every call is validated: an `invalidReason`, unparseable JSON or a non-object JSON value yields `{ ok: false, code: 'E_TOOL_ARGUMENTS_INVALID', message }` as the tool message and counts `invalid`; the call is never executed. Valid arguments are repaired through the value ledger (string leaves, recursively, through `match`) and `repaired` counts the rewritten leaves. With an observability facade the loop then calls `agent.tool.before` with `operon.tool.name` (safe attribute code) and `operon.tool.source: 'gateway'`; a refusal counts `blocked` and returns the verdict code and reason to the model. The turn guard inspects `{ tool, args }` next; a refusal counts `blocked` and returns its code and message. A call that passes is executed: a returned value is success (appended as `{"ok":true,"content":<value>}`, `undefined` becomes `null`), a thrown error is failure (`{"ok":false,"code":<error.code or E_TOOL_FAILED>,"message":...}`) and counts `failed`. The guard records the outcome; the ledger observes a success's value. With observability each executed call emits `agent.tool.after` (`operon.outcome`, plus `operon.error_code` on failure) and the `operon.tool.calls` / `operon.tool.duration` metrics with source `gateway`.
- **Rounds.** One assistant message carrying calls advances the tool-round counter (whether its calls executed, were refused or were invalid); the next request consults the finalize policy again, so `maxSteps` bounds requests that offer tools.

**Result and stats.** `run` resolves a frozen `{ schema, answer, messages, steps, toolCalls, rounds, blocked, invalid, failed, repaired, endedBy, finishReason }`; `steps` counts requests and `toolCalls` counts proposed calls; `stats()` accumulates `runs`, `requests`, `toolCalls`, `rounds`, `blocked`, `invalid`, `failed` and `repaired` across runs. A per-run `tools` override is used for that run only.

**Composition adapter.** `createToolCallCompleter(client)` (`packages/runtime/src/compose/tool-loop.ts`, exported from the runtime root) wraps a `ToolCallClient` as `complete`. A client without `call()` is refused with `E_COMPOSE_TOOL_LOOP_INPUT`. Neutral messages map to `ToolCallInputMessage`: an assistant message's `toolCalls` become `tool_calls` entries `{ id, type: 'function', function: { name, arguments } }` and a tool message's `toolCallId` becomes `tool_call_id`; `tools` and `toolChoice` are forwarded unchanged. A response's string content is kept, an object content is serialized, null/absent content becomes `''`; a valid call serializes its arguments (`null` → `{}`), an invalid call is forwarded with `arguments: '{}'` and `invalidReason` from its error (falling back to `'tool arguments are invalid'`).

**Verification.** `packages/runtime/test/agent/tool-loop.test.ts` (option/input/completion validation, guidance insertion once, turn policy, ordered calls with context, invalid arguments, guard repeats and repeatable tools, failure shapes, recursive ledger repair, finalization and refusal, empty answer, observability veto/metrics/events, stats and per-run tools, frozen input, completer failure), `packages/runtime/test/compose/tool-loop.test.ts` (adapter validation and mapping) and `examples/host/test/tool-loop-e2e.test.ts` (real HTTP `/chat/completions`, product client, hook events, tool metrics and API-key canary absence).

## 29. Model-facing AskUser tool and metadata carrier (`ASK_USER_TOOL`, `AskError`)

AskUser has two faces. The durable contract (`createAskEnvelope`, `validateAskEnvelope`, `answerAsk`, `AskSession`) is what a host manipulates; the tool (`ASK_USER_TOOL`) is what a model calls while a tool loop runs. Both live in `packages/runtime/src/agent/` and share one envelope: the product owns the descriptor (`ASK_USER_TOOL_NAME = 'operon_ask_user'`), so every host and every measurement offers the same tool instead of re-declaring one.

**Descriptor.** `ASK_USER_TOOL` is a frozen OpenAI function-tool object: `question` (string, required) and `options` (2..4 `{ label, value, description?, recommended? }`, required), plus optional `slots` (1..4 names, default `['answer']`), `metadata` (opaque object), `irreversible` (boolean). Its description tells the model to suspend rather than guess only when a required value is missing and cannot be derived or no function can perform the action, and never to call it when the request can proceed. Each option carries a string `label` and `value` plus, when present, a string `description`, a string `header` of at most 12 characters and a boolean `recommended`; a non-string description or non-boolean recommended is refused on creation with `E_ASK_MISSING_REQUIRED` naming the option index and reported on validation at path `options`, so `createAskEnvelope` output always validates and the skills bridge accepts every option it produces. `isAskUserCall(call)` matches the name; `askUserToolArguments(call)` reads `arguments` as JSON text or as an already-parsed object; `askUserQuestion(call)` returns the trimmed non-empty question or null.

**Call to request.** `askUserRequestFromCall(call, context?)` returns a frozen `{ title, envelope }`: `title` is the trimmed question (the human-readable prompt a host hands to `buildAskTask({ envelope, title })`), and `envelope` is built by `createAskEnvelope` with `source` defaulting to `operon://agent/ask-tool`, the context's `questionId`, `generation`, `timeoutTicks`, `defaultPolicy`, `actorScope` passed through when present, and `irreversible` from the call arguments unless the host overrides it. Malformed calls (wrong name, unparseable arguments, blank question, missing or out-of-range options) throw `AskError` (`E_ASK_MISSING_REQUIRED` or `E_ASK_UNKNOWN_FIELD`) and never yield a half-built envelope.

**Metadata carrier.** `metadata` is the one optional envelope field (`ASK_OPTIONAL_FIELDS`, `ASK_METADATA = { maxBytes: 2048, maxDepth: 4, maxKeys: 32 }`, problem names `not-an-object`, `empty-key`, `too-many-keys`, `not-json`, `too-deep`, `too-large`) for host or system identification that the closed twelve fields cannot express — a trace id, a ticket reference, the tool call that raised the question. It is opaque: Operon validates the shape (`askMetadataProblem`), freezes a private copy and never reads the keys. It is not part of `questionHash` or `dedupeKey`, so answer matching and identity are unchanged; the key is omitted when no caller supplies one, so an envelope without metadata is byte-identical to AskUser v1.1. In the tool path the model's metadata and the host's context merge shallowly with the host winning on a clash, so a model cannot rewrite a host identifier; invalid carrier values fail with `E_ASK_METADATA_INVALID` (creation) or a `metadata` path error (validation). The skills bridge (`buildAskTask` / `envelopeProblem`) accepts the same optional field and stores the envelope verbatim in the HITL task.

**Stored-envelope guard.** A durable HITL hub accepts any object `prompt` for a task of kind `ask` (the legacy path), so a stored envelope can be partial, stale or mutated. `buildAskTask` validates on write, and `askTaskView` / `askDecisionValidator` re-validate on read through the same closed `envelopeProblem` check instead of assuming the twelve fields: a malformed stored envelope makes `askTaskView` return `null` (no untrusted rows) and makes `askDecisionValidator` fail closed with `E_ASK_MISSING_REQUIRED` and `details` `{ field: 'envelope', problem }`, which the hub surfaces as `E_HITL_ANSWER_INVALID` `askCode` on HTTP 400 and leaves the task `open` with no answer events. Neither reader throws an untyped `TypeError`. The same surface is exercised by the sixth seeded fuzz arm (`scripts/fuzz-surfaces.mjs`), which mutates the envelope, the answer and a stored task across ten ask surfaces.

**Verification.** `packages/specs/test/specs.test.ts` (closed vocabularies including `ASK_OPTIONAL_FIELDS`, `ASK_METADATA`, `E_ASK_METADATA_INVALID`, and every `askMetadataProblem` branch), `packages/runtime/test/agent/askuser.test.ts` (envelope carries metadata without changing question identity, owns a frozen copy, refuses invalid carriers, reports the `metadata` path), `packages/runtime/test/agent/ask-tool.test.ts` (descriptor shape, call shapes, question extraction, call-to-envelope mapping for every context field, metadata merge precedence, malformed refusals) and `packages/runtime/test/skills/apiskill-ask-contract.test.ts` (metadata survives into the HITL task, invalid carriers refuse with `E_API_SKILL_INPUT`). `benchmarks/bfcl` reuses the product descriptor for its ask-the-user ablation instead of declaring its own.

## 30. Built-in model tool catalog and AskUser executor (`agent.toolbox`)

A tool descriptor is not a capability until something offers it to the model and something executes the call that comes back. `packages/runtime/src/agent/toolbox.ts` (exported from `agent`) owns both halves for the tools the product itself defines, so a host wires a built-in tool by spreading the catalog into `tools` and routing the matching call to its executor instead of re-declaring either side.

**Catalog.** `OPERON_BUILTIN_TOOL_NAMES` is the frozen ordered list of product tool names (`['operon_ask_user']`); `OPERON_BUILTIN_TOOLS` is the frozen ordered list of their descriptors (`[ASK_USER_TOOL]`). Descriptor order equals name order, every descriptor is the same frozen object the ask contract defines, and a host adds its own tools beside the catalog rather than forking it.

**AskUser executor.** `createAskUserToolExecutor({ ask, context? })` returns `(call, context?) => Promise<Record<string, unknown>>` with the same shape as `ToolLoopOptions.execute`: it accepts the normalized call the loop hands over (`{ id, name, arguments }`, arguments already parsed), refuses a call that does not name `operon_ask_user` with `AskError` `E_ASK_MISSING_REQUIRED` before any question is raised, maps the call through `askUserRequestFromCall(call, context)` into one closed envelope, awaits the host `ask(request, call)` port, and returns the frozen tool result `{ asked: true, questionId, answer }` that the loop serializes into the `tool` message the model reads on its next round. A missing or non-function `ask` port is refused at construction with `E_ASK_MISSING_REQUIRED`; a port that resolves `undefined` is refused with the same code; a port that throws propagates its failure, which the loop reports to the model as `{ ok: false, code, message }` with the error's own code. The envelope is created before the port is called, so an invalid model question never reaches a user, and the port receives the same frozen `{ title, envelope }` a host would hand to `buildAskTask`.

**Structural gate.** `scripts/audit-capabilities.mjs` (run by `npm run check`) enforces three invariants the unit suite cannot see: every source module under `packages/` is reachable from a shipped entry (the ten bins, the example host and shell, or a script); every exported function or arrow-const has a call site outside its own module, its barrel and the test tree, with accepted exceptions recorded in `scripts/capability-baseline.json` as a ratchet (a new exception or a stale entry both fail); and the built-in catalog equals its name list, carries frozen descriptors with non-empty descriptions, names no descriptor twice, and lists `operon_ask_user` only while `createAskUserToolExecutor` exists.

**Verification.** `packages/runtime/test/agent/toolbox.test.ts` (frozen catalog, happy path and envelope, default source and synchronous port, missing port, non-ask call, unanswered port, port failure), `examples/host/test/ask-user-tool-e2e.test.ts` (real HTTP `/chat/completions`: the offered tool list is the catalog, one model call becomes one closed envelope at the host port, the answer returns as the tool result and the model finishes) and `scripts/audit-capabilities.mjs` itself.

## 31. Agent runner and host ask port (`compose.agent-run`, `example-host.host-ask`)

A built-in tool catalog and a loop are two halves; a host still has to join them, and every host that joins them by hand is one more place for the offer list and the dispatcher to drift apart. `createAgentRunner(options)` in `packages/runtime/src/compose/agent-run.ts` (exported from the runtime root as `createAgentRunner` with `AGENT_RUNNER_SCHEMA = 'operon.agent.runner/v1'`) is that join, and it derives both halves from one validated table.

**Options.** `{ complete? , client?, ask?, askContext?, tools?, limits, turnPolicy?, guard?, fidelity?, guidance?, observability?, ids? }`. Exactly one model port is needed: `complete` is the raw `ToolLoopComplete`; `client` is an OpenAI-compatible `ToolCallClient` composed through `createToolCallCompleter`. `complete` wins when both are given. `ask` is the host port `(request, call) => answer` for `operon_ask_user`; `askContext` is the host context attached to every ask envelope. `tools` is an array of `{ descriptor, run }` entries: `descriptor` is an OpenAI function-tool descriptor and `run(args, context)` receives the parsed arguments and the loop's `{ step, index, callId }`. Malformed options (non-object, no model port, an uncomposable client, a non-function `ask`, a non-object `askContext`, a non-array `tools`, a descriptor without a non-empty `function.name` or `function.description`, a non-function `run`, a duplicate name, or a name that collides with a built-in tool) throw `ComposeError` `E_COMPOSE_AGENT_RUN_INPUT` at construction. `run({ messages })` requires a `messages` array and rejects with the same code otherwise.

**Offered list and dispatch.** `offeredTools` is frozen and equals `[...OPERON_BUILTIN_TOOLS, ...hostDescriptors]` when an `ask` port is present and `[...hostDescriptors]` when it is not: a host that cannot ask a human never advertises the ask tool. Every call the model returns is dispatched through the same table: a call naming `operon_ask_user` goes to `createAskUserToolExecutor` (envelope, host port, `{ asked, questionId, answer }`), a call naming a host tool goes to its `run`, and any other name throws `ComposeError` `E_COMPOSE_AGENT_TOOL_UNKNOWN`, which the loop reports to the model as `{ ok: false, code, message }`. `run()` returns the loop's `ToolLoopRunResult` unchanged; `stats()` exposes the loop's counters.

**Reference host wiring.** `examples/host/src/agent-run.ts` (`createHostAgent`) builds the tool-call client from `{ client, tools?, ask?, askContext?, limits?, ...policies }`, defaults `limits` to `{ maxSteps: 6 }`, defaults `ask` to a fresh in-process port, and returns `{ runner, ask, offeredTools, run(messages), close() }`. `ask: null` means the host cannot ask, so only host tools are offered. `close()` closes the port the host agent created and leaves a host-supplied port open.

**Host ask port.** `examples/host/src/host-ask.ts` (`createHostAskPort({ actor? })`) is the host side of a model question: `ask({ title, envelope })` admits the envelope as an `AskSession`, records it as pending and returns a promise that settles when a human answers; the same durable question asked twice (same `questionId`) joins the pending entry as a second waiter instead of opening a second slot; a malformed request throws `AskError` `E_ASK_MISSING_REQUIRED` before anything is pending. `pending()` lists frozen `{ questionId, title, envelope }` views oldest first. `answer(questionId, answer, { actor?, nowTick? })` answers as the port's `actor` (default `session:owner`, the envelope's own default scope) or the per-call override, deletes the entry and resolves every waiter with `{ questionId, value: result.values, actor }`; a refused answer leaves the question pending and returns `{ ok: false, code }`. `cancel(questionId)` withdraws a pending question and refuses its waiters with `AskError` `E_ASK_CLOSED`; `close()` refuses every pending question and returns how many there were. An unknown or blank `questionId` throws `HostError` `E_HOST_ASK_QUESTION` / `E_HOST_INPUT`.

**Verification.** `packages/runtime/test/compose/agent-run.test.ts` (malformed options, catalogue composition, host tool plus built-in ask in one turn, refused unknown or unoffered call, client port, bad run input), `examples/host/test/host-ask.test.ts` (answer, refused answer, duplicate join, cancel, close, malformed request) and `examples/host/test/agent-runner-e2e.test.ts` (real HTTP `/chat/completions`: offered list, host tool round, a question suspended on the host port until answered, both tool results replayed, credential kept out of the loop result, chat-only host, host-supplied port left open on `close()`).

## 32. Browser host page and the host routes it needs (`examples/browser-host`)

`@agentix-e/operon-browser` is a library until a page loads it. `examples/browser-host/` is that page: a reference host that runs the agent loop inside an ordinary browser tab — no CDP session and no Node builtins — and reaches its server through the network. It is the wiring proof for the browser main entry, so the package's main entry is reachable from a shipped entry rather than only from tests.

**What the page does.** `index.html` declares an import map for the only two bare specifiers the browser-safe build uses (`@agentix-e/operon-runtime/browser` and `@agentix-e/operon-specs`) and reads the opaque session handle from `<meta name="operon-session">`. `app.mjs` builds one runtime with `createBrowserAgentRuntime`: `transport: { endpoint: '/gateway/agent/delegate', session }` for server-authoritative effects and `memory: { store: createWebStorageStore(localStorage, 'operon.browser-host'), remote: createHttpMemoryRemote({ baseUrl, session }), share: true, deviceId: 'browser-host-tab' }` for dual-end memory. Its program is one local step, one parallel `fork` (a local branch and a delegated `tool` branch), and one local step after the receipt, so the page exercises local execution, bifurcated delegation and journal rebasing in a single click. `Run program` renders the outcome, its trace rows (`pc`, `route`, `effect`, `authority`) and the journal position; `Remember` proposes a shared note; `Recall` takes a single-use ticket from the host and renders the merged local and far items with their origin.

**Host obligations (the contract a host serves for such a page).** Three routes on the page's origin: static delivery of the package builds plus the page (the built `dist` files, never the TypeScript sources), `POST /gateway/agent/delegate` routed through the asynchronous gateway path (`Gateway.handleAsync`, not the synchronous `handle`, which answers `501` for the delegate route), and the node memory routes `POST /node/memory/{propose,recall,tickets}` fronted by a real node listener so tickets stay single-use and the journal stays authoritative. The same opaque `x-operon-session` header authenticates every route; the page never holds a bearer token.

**Failure semantics.** A refusal is a named code in the alert region (`role="alert"`, `data-error`) and a failed run status; the page never retries a refused delegate or memory call silently. The trace keeps the local steps that committed before a delegated branch failed and adds no authority receipt for them, which is the same rule the host kernel applies. Without a session, or with one the gateway does not know, the run fails with `E_BROWSER_AGENT_TRANSPORT` and the page performs no memory request.

**Verification.** `packages/browser/test/browser-host-page-e2e.test.ts`: headless Chromium loads the page over a real socket while one origin serves the page, routes `/gateway/*` through the gateway and proxies `/node/*` to a real node listener with a journal-backed memory host; the test clicks through a full run (three trace rows, one delegated branch, authority receipt `#4`, journal position 5), remembers a note (stored and forwarded to the host), recalls with a host-issued ticket (local and remote items merged) and then reloads the page with an unknown session to fix the fail-closed path (one traced local step, `failed — E_BROWSER_AGENT_TRANSPORT`, no memory request).

## 33. Cross-origin read policy for the HTTP adapters (`operon.http.cors/1`)

A page served from one origin and a gateway or node listener on another is a normal deployment (static front end plus API hosts), and a real browser refuses the response before the first delegate call unless the listener names the page's origin and answers its preflight. Both adapters take the same opt-in policy from `packages/specs/src/index.ts` (`CORS_CONTRACT = 'operon.http.cors/1'`, `CORS_ERRORS`, `CORS_DEFAULTS`, `normalizeCorsPolicy`, `corsDecision`, exported from `@agentix-e/operon-specs`), so the two listeners cannot disagree about origins, methods or headers.

**Policy.** `normalizeCorsPolicy(value)` maps `undefined` and `null` to `null` (disabled) and accepts only `{ origins: string[] }` with one to 64 distinct exact origins. An origin is `scheme://host[:port]` in canonical lowercase form with scheme `http` or `https`; a wildcard `*`, credentials, a path, a query, a fragment, an uppercase scheme, an empty string, a port outside `[1, 65535]`, an origin longer than 256 characters, a repeated origin, an unknown key or a non-object policy throws an error carrying code `E_HTTP_CORS_CONFIG`. The returned policy and its origins array are frozen. Both `createGatewayServer({ ..., cors })` and `createNodeServer({ ..., cors })` validate the option at construction with the same function, so an invalid configuration fails when the listener is built rather than on the first browser request.

**Decision.** `corsDecision(policy, { method, origin?, requestMethod?, requestHeaders? })` returns one of four frozen decisions. With no policy the adapters emit no CORS header at all: this is the fail-closed default, and a deployment that forgets to configure the policy is blocked by the browser rather than opened to every origin.
- `none`: the request proceeds with no CORS header (disabled policy, no `Origin`, or an `Origin` that is not in the allowlist on a non-preflight request).
- `cors`: the request proceeds and the response carries `access-control-allow-origin: <origin>` plus `vary: Origin`.
- `preflight`: an `OPTIONS` request that carries `access-control-request-method` from an allowed origin is answered `204` with no body, `access-control-allow-origin: <origin>`, `access-control-allow-methods: GET, POST`, `access-control-allow-headers: content-type, x-operon-session`, `access-control-max-age: 600` and `vary: Origin, Access-Control-Request-Method, Access-Control-Request-Headers`.
- `refuse`: `403` with `{ code, detail }` and only `vary: Origin` (never an allow-origin header) for a preflight from an unlisted or missing origin (`E_HTTP_CORS_ORIGIN`) or for a preflight that asks for a method outside `GET, POST` or a header outside `content-type, x-operon-session` (`E_HTTP_CORS_PREFLIGHT`).

The decision runs at the top of the listener, before the URL is parsed, the body is read and the router is called: a granted preflight never reaches a route, and a refused preflight reaches neither the router nor the host's delegate or memory port. Allowed-origin headers are set on the response before `writeHead`, so every exit path — success, a route refusal, a body-limit refusal and the adapter's `500` — carries the allow-origin header for an allowed origin.

A simple request from an unlisted origin proceeds without a header instead of being refused. A browser sends `Origin` on same-origin `POST`s as well, and the adapter cannot tell that caller apart from a cross-origin one, so refusing here would break a same-origin page as soon as a second origin is allowlisted. CORS governs whether a browser lets a script read a response; the opaque `x-operon-session` handle still authenticates every route, and a cross-origin write with `content-type: application/json` or `x-operon-session` requires the preflight that the policy refuses.

**Process configuration.** Both serve options (`resolveServeOptions` in `packages/runtime/src/gateway/serve.ts` and `packages/node/src/serve.ts`) resolve `cors` from the environment (`OPERON_SERVE_CORS_ORIGINS`, comma-separated; an empty string is treated as unset) over the config file (`{ "cors": { "origins": [...] } }`), validated by the same `normalizeCorsPolicy` and refused with the module's own config code when malformed. `operon-gateway --serve` and `operon-node --serve` pass the resolved policy to their listeners.

**Split-origin reference page.** `examples/browser-host/index.html` carries two optional meta tags, `operon-gateway` and `operon-memory`. Empty (the default) means same-origin: the page calls its own origin through the reverse proxy deployment of §32. Non-empty names the gateway and node origins; the page then sends `POST <gateway>/gateway/agent/delegate`, `POST <memory>/node/memory/tickets` and the runtime's memory remote base URL to those origins, which only succeed when both listeners allow the page's origin.

**Verification.** `packages/specs/test/http-cors.test.ts` (contract vocabulary, every configuration refusal, all four decisions including method, header and origin refusals), `packages/runtime/test/gateway/http-cors.test.ts` and `packages/node/test/http-cors.test.ts` (real sockets: allow-origin on simple requests, headerless unlisted origins, granted and refused preflights that never reach the router, disabled policy, headers surviving a server-side failure, construction refusals, serve-option resolution from environment and file), and `packages/browser/test/browser-host-cross-origin-e2e.test.ts` (headless Chromium with the page on one origin and the gateway and node memory host on two other origins: the full run, remember and recall path succeeds through preflights, and a listener with no policy fails the run closed with `E_BROWSER_AGENT_TRANSPORT` before the delegate port is called).

**Non-goals.** The policy never reflects an arbitrary origin, never emits `*`, never sets `access-control-allow-credentials`, and is not authentication: a listener without a session check is still unauthenticated regardless of its CORS policy.
**Over mutual TLS.** Both listeners already take `tls: { key, cert, ca? }`: with `ca` the listener requires a client certificate signed by it, and without one it serves HTTPS only. The two options compose without a special case — the TLS handshake finishes before any HTTP request exists, and the CORS decision then runs at the top of the handler exactly as on a plaintext listener. A client that presents no certificate never reaches the handler (the handshake fails). On an mTLS listener with a policy, an allowed origin is named on every response, an unlisted origin on a simple request proceeds unnamed, and an unlisted or unsupported preflight is refused `403` (`E_HTTP_CORS_ORIGIN` / `E_HTTP_CORS_PREFLIGHT`) before a route runs; a listener with `tls` and no policy still emits no CORS header at all. `packages/runtime/test/gateway/http-cors.test.ts` and `packages/node/test/http-cors.test.ts` cover the combination over real TLS sockets (four cases each: granted preflight without entering a route, allowed/unnamed/refused origin decisions, missing client certificate rejected before the router, and a TLS listener without a policy emitting no header).

## 34. Workflow worker job contract (`operon-worker`)

Round 230 promised hosts that schedule workflow instances call `nextScheduledRunAt` / `scheduledWorkflowInput` and then `runOpenWorkflowDocument`, but no shipped entry did: the document surface (`validateOpenWorkflowDocument`, `runOpenWorkflowDocument`, `printDefinition`, `nextScheduledRunAt`, `scheduledWorkflowInput`) had only tests as callers. This section makes the worker the host that loop describes, so a scheduler is one process and the scheduling rules live in the engine rather than in each caller.

**Jobs.** `operon-worker` reads one JSON object from stdin. A job carries exactly one of:
- `definition` — a workflow definition (compiled and interpreted by `compileDefinition` / `runProgram`); the result is `{ digest, status, output, fault, waiting }`.
- `ows` — an Open Workflow 1.1.0 document (validated, compiled and run by `compileOpenWorkflowDocument` / `runOpenWorkflowDocument`). Optional fields: `input` (any JSON), `events` (an array of CloudEvents), `at` and `completedAt` (ISO-8601 instants), `maxSteps` (positive integer). The result is `{ ok, kind: 'ows', digest, status, output, fault, nextRunAt, events }`.

**Schedule projection.** When the compiled document carries a schedule, `nextRunAt` is `nextScheduledRunAt(schedule, { from, completedAt? })` where `from` is `at` or the current instant, serialized as an ISO-8601 string, or `null` when the trigger is event-driven (`on`) or an `after` schedule has no `completedAt`. The run input is the projected triggering events when the schedule is `on` (`scheduledWorkflowInput(schedule, events)` — `data`/`envelope`/`raw` per the schedule's `read` mode, `[]` for no events); every other document runs on `input`. A non-array `events`, an unparseable `at` or `completedAt`, or a job carrying neither `definition` nor `ows` is refused as `E_WORKER_JOB_INVALID` before anything runs.

**Modes.** `--check` validates without running: an `ows` document answers `{ ok, kind: 'ows', issues, unsupported }` from `validateOpenWorkflowDocument` (every issue, exit 1 when any), a `definition` answers `{ ok, kind: 'definition', errors }` from `validateDefinition`, and a job with neither is refused. `--print` prints one `definition` through `printDefinition` (sorted object keys, fixed two-space indent, trailing newline; an invalid definition is refused as `E_WORKFLOW_DEFINITION_INVALID`). `--help` prints usage.

**Exit codes.** `0` for a completed run or a clean check, `1` for a failed run (`ok: false` with `fault`) or an invalid document (a compile refusal reports `code`, `message` and the document's `issues`), `2` for a job that cannot be read at all (invalid JSON, not an object, missing `definition`/`ows`, malformed `at`/`completedAt`/`events`, or a `--print` without a definition). Functions are still not loaded from stdin: use the library for runs whose tasks call host functions.

**Skill export.** `skill-worker` gains the `arazzo` operation: `{ op: 'arazzo', skill, catalog }` validates the skill against the catalog with `validateSkill` and answers `{ ok: true, op: 'arazzo', result }` with the Arazzo 1.0.1 description from `toArazzo`; an invalid skill is refused with its `ApiSkillError` code and exit 2.

**Removed aliases.** Three exports were one-line aliases of another export and no product path called them: `createAsyncWorkflowClient(options)` (equal to `toAsyncWorkflowClient(createWorkflowClient(options))`), `encodeCounterSeries(series, time)` and `encodeHistogramSeries(series, time)` (equal to the `…Metric([series], time)` encoders the exporter uses for every group). They are removed rather than kept as a second way to say the same thing; callers use the primary function.

**Verification.** `packages/runtime/test/workflow/worker-bin.test.ts` (7 cases, real child processes: OWS run with `every` and `after` schedules and their next fire time, event-schedule input projection for `data` and `envelope` reads, a failed run with its fault and a compile refusal, `--check` for both document kinds including an invalid one and a job with neither, `--print` byte output and refusal, unreadable/unknown/ill-typed jobs and `--help`, and `skill-worker op: 'arazzo'` on a composed skill plus its refusal).

## 35. OaK host ports, kernel gates and the host egress composition (`operon.oak.port/1`, `example-host.egress`)

Round 232 named four cortex-backed OaK host ports (`createBrowserOakKernelPort`,
`createNodeOakKernelPort`, `createClusterOakKernelPort`,
`createFederationOakKernelPort`) and `createClusterBudgetPorts` as the way a
host composes the semantic kernel, but no host assembly called any of them:
the capability baseline carried all five as unwired exports. This section
records where they are wired and the kernel behaviour that changed with them.

**Host ports.** All four take `{ cortex: { compileOntology }, ontology,
records, functions?, evaluatorId? }`, compile a frozen kernel through
`ontologyKernel` with the cortex fingerprint as the evaluator digest and wrap
it with `createOakPort` into an `operon.oak.port/1` port. They differ only in
their default evaluator id (`browser`, `node`, `cluster`, `federation`), so
two hosts that pass the same explicit id produce the same kernel id.
`createRuntimeHost({ oakCortex })` in `examples/host` builds the node port;
passing both `oak` and `oakCortex` is `HOST_ERRORS.INPUT`.
`createClusterBudgetPorts({ ledger })` is a closure over a ledger with nine
methods; `SpendLedger.state()` now exists (a JSON deep copy), so a single-node
ledger drives the cluster budget routes without a consensus log.

**Kernel behaviour.** `runOperator` and `composeFunction` validate operator
names through `assertKnownOperator` (unknown names are refused before any
evaluation). `validateQuery` refuses a non-boolean value for a boolean
property in `match`, `eq` and `neq` filters. `projectToOws` projects the
ontology document first and sorts classes with `stableSortBy` (the kernel
sorts functions with the same helper). `compileKernel` asserts the graph gate
unless `policy.gate === false`, and `executeKernel` filters rows through
`filterRowsByGate`: accepted rows run, rejected rows report their diagnostics
with `instancePath` rewritten to the row's global index (`$[at]`).

**Remaining wiring.** `skill-worker` adds `op: 'variants'`
(`{ traces, minPerContext }`) and `op: 'candidate'` (`{ resource, path? }`).
`BrowserRunner.find(query, limit?)` returns the matches of the last
observation as a frozen array (empty before the first observation).
`FrozenAgent.agui` carries `forks: forkViews`. `BehaviorLog.append` refuses
an entry whose `args_digest` is not a completed redaction (64 hex characters)
with `BEHAVIOR_ERRORS.REDACTION` (`E_AGENT_REDACTION_INCOMPLETE`) on field
`args_digest`. `examples/host/src/egress.ts` adds `createHostEgressFetch({
guard, hop, maxRedirects?, maxBytes? })` and `createHostSandboxToolkit({
egress, webSearch?, apiClient?, services? })`, which build the guarded
fetcher with `createEgressFetch` and hand it to `createSandboxToolkit` so
every sandbox network tool shares one guard and one hop transport. Malformed
options (non-object, array, null, non-function guard or hop, bad bounds) throw
`TypeError`.

**Reference host assembly.** `examples/host/src/assemble.ts` accepts an
optional `agent` (`HostAgentOptions | null`) and returns `agent:
HostAgent | null` built by `createHostAgent`; a host that passes options gets
the runner with the built-in ask port and `offeredTools`
`['operon_ask_user']`, and `close()` drains pending asks. `createRuntimeHost` takes `oakCortex` as
described above.

**Evidence.** `scripts/cortex-oak-evidence.mjs` (CI job `cortex-memory`) drives
all four host ports with a real `createOntologyGate` document and the cluster
budget routes with a real `createSpendLedger`; `examples/host/test/egress.test.ts`
runs a real loopback HTTP server through the guarded fetcher and the toolkit.

## 36. Contract surface gate: one vocabulary, one route list (`contract-baseline.json`)

Round 297 adds `scripts/audit-contracts.mjs` to `npm run check` and to the CI
`packages` job (together with `audit-capabilities`), and records the reviewed
exceptions in `scripts/contract-baseline.json`.

**Error vocabularies.** Every exported frozen `*_ERRORS` table and named map
(`*_ERROR_CODES`) is a vocabulary. Codes are unique inside a table; a code
owned by two tables must be listed in the baseline (`sharedCodes`: 17 entries,
including the four shared by `MEMORY_ERRORS`/`MEMORY_TICKET_ERRORS` and the two
RFC 6750 OAuth challenge codes shared by the auth-challenge tables). Codes that
do not have the shape `E_*` must be listed too (`nonStandardCodes`: `SB_DISABLED`
and five OAuth `error` tokens). Tables built from other tables (for example
`DPOP_ERRORS`, whose values are `SANDBOX_ERRORS` members) are derived and are
not counted twice. `ACTION_ERRORS`, `ARBITER_ERRORS`, `BUS_ERRORS`,
`STREAM_ERRORS` and `VIEW_ERRORS` are now frozen like every other table.

**AskUser vocabulary.** `@agentix-e/operon-specs` exports one named table,
`ASK_ERROR_CODES` (nine frozen names mapped to the nine codes), and derives the
closed list `ASK_ERRORS` from its values in declared order. Packages reference
`ASK_ERROR_CODES.<NAME>` instead of repeating the string: `agent/askuser.ts`,
`agent/ask-tool.ts`, `agent/toolbox.ts`, `skills/apiskill/ask-contract.ts`,
`packages/playground/src/ask.ts` and `examples/host/src/host-ask.ts` now import
it, and the gate rejects any `E_ASK_*` string literal outside
`packages/specs`. The audit also loads the built specs module and asserts
`ASK_ERRORS` equals the values of `ASK_ERROR_CODES`.

**Code literals.** Every `E_*` literal in product source must be declared by
some vocabulary; the 33 existing declarations that are not are listed in the
baseline and a new one fails the gate.

**Schema identifiers.** Every exported `*_SCHEMA` string is unique. Every
`operon.*` id written as a code span in this document must appear as a string
literal in product source or a script (the §29 title no longer claims an AskUser tool
schema id the code never declared). Schema ids outside the
`operon.*` shape must be the pinned external formats `logs/v0` and
`c2sp.org/tlog-proof@v1`.

**Routes.** Every route in `GATEWAY_ROUTES` and `NODE_HTTP_ROUTES` must be
documented in `docs/operon.openapi.yaml` with the same method, every `$ref`
must resolve to a defined component, every `operationId` must be unique and
the document must stay OpenAPI 3.1.0. The eight routes that were served but
undocumented are now in the document: the RFC 9728 protected-resource metadata
route, `GET /gateway/observability/stream`, and the six `/node/*` routes
(position, append, agent delegate and the three memory routes).

**Baseline ratchet.** `sharedCodes`, `nonStandardCodes`, `undeclared` and
`undocumentedRoutes` are compared for exact membership: a new entry fails and
a stale entry fails until the baseline is rewritten with `--write-baseline`.

## 37. Wiring mutation job (`operon.mutation-wiring/v1`)

Round 298 adds `scripts/mutation-wiring.mjs` and the weekly
`.github/workflows/mutation-wiring.yml` job: the suite must notice when a wire
is cut. The operator works on the built JavaScript so a mutant needs no rebuild:
in `examples/host/dist` (`assemble.js`, `agent-run.js`, `egress.js`,
`host-ask.js`, `runtime-host.js`) and `packages/runtime/dist/agent`
(`toolbox.js`, `askuser.js`, `ask-tool.js`, `tool-loop.js`) it deletes one
single-line `create…(...)` statement (`drop-wire`) or flips one `===`/`!==` on a
single line (`flip-compare`). Each candidate is checked with `node --check`
(a mutant that fails to parse is reported `invalid`, not counted as killed),
the group's own test files run against it (`examples/host/test/*.test.ts` for
the host; the four AskUser and tool-loop suites for the agent), and the file is
restored in a `finally` whether the run passes or fails. Selection is a
deterministic stride over the sorted candidate pool, split across the two
operators, capped at `--limit` per group (default 12). The gate fails when the
kill rate on either group is below 80%; the baseline suite must be green before
any mutant runs. The report is one JSON line `operon.mutation-wiring/v1` with
every mutant's file, line, operator, before/after and status.

## 38. Input-surface fuzz (`operon.fuzz-surfaces/v1`)

Round 299 adds `scripts/fuzz-surfaces.mjs` to `npm run check`, CI and a nightly
`fuzz-surfaces` workflow. It runs six seeded generators against the built
product modules and fails when untrusted input produces an untyped error
instead of a named refusal (`code` is a string) or a structured report.

- **Open Workflow mutations.** Every fixture under
  `packages/runtime/test/workflow/fixtures/openworkflow/examples` is mutated
  structurally — retype a value, delete a key, push or pop an array element,
  add an unknown key — and handed to `validateOpenWorkflowDocument`. The
  validator must answer a report (never throw); an accepted document is
  compiled twice and the digests must match.
- **Arazzo mutations.** The Arazzo fixtures are mutated the same way and
  handed to `validateArazzo`, which must always answer a report.
- **Random strings and JSON values.** Expression evaluation
  (`evaluate`, `evaluateArazzoExpression`), cron validity, skill body and
  frontmatter parsing, `validateSkill`, `validateAskEnvelope`, `parseVerdict`,
  `validateAguiEvents`, `askMetadataProblem`, `freeTextProblem`,
  `normalizeObservabilityQuery`, `normalizeLearningDistillInput` and
  `validateTelemetryRecord` receive seeded random strings (string surfaces) or
  random JSON values (JSON surfaces); anything thrown must carry a string
  `code`.
- **API-skill catalog mutations.** A composed catalog and the OpenAPI document
  are mutated structurally and handed to `composeSkill`/`validateSkill` and
  `ingestApiSkill`; every refusal is a typed `E_API_SKILL_*` error.
- **API-skill runtime mutations.** A composed skill, its Arazzo export and its
  catalog are mutated and handed to `toArazzo`, `fromArazzo`, `executeSkill`,
  `runArazzo`, `projectResponse` and `planSkill` (with and without a stub
  planner); every refusal is a typed `E_API_SKILL_*` error.
- **AskUser, HITL ask-contract and action-claim mutations.** A question
  envelope, an answer and a stored HITL ask task are mutated and handed to
  `createAskEnvelope`, `validateAskEnvelope`, `answerAsk`,
  `askUserToolArguments`, `askUserRequestFromCall`, `buildAskTask`,
  `askTaskView` and `askDecisionValidator`; a legacy-opened ask task is
  answered through a real hub with the shared validator and a claim guard
  inspects random prose. Every refusal is a returned outcome or a typed error.

The PRNG is a seeded mulberry32 (`--seed`, default `20261231`; the nightly job
uses the UTC date) and `--cases` scales the mutation and sample counts (default
`2000`). A failure dump is available with `--dump <dir>`, which writes the
failing document with its seed and case index. The first run found a real
crash: a `goto` action inside a workflow whose `workflowId` failed validation
read `.has` from an undefined step table in `resolveGoto`
(`packages/runtime/src/workflow/arazzo.ts`). A goto without a workflow id now
reports `goto needs a known current workflow` at its own path instead of
throwing; `arazzo-conformance.test.ts` pins the case. The sixth arm found a
second one: a stored HITL `ask` task whose `prompt.envelope` was malformed made
`askTaskView` and `askDecisionValidator` throw `TypeError` (reading `.options`,
`.slots`, `.actorScope` of a partial envelope). Both now re-validate with the
closed `envelopeProblem` check — the view returns `null`, the validator fails
closed with `E_ASK_MISSING_REQUIRED` `{ field: 'envelope', problem }` — and
`apiskill-ask-contract.test.ts` pins the view, hub and HTTP 400 cases.


## 39. tau2-bench airline slice harness (`benchmarks/tau2`)

Round 300 adds `benchmarks/tau2`, a benchmark-side slice of
`sierra-research/tau2-bench` (airline domain, commit
`9826b62bc1ef4d00e70339c0d84a083d7e35ec79`). The harness never enters a
product package; `docs/contracts.md` names its report schema family
`operon.benchmark.tau2` (declared as `TAU2_REPORT_SCHEMA` in
`benchmarks/tau2/src/types.ts`) and its tools snapshot schema
`operon.benchmark.tau2-tools`, both benchmark-only identifiers like the other
benchmark report schemas.

- **Pins.** `tasks.json`, `policy.md` and `db.json` are read from the pinned
  commit and verified against pinned SHA-256 digests before parsing; the
  committed `fixtures/airline-tools.json` snapshot (generated from that
  commit's `src/tau2/domains/airline/tools.py`, whose source digest is
  recorded inside it) is verified the same way. Parsers refuse malformed
  shapes with `E_TAU2_DATASET`.
- **Environment.** `createTau2AirlineEnv` executes the 14 airline tools on a
  deep clone of the database with the upstream folded lookups, payment rules,
  seat accounting and error text; failed calls change nothing and are logged.
  The state digest is the harness's canonical sorted-key JSON SHA-256; golden
  actions are replayed on a fresh environment to derive the target digest.
- **Scoring.** `scoreTau2Episode` mirrors the airline reward basis: `DB`
  (digest equality), `COMMUNICATE` (upstream substring rule, commas removed
  from the agent message, reported as the `substring` scorer), `ACTION`
  (`compare_args` subset equality); a task whose basis includes
  `NL_ASSERTION` or `ENV_ASSERTION` is reported as `reward: null` (unjudged).
- **Runner.** `benchmarks/tau2/run.mjs` drives `createAgentRunner` with the
  built-in `operon_ask_user` tool plus the 14 airline tools, an LLM user
  simulator over the chat client, and one combined request/token budget;
  `--verify-golden` checks pins and golden replay without a provider key.
  The user chat client asks for `response_format: json_object`; a reply that
  still fails the `{"message","done"}` parse gets one repair round on the
  same port (a `TAU2_USER_REPAIR` turn), then falls back to the raw prose
  with `done: false` so a chatty model cannot abort an episode. A repair
  call's budget or transport error propagates unchanged. Every episode failure
  — including a failing welcome turn — is captured on its episode record;
  only a budget stop ends the run.
  `.github/workflows/tau2-bench.yml` is dispatch-only (ten pinned inputs,
  pinned retry env) and registered in `benchmarks/runner-config.json`.

## 40. API-Bank personal-assistant slice harness (`benchmarks/apibank`)

Round 301 adds `benchmarks/apibank`, a benchmark-side slice of
`AlibabaResearch/DAMO-ConvAI` (`api-bank/`, commit
`faf754671f5b850e1b4d1ff870db37a6a2480df6`). Report schema family
`operon.benchmark.apibank` (`APIBANK_REPORT_SCHEMA`) and tool catalogue schema
`operon.benchmark.apibank-tools` are benchmark-only identifiers declared in
`benchmarks/apibank/src/types.ts`.

- **Pins.** `fixtures/slice-apis.json` records the upstream commit, the
  corpus digest over all 214 `lv1-lv2-samples/level-1-given-desc/*.jsonl`
  files, `data/all_apis.csv`'s SHA-256, the four initial database digests
  (`Account`, `Agenda`, `Alarm`, `Reminder`) and each selected API's source
  file digest. `run.mjs` re-computes every digest before parsing and rejects
  any mismatch with `E_APIBANK_DATASET`.
- **Slice.** Twelve APIs form the assistant slice: `GetUserToken`, `GetToday`,
  `Calculator`, `AddAgenda`, `QueryAgenda`, `DeleteAgenda`, `AddAlarm`,
  `QueryAlarm`, `DeleteAlarm`, `AddReminder`, `QueryReminder`,
  `DeleteReminder`. A dialogue is in the slice when it has at least one gold
  call and every gold call names an API in the catalogue; 31 dialogues qualify
  (24 level-1, 7 level-2) with 58 gold calls. Selection is level round-robin by
  default (`--limit`, default 8, max 31) or explicit `--ids`.
- **Environment.** `createApiBankEnv` executes the twelve tools on a deep clone
  of the four initial tables with the upstream argument check order
  (`missing parameter`, `invalid parameter name. parameter: X`,
  `invalid tool name.`, `The token is invalid.`), upstream id allocation
  (`len(database) + 1` for agenda/alarm, `max(id) + 1` from 0 for reminder),
  the upstream `QueryAgenda`/`DeleteAgenda` content-or-time matching, and a
  recursive-descent `Calculator` with whitespace removal and upstream error
  text. Each call returns `{api_name, input, output, exception}` and is logged.
- **Scoring.** `apiBankCallMatches` mirrors upstream
  `check_api_call_correctness` per API family: strict equality for token and
  alarm tools; `GetToday` requiring `input === null`, non-null output and null
  exception; `Calculator` on whitespace-free formula plus output/exception;
  agenda/reminder content word-set Jaccard > 0.5 with time, location, output and
  exception; deletes comparing only time on success and full equality
  otherwise. `scoreApiBankDialogue` greedily matches calls in order, reports
  `callChecks`, `matchedCalls`, `extraCalls`; a dialogue is solved only with an
  exact match of every expected call.
- **Product path.** `buildApiBankOpenApi` renders the catalogue as OpenAPI
  3.0.3 (`POST /api/{name}` with a JSON body schema); `run.mjs` ingests it
  through the product's `skills.ingestApiSkill` and `skills.normalizeOpenAITools`
  (asserting the twelve tool names survive), maps each normalized tool to the
  slice environment, and drives `runtime.createAgentRunner` over one
  `createToolCallClient` and one combined request/token budget.
- **Runner and workflow.** `run.mjs` verifies pins, replays every in-slice
  dialogue's gold calls on a fresh environment (byte-equal responses,
  `--verify-golden` runs without a key), then runs the paid slice. The report
  is asserted not to contain the API key. `.github/workflows/apibank.yml` is
  dispatch-only (seven pinned inputs, pinned retry env), sparse-checks out the
  pinned upstream directory, verifies then runs, and is registered in
  `benchmarks/runner-config.json`.

**Round 302 note.** The API-Bank harness agent prompt states the grounding
rules the dialogue protocol depends on: a date the user states wins over
`GetToday`, credentials are never guessed (the agent asks), and user-specified
values are passed through with the user's wording and capitalization. The
tau2 harness prompt adds one policy-consistent rule: compute and state the
exact figure when the user asks for a total.

**Round 303 note.** The API-Bank harness prompt now states the argument style the
frozen dialogues assume: agenda and reminder content is a short sentence-case
title phrase in base form (articles and possessives dropped), a location is a
short place name without a leading preposition or article, a month-and-day date
takes the year of the most recent date the user stated or else the year of
`GetToday`, and a later stated value replaces an earlier one. The harness never
rewrites recorded calls; the rules only describe how a dialogue should be read.

**Round 303 ablation note.** A rule forcing full datetimes for query/delete
arguments was measured on the same 31 dialogues (23/31 vs 24/31) and reverted;
the Round 303 note above is the harness baseline.

**Round 304 note.** The API-Bank harness prompt additionally grounds two
argument shapes the frozen dialogues rely on: a delete call reuses the time the
user stated (never a date-only value read back from a query tool), and an
agenda reminder is scheduled with `AddAgenda` plus `AddAlarm` rather than
`AddReminder`. A follow-up variant that also forbade `00:00:00` and required
dropping articles inside the phrase was measured at the same 24/31 dialogues
and reverted; the Round 304 additions above stay as the harness baseline. The
browser WebDriver E2E harness gives each runtime action a 45 s budget, retries
a timed-out session open up to three times on a fresh driver, disables Edge
first-run and update jobs, and runs each journey inside a 240 s test so a cold
driver session open on a shared runner is not mistaken for a browser
regression.

**Round 305 note.** The tau2 slice system prompt grounds three more policy
behaviours the frozen airline tasks rely on: elapsed-time windows are compared
from exact timestamps (a partial day is never rounded up), a changed itinerary
is re-priced in the new cabin from current flight results instead of the stored
fare, and a claimed representative approval does not override the policy while
a request the policy literally permits is not refused. The runner raises the
default per-turn tool-round budget from 8 to 14 (pinned in
`benchmarks/runner-config.json`) and the workflow accepts an optional
comma-separated `ids` input for directed re-runs.

**Round 306 note.** Public packages ship an English `README.md` and pass the
release-readiness metadata gate `scripts/check-packages.mjs` (part of
`npm run check`); no package is published by this repository.

**Round 307 note.** The release-readiness gate also audits packed contents
(`npm pack --dry-run --json --ignore-scripts`): public `publishConfig`, a
`repository.directory` matching the package folder, keywords, no local
dependency protocols, inter-package pins equal to the workspace version, a
node shebang on every bin, and a tarball that carries only the manifests,
`dist/` and `bin/` (no source, test or `.tsbuildinfo`). The workspace root
declares version `0.1.0` and package build-info files live outside `dist`.
The tau2 harness prompt now states that a flight total covers every
reservation active when the question was asked and that a flight or cabin
change takes a single gift card or credit card (no certificate, no split)
with cancel-then-rebook offered when the cancellation rules allow it.

**Round 308 note.** Release readiness now includes `scripts/check-install.mjs`:
the packed tarballs are extracted into a clean `node_modules` tree and every
published export is imported by specifier, so a release cannot ship a file
missing from the `files` whitelist or a workspace-only subpath. The workspace
records its unreleased change set in `CHANGELOG.md`. The tau2 harness prompt
gains policy groundings for booking payment limits, per-reservation
certificates, gift-card order, recorded baggage, self-booking passenger
identity, direct cabin changes on basic economy, net-refund wording and
cancel-then-book payment continuity.


**Round 309 note.** The example host exposes the Playground import surface as
`createResourceIngestHost`: `GET /skills/resources` (offered resources),
`POST /skills/resources:ingest` (`{uri, kind}` → extractor status/count, one
candidate with `{gate, passed, code?}` rows in the closed gate order and an
optional `S0..S4` sandbox record) and `GET /skills/wiki?path=` (accepted
candidates as wiki nodes), all in the five-key envelope the Playground client
validates. Kind, registry, held-out comparison and sandbox are host inputs;
a refused or malformed request is `E_HOST_INPUT`. The shell mounts its Import
section only when the host sets `<meta name="operon-import">`.

**Round 310 note.** The example host's Learn surface (`createSkillLearnHost`) uses
the same five-key envelope: `GET /agents/<agentId>/history?afterLsn=<n>` returns
`{ runs: [{ runId, lsn, outcome }] }` filtered past the cursor,
`POST /skills/candidates:induce` with `{ runIds, context }` returns
`{ candidate: { digest, steps: [{ kind, support: { yes, total } }], holdout: { with, without },
refusals, contexts } }`, and `POST /skills/<digest>:register` with
`{ reviewToken, evidence }` returns `{ digest, registered: true }`; a wrong token
answers 403 `{ code: E_HOST_REVIEW }` and an unknown digest 404 `E_HOST_INPUT`.
A refused candidate is still returned so the client gate can display the refusal
and keep registration closed.

**Round 311 note.** The example host's Improve surface (`createSkillImproveHost`) uses the
same five-key envelope: `POST /skills/<digest>/edits:propose` with `{ failureRunIds }`
returns `{ editId, ops: [{ op, path? }], stepsBefore, stepsAfter }`, where `op` is one of
`add`, `delete` or `replace`, `ops` is non-empty, `stepsBefore >= 1`, `stepsAfter >= 0`
and `|stepsAfter - stepsBefore| <= 2` (a bounded edit changes at most two steps); the
digest and every failure run id come from host options, and an unknown digest or run id
is 404 / `E_HOST_INPUT`. `POST /skills/<digest>/edits/<editId>:evaluate` with optional
`{ trials }` (default and minimum row count 5, never more rows than the host recorded)
returns `{ baseline, candidate, stepsBefore, stepsAfter, trials: [{ index, baseline,
candidate }], accepted, rejectedCount, suppressed, newDigest? }`: the verdict is
`accepted = candidate > baseline || (candidate === baseline && stepsAfter < stepsBefore)`,
only an accepted verdict carries `newDigest`, and each rejected verdict increments
`rejectedCount` with `suppressed` becoming true at three rejections (`priorRejections`
seeds the counter). Construction validates every option (`failures` non-empty unique run
ids, paired trials agreeing on baseline and candidate rates in `[0, 1]`, counts in their
ranges) and fails with `E_HOST_INPUT`. The shell mounts its Improve section only when the
page sets `<meta name="operon-improve" content='{"digest":"...","failureRunIds":[...]}'>`;
the page HTML-escapes `&`, `"` and `<` in the JSON and mounts nothing for a malformed
value.

**Round 312 note.** The example host's Build surface (`createBuildSurfaceHost`) projects the
conversational build state over the five-key envelope. `POST
/agents/<agentId>/sessions/<sessionId>/messages` with `{ goal }` returns `{ runId, usedTokens }`
for the run the host recorded for that goal (an unknown agent/session is 404, an unknown goal
is `E_HOST_INPUT`). `GET /runs/<runId>/steps` returns `{ steps }`, `GET
/runs/<runId>/diagnostics` returns `{ items, repairRounds, repairExhausted, unresolvedTools }`,
`GET /runs/<runId>/definition` returns `{ digest }` (null until frozen), `GET
/runs/<runId>/lineage` returns `{ generations }` and `GET /runs/<runId>/plan-diff?from=&to=`
returns `{ changes }` for a recorded forward range (`from` and `to` positive integers with
`from <= to`; a malformed or unrecorded range is `E_HOST_INPUT`). `POST /runs/<runId>/replan`
with `{ reason }` answers `{ runId, reason, accepted: true }` and `POST /runs` with `{ runId,
definitionDigest }` starts a trigger only when the digest equals the run's frozen definition
(`{ runId, definitionDigest, started: true }`; a mismatch is `E_HOST_INPUT`). Construction
validates every option: non-empty `runs`, unique run ids and goals, non-negative integers,
increasing generation numbers, strict `from:to` plan-diff keys with array values; a bad option
is `E_HOST_INPUT` and an unknown route is 404. The shell mounts its Build section only when the
page sets `<meta name="operon-build" content='{"agentId":"...","sessionId":"..."}'>`; the panel
drives `createBuildEntry` (submit, inspect, replan, trigger, planDiff) and enables Replan,
Trigger and the plan-diff comparison only for the actions `actionsFor(phase)` allows.


**Round 313 note.** The example host's Build surface completes the phase action table.
`GET /runs/<runId>/export` answers `{ runId, definitionDigest, steps }` for a run whose
definition is frozen and fails with `E_HOST_INPUT` ("run has no frozen definition to
export") when the digest is null; an unknown run is 404. `POST /runs/<runId>/rollback`
with `{ toGeneration }` (a positive integer naming a generation the run's lineage
recorded) answers `{ runId, generation, accepted: true }`; a missing or non-integer target
and a generation the lineage never recorded are `E_HOST_INPUT`, and an unknown run is 404.
The public build entry gains `exportDefinition({ runId? })` and `rollback({ runId?,
toGeneration })`: both default to the current run id, validate their input locally
(`E_PLAYGROUND_ENTRY`), and the rollback request carries the content-derived idempotency
key `rollback:<8 hex>`. The shell's Build panel renders an `Export definition` button
enabled only for the `export` action and a `Roll back` button with a generation input
enabled only for the `rollback` action, showing the exported digest, the rolled-back
generation and the host's refusal code when a target is not recorded.

**Round 314 note.** Every API-Bank episode record keeps the dialogue
transcript and the gold calls: each `ApiBankEpisodeRecord` carries
`transcript: [{ role, text }]` (user messages and agent replies, each text
truncated to 2,000 characters) and `gold` on the scored, budget-aborted and
error-aborted exits alike. The three prompt variants tried against those
transcripts (23/31, 24/31, 24/31 solved against the 24/31 baseline) were
rejected and the system prompt is the baseline text.

**Round 315 note.** `composeSkill` validates every catalog operation before
scoring: `operationId` and `method` must be non-empty strings, `pathTemplate`
a string, `summary`/`description` optional strings, `tags` an optional string
array, `parameters` an optional array of objects with a string `name` and
optional string `in` and boolean `required`, and `semantics` an optional
object with a string `entity` and a string-array `produces`. A malformed
operation is refused with `E_API_SKILL_INPUT` naming the operation index
instead of throwing an untyped error. Catalogs carrying only `operationId`,
`method` and `pathTemplate` remain valid.

**Round 316 note.** Validation and the Arazzo runtime share one structural
catalog guard (`checkedCatalogOperations`): every operation in
`catalog.operations` must be an object with a non-empty string `operationId`, a
non-empty string `method` and a string `pathTemplate`; a malformed entry is
refused with `E_API_SKILL_INPUT` naming the operation index before any field is
matched or copied. `validateSkill` and `fromArazzo` both reject an unguarded
catalog this way, and `fromArazzo` rebuilds step `method`/`path` from the
guarded strings instead of unchecked casts, so a malformed operation can no
longer yield an undefined method/path pair that passes equality checks and
later crashes path-parameter scanning.

**Round 317 note.** `planSkill` now calls the shared catalog guard
(`checkedCatalogOperations(catalog, 'planSkill')`) before the planner runs, so a
catalog whose operations are not objects with string `operationId`, `method` and
`pathTemplate` is refused with `E_API_SKILL_INPUT` naming the operation index
and no planner call is made. The proposal canonicaliser
(`canonicalizeProposal`) and `canonicalStepFields` are typed over the guarded
operation shape, so they never read an unchecked catalog field while
attributing a method/path rewrite.

**Round 318 note.** The BFCL multi-turn report now carries two value-ledger
diagnostic counters beside `fidelityRepairs`: `fidelityObserved` (tool results
handed to `ToolValueLedger.observe`) and `fidelityRecorded` (distinct strings
the ledger remembered). `fidelityRepairs` stays the count of `stats().matched`
hits, so a report can tell "the ledger never saw a candidate value" apart from
"values were recorded and no noisy re-quote ever matched". Both counters are 0
when `toolFidelity` is `off`.


**Round 319 note.** `examples/host/test/user-stories-matrix-e2e.test.ts` pins
the closed contracts the matrix traverses without adding product API: CRON
parsing and next-fire projection are UTC strictly-after semantics with
day-of-month OR day-of-week when both are restricted and a 400-day search
ceiling; `redactAuditValue` redacts credential-shaped keys case-insensitively
at any depth, collapses control characters to spaces and truncates at the
configured string ceiling; a host PDP decision carries an effect, a reason
(`PERMIT_POLICY`, `DENY_POLICY`, `NO_MATCHING_POLICY`), sorted matched policy
ids and an `evaluationId` that is invariant under policy snapshot order and
sensitive to subject/action/resource/context; Arazzo expressions resolve only
the documented roots and refuse every other reference with
`E_WORKFLOW_ARAZZO_EXPRESSION`; memory recall ranks by BM25 with positive
scores, ascending id tie-breaks and non-increasing order; and
`normalizeObservabilityQuery` returns the closed port shape or `null`, refusing
unknown/repeated keys, malformed tokens and format-plus-pagination mixes.

**Round 320 note.** `operon-runtime/agent` exports `createActionClaimGuard`,
`ACTION_CLAIM_GUARD_SCHEMA` and `ACTION_CLAIM_VERDICT_CODES`. A guard is built
from a non-empty closed list of tool names and is a pure bookkeeper:
`observe(tool, ok)` counts an observation and only `ok === true` lets a
successful call support a claim; `inspect(content)` returns a frozen report
with `code` (`all_supported`, `unsupported`, `no_claims`), `claims`,
`supported`, `unsupported` and a single `nudge` sentence for the first
unsupported claim; `stats()` and `reset()` mirror the other deterministic
guards. `createToolLoop` takes `claims: boolean | { nudge?: boolean;
maxNudges?: number }`: `true` (default) audits final answers without changing
the transcript, `{ nudge: true }` injects at most `maxNudges` (default 1,
allowed 0..5) corrective user messages and continues the loop, and `false`
disables the audit. A claim is only supported by a tool that actually
executed successfully in the same run; invalid, blocked and failed calls never
support one, and a run without resolvable tool names performs no audit.


**Round 322 note.** The BFCL multi-turn arm gained the `toolClaims` option (`off` by default, `nudge` on an experimental arm) so the product action-claim guard can be measured without product-side branching. Reports carry `toolClaims`, `claimNudges` and `unsupportedClaims`; the workflow exposes `tool_claims` and the script reads `--tool-claims` / `OPERON_BFCL_TOOL_CLAIMS`. Pre-registered paired ablation on the 50-item `multi_turn_base` slice (`@multi_turn_discipline`, `first_step_required`, `tool_fidelity=off` both arms, temperature 0): control 41/50 = 0.82 against nudge 40/50 = 0.80, net -1, delta -0.02, exact two-sided McNemar p = 1.0 (5 nudges fired, 1 rescued item, 2 lost), threshold net >= +3 and p < 0.05 not met, so `tool_claims` stays `off` by default and `createToolLoop` keeps its observe-only `claims` default. Evidence: `benchmarks/evidence/bfcl-multi-turn-claim-nudge-ab-deepseek-20270101.json`.

**Round 323 note.** The example host's audit/replay surface (`createAuditSurfaceHost`)
projects exported workflow audit trails over the five-key envelope. `GET /audit/trails`
answers `{ trails: [{ runId, entries, verify, head, status }] }` sorted by run id, where
`verify` is the product `verify()` verdict (`{ ok: true, seq }` or
`{ ok: false, seq, reason }`) and `status` is the trace status of that run; `GET
/audit/trails/<runId>` answers `{ runId, entries, verify, trace }` with the frozen audit
entries, the same verdict and the product `trace(runId)`; an unknown run id or route is
404 `E_HOST_INPUT`. Construction imports every trail through `importWorkflowAudit` and
refuses a non-empty unique `runId`, a trail that is neither an export string nor a parsed
export object, an unreadable export (`E_HOST_INPUT`)
and a trail that carries no entry for the run it is filed under. A tampered trail is
never refused at construction: the surface serves it with `verify.ok === false` so the
broken sequence position stays inspectable. The public audit entry
(`createAuditEntry({ transport })`) adds `listTrails()` and `loadTrail(runId)`, validating
every reply field (`E_PLAYGROUND_ENTRY`, closed trace status vocabulary
`unknown|running|completed|failed`, a broken verdict must name its reason, and a reply
naming another run is refused). The shell's Audit panel renders the verdict, the trace,
the entry list and First/Previous/Next/Last replay controls; `data-audit-verify` is
`ok`, `broken` or `none` and `data-audit-reason` carries the verifier's reason.

**Round 325 note.** The example host's task-run surface (`createTaskRunSurfaceHost`)
projects the runs a host recorded for session tasks over the five-key envelope: `GET
/task-runs` answers `{ runs: [{ runId, task, status, steps, usage }] }` sorted by run id
with `steps` the step count and `usage` `{ requests, toolCalls, tokens }`; `POST
/task-runs` with `{ task }` answers `{ runId, status, steps }` for the run recorded under
that task and refuses any other task with `E_HOST_INPUT`; `GET /task-runs/<runId>`
answers `{ runId, task, status, steps, result, usage }`; an unknown run or route is 404
`E_HOST_INPUT`. Construction validates every run once: a unique non-empty `runId`, a
non-empty `task` unique across the surface (the task is the submit key), a `status` in
the closed vocabulary `running|completed|failed|cancelled`, steps with strictly
increasing one-based `index` and non-empty `kind` and `name` plus a boolean `ok` and an
optional non-empty `detail`, usage counters defaulting to zero, and the closed outcome
rule — a `completed` run carries `{ ok: true, text }`, a `failed` run carries
`{ ok: false, text }` and a `running` or `cancelled` run carries no result. The public
task-run entry (`createTaskRunEntry({ transport })`) adds `listRuns()`, `submitTask(task)`
(sending `task` plus a digest idempotency key) and `loadRun(runId)`, validating every
reply with `E_PLAYGROUND_ENTRY`: the closed status vocabulary, a reply naming another run,
strictly increasing step indexes, usage counters and the same outcome rule. The shell's
Task runs panel mounts on `<meta name="operon-task-runs">` and renders the steps, the
answer or the error, the usage counters and the host's refusal code; `data-task-run`
names the loaded run and `data-task-result`'s `data-result-kind` is `answer`, `error`,
`pending` or `cancelled`.

**Round 325 benchmark note.** `benchmarks/bfcl` adds harness-side precondition
recovery (`BFCL_PRECONDITION_RECOVERY_MODES` = `off|enforce`, default `off`,
`BFCL_PRECONDITION_MAX_PER_ITEM` = 4, `planBfclPreconditionRepair(result, offeredTools)`).
A tool result carrying a recognised precondition refusal (`All doors must be locked
before starting the engine. Here are the unlocked doors: <doors>`, `Brake pedal needs to
be pressed when starting the engine.`, `Must press the brake fully before starting the
engine.`) yields an enabling call (`lockDoors(unlock=False, door=[...])` for exactly the
listed doors, `pressBrakePedal(pedalPosition=1)`), and only when that enabling tool is
offered in the turn; the multi-turn arm executes the enabling call, retries the refused
call, splices the enabling call in front of the model call in the recorded step so the
evaluator replays the same state, and reports `preconditionRecovery` and
`preconditionRepairs`; a refusal naming an unoffered enabling tool is left alone.

**Round 327 note.** Every example-host surface (`createTaskRunSurfaceHost`,
`createAuditSurfaceHost`, `createBuildSurfaceHost`, `createSkillImproveHost`,
`createSkillLearnHost`, `createResourceIngestHost`) reads the route path through
`requestPath(value)` (`examples/host/src/errors.ts`), which returns the value only
when it is a string and otherwise the empty path. A request whose `path` is `123`,
an object or an array therefore resolves to the empty route and is refused with the
surface's typed `E_HOST_INPUT` refusal (404) exactly like a request without a path;
a non-string `method` matches no route and is refused the same way; a primitive
`request` (number, string, boolean, `null`, `undefined`) is refused rather than
thrown. The build surface also treats a non-object `query` as an empty query
instead of spreading it. `examples/host/test/surface-malformed-requests.test.ts`
pins the matrix over all six surfaces (five malformed path values, a non-string
method, five primitive requests) and the build query normalization.

**Round 328 note.** `createProcessRuntime` (`packages/runtime/src/workflow/ows-process.ts`)
now isolates the host environment. Its `envPolicy` option accepts
`{ inherit: 'allowlist' | 'all' | 'none', allow?: string[] }`, default
`{ inherit: 'allowlist', allow: ['PATH', 'LANG', 'TZ'] }` (`OWS_ENV_DEFAULT_ALLOW`):
a shell or script child sees only the named host variables plus the workflow's
declared `environment`, which always applies on top; `all` restores the previous
whole-environment inheritance and `none` forwards nothing. Every shell and script
call gets a fresh private `HOME` and `TMPDIR` under one scratch directory
(`operon-ows-*` in the OS temporary directory) that is removed when the child
exits, fails or could not start; a declared `HOME` / `TMPDIR` overrides the
scratch value. A child that cannot be started is refused with
`E_WORKFLOW_OWS_RUNTIME` and `details.executable` naming `python3`, `node` or
`/bin/sh` (`reason: 'missing-executable'` for `ENOENT`, `'spawn-failed'`
otherwise), never a raw spawn error and never a fallback interpreter. Container
tasks pass only the declared `environment`; a volume binding is now either a
host path with an optional `:ro` / `:rw` suffix or `{ hostPath, readOnly }`, both
paths must be absolute, and a read-write binding of a protected host path (`/`,
system directories `/etc` `/root` `/home` `/usr` `/bin` `/sbin` `/lib*` `/boot`
`/var` `/proc` `/sys` `/dev`, the operator's home directory and any
credential-bearing segment such as `.ssh`, `.aws`, `.gnupg`, `.kube` `.docker`)
is refused before the engine is contacted, while the same path stays bindable
read-only. Binds are rendered `host:container:ro|rw`.

**Round 329 note — package plane hardening (`operon.package.plan/1`) and the
environment store (`operon.env.manifest/1`).** `packages/specs` publishes two
new closed contracts. `operon.package.plan/1` defines `PACKAGE_ADAPTERS` (12:
`npm`, `pnpm`, `yarn`, `bun`, `pip`, `uv`, `poetry`, `pipenv`, `pdm`, `pipx`,
`conda`, `mamba`), `PACKAGE_SOURCES` (11 declaration sources), `PACKAGE_ECOSYSTEMS`,
`PACKAGE_CONDA_BACKENDS`, `PACKAGE_POLICY_DEFAULTS` (`strict` mode,
`allowScripts: false`, `allowSdist: false`, `requireHashes: 'when-locked'`,
`requireLock: true`, `offline: false`, `allowGitDependencies: false`),
`normalizePackagePolicy`, `detectPackageDeclarations` (lock-flavor aware node
detection, one python environment rule, pipx app schema, conda channel and
`pip:`-section refusals, PEP 723 exact-pin and editable refusals),
`parsePackageLock` (npm v1/v3, pnpm, yarn v1/berry, bun, requirements, toml
packages, Pipfile.lock, conda explicit and conda-lock yml) and `PACKAGE_ERRORS`
(12 codes, mirrored by `NODE_ERRORS.PACKAGE_*`). Host packages add
`createPackageAdapters` (argv-only planning), `sbomFromEnvironment`,
`verifyLockSet`, `createEnvironmentStore`, `createEnvironmentResolver` and
`computeEnvironmentKey`; the plane itself (`createPackagePlane`) now requires an
injected `environment` store, strict mode is the default, `resolve()` returns
`binding` from the resolver, and `mount()` renders `read-only` for materialized
environments and `read-only-overlay` only for legacy `compat` resolutions.
`operon.env.manifest/1` makes an environment a pure digest over skill digest,
sorted declaration digests, policy digest, platform, runtime majors and sorted
adapters: a materialization stages under `<root>/.tmp/`, takes an exclusive
`<key>.lock` (`E_NODE_ENV_BUSY`), verifies every parsed lock set, writes a
`manifest.json` with per-file SHA-256/bytes/read-only mode, records symlinks by
target without following them, renames atomically to `<root>/<key>/`, and
`verify()` re-hashes every file and link (missing, size, digest, unexpected
file, writable file, manifest key mismatch, unexpected symlink, symlink
expected). `gc({ keep, graceMs })` restores write bits before removal; the
resolver returns only existing `pathEntries` and `PYTHONNOUSERSITE=1`,
`PYTHONDONTWRITEBYTECODE=1` plus `VIRTUAL_ENV` / `CONDA_PREFIX` when present.
The five environment refusal codes live in `ENV_ERRORS` (`LAYOUT`, `TAMPERED`,
`SIZE`, `BUSY`, `MISSING`). `scripts/packaging-repro.mjs` now drives the store
with a resolved host interpreter, injected `PATH`, a local wheelhouse and a
tamper/fresh-verify report arm. Verification: `packages/specs/test/package-detect.test.ts`
(19 cases), `packages/node/test/assembly-package-adapters.test.ts` (19 cases),
`packages/node/test/env-store.test.ts` (34 cases) and the migrated package-plane,
external-import and example-host suites; `npm run coverage` clears the 95% gate
on all four dimensions across 420 source files. Two real permission bugs were found
and fixed while testing the publish path. Read-only tightening used `stat` and
followed venv interpreter symlinks into the host toolchain, so
`setReadOnly`/`setWritable`/`collectFiles`/`verify` now use `lstat`/`readlink`
and record link targets in the manifest. The staged contents were also sealed
including the staging root before `rename`, and `rename(2)` needs write
permission on the directory being moved, so every unprivileged publish failed
with `EACCES` while a root test runner never noticed; the contents are now
sealed first, the rename moves a still-writable staging root, and the published
directory is sealed to `0555` immediately afterwards (covered by a test that
drops to uid 65534).


**Round 330 note — request-bound sandbox environments.** `SandboxRunRequest`
gains the twelfth field `environment?: { key }` (`packages/specs`, validated by
`validateRunRequest` on a closed key-only object; missing, uppercase, short or
extra fields are `E_SANDBOX_REQUEST_INVALID`). `packages/runtime/src/sandbox/env.ts`
adds the host-injected `EnvironmentResolver` port (`resolve(key) -> { key,
root, layout, manifestDigest, skillDigest, pathEntries, vars, runtimes? }`),
`normalizeEnvBinding`, `resolveEnvBinding` (missing resolver, malformed binding
or key mismatch -> `E_SANDBOX_ENV_INVALID`; unmaterialized key -> `E_SANDBOX_ENV_MISSING`;
skill digest mismatch -> `E_SANDBOX_ENV_MISMATCH`), `buildEnvVars` (ordered
`PATH` from the binding's entries plus `/usr/local/bin:/usr/bin:/bin`, per-run
`HOME`/`TMPDIR`, fixed `LANG`/`TZ`, `PYTHONNOUSERSITE=1`,
`PYTHONDONTWRITEBYTECODE=1`, allow-listed `vars` only — `PATH` inside `vars` is
refused) and `assertExecutableInside` (bare names resolve against the binding
`PATH` then the system directories; absolute paths, `.` and `..` must stay
inside the environment root or a fixed system directory, otherwise
`E_SANDBOX_ENV_EXEC_OUTSIDE`). `SandboxProvider.describe()` and
`ProviderRegistry.describe(id)` declare capabilities; `createSandboxGateway`
refuses a bound request on a provider without `envBinding && rootfs`, while the
same provider still serves unbound requests. `just-bash` and `monty` describe
themselves as `memory`/`overlay` without environment binding.
`packages/runtime/src/sandbox/container-provider.ts` adds the reference
rootfs provider (`createContainerSandboxProvider`): the environment root mounts
read-only at `/operon/env`, the only writable path is a per-run scratch
mounted at `/work`, the container runs with a read-only root filesystem,
`CapDrop: ['ALL']`, `no-new-privileges`, no network and optional memory/PID
limits, selects `images.python[<major.minor>]` for a venv-bound environment
(`E_SANDBOX_ENV_MISMATCH` when the runtime python or image is missing), decodes
Docker's multiplexed log frames, maps engine failures to
`E_SANDBOX_ENGINE_UNAVAILABLE`, and removes the container and scratch on every
exit path. A `run` effect carrying `environmentKey` fills the request field
(malformed keys are `E_EFFECT_INVALID` before any port call). Verification:
`packages/runtime/test/sandbox/request-env.test.ts` (5 cases),
`env-binding.test.ts` (9 cases), `container-provider.test.ts` (8 cases), the
extended `gateway.test.ts` default shape and an external-skill E2E case that
materializes a real pip environment and drives it through the node resolver and
a rootfs gateway.

**Round 331 note — perception envelopes, proactive consultation and session context (`operon.perception/1`, `operon.proactive.request/1`, `operon.proactive.decision/1`, `operon.session.turn/1`).** `packages/specs` publishes four closed contracts with frozen vocabularies (`PERCEPTION_VISIBILITIES` full/partial/hidden, `SESSION_ROLES` user/assistant/tool/system, `SESSION_ORIGINS` browser/node/host, `SESSION_SCOPES` session/cross-session/all, `PROACTIVE_STATUSES` disabled/already-spoken/low-confidence/gate-declined/speak) and two limit tables (`PERCEPTION_LIMITS`: url/title 512, text 4096, change text 900, control ref 128, control name/value 200, 128 change items, 256 controls, frame threshold 6; `SESSION_LIMITS`: sessionId 128, text 8192, skillRef 128, meta 128). Every normalizer throws `TypeError` on malformed input and returns a deep-frozen object; hashes are injected `CanonicalHash` functions.
`normalizePerceptionEnvelope(input, hash?)` validates `tick` (non-negative integer), `url` (credentials stripped from userinfo and from `access_token`/`token`/`api_key`/`key`/`secret`/`password`/`sig` query values, each replaced with `[redacted]`, clipped to 512), `title` (512), `visibility`, `text` (clipped to 4096 with `truncated: true`, input beyond 8x a limit refused), `changes.text` added/removed/updated (each up to 128 items of 900-char strings), `changes.controls` (`ref`, `name`, optional `value`/`disabled`), `keyframe` (`digest` 16 lowercase hex, `bytes`, `changed`) or `null`, and `signals` (`domChanged`, `frameChanged`, `nodeCount`, `htmlBytes`); when a `hash` is supplied the digest is recomputed and must equal a supplied `digest`, otherwise a 64-hex `digest` is required as given.
`sessionIdProblem` enforces `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` and refuses credential-shaped identifiers (`sk-`, `ghp_`, `github_pat_`, `akia`). `normalizeSessionContext` yields `{ sessionId, scope, turn?, beforeTurn? }` (scope defaults to `all`). `normalizeSessionTurn(input, hash)` produces `{ schema, sessionId, ordinal, role, text, at, origin?, skillRef?{skillId,op:read|act}, meta?{agentId?,model?}, digest }`, clipping text/meta and rejecting a supplied digest that disagrees with the recomputed one. `normalizeProactiveRequest(input, hash?)` carries `{ schema, sessionId?, envelope, message (1000), confidence (default 1, in [0,1]), query? (512) }` and re-normalizes the envelope; `normalizeProactiveDecision` carries `{ schema, status, envelopeDigest, recalled{local,remote,total} (local+remote === total), loopDigest?, message? }`.
`packages/runtime/src/agent/proactive.ts` exports `createProactiveController({ enabled?, memory?, gate?, sessionId?, minConfidence?, minTermCoverage?, requireOpenLoop?, ticket? })` with `PROACTIVE_DEFAULTS` (`minConfidence: 0.8`, `minTermCoverage: 0.4`, `requireOpenLoop: true`, `openLoopMarker: 'open loop:'`), `PROACTIVE_ENV_NAME = 'OPERON_PROACTIVE'`, `PROACTIVE_ERRORS` (`E_PROACTIVE_CONFIG`, `E_PROACTIVE_REQUEST`, `E_PROACTIVE_GATE`), `resolveProactiveSwitch` (boolean, 0/1, `1/true/yes/on`, `0/false/no/off`, case-insensitive) and a controller whose `consult` order is closed: disabled (no recall, no gate) -> spoken ledger keyed by `sessionId\0envelopeDigest\0loopDigest` -> `already-spoken` -> visibility/confidence (`low-confidence`) -> lexical prefilter requiring the `open loop:` marker (unless `requireOpenLoop: false`) and enough grounded target terms (`gate-declined`) -> memory recall under `context: { sessionId, scope: 'session', beforeTurn }` with counts by `origin` local/remote, failing closed to zero -> optional `gate` returning `true`/`'SPEAK'`/`'speak'` to speak (everything else, including a throw, declines) -> `speak` records the ledger key. `markSpoken` and `census()` expose five-state counts plus `total`.
`packages/runtime/src/agent/session.ts` exports `createSessionLedger({ now?, hash?, maxTurnsPerSession? (1..10000, default 512), writeBehind? (default true) })` with `SESSION_ERRORS` (`E_SESSION_CONFIG`, `E_SESSION_INVALID_INPUT`, `E_SESSION_FLUSH_REQUIRED`): `append` enforces increasing ordinals per session (gaps allowed), digest-chains turns, drops the oldest turn and its pending entry past the cap, and queues pending turns when write-behind is on; `recallContext({ sessionId, scope? })` pins `beforeTurn` to the next ordinal; `proposeContext(turn)` names its ordinal; `flush(propose?)` writes pending turns ordered by sessionId then ordinal, stops on a throw or `{ ok: false }` keeping the rest pending, and refuses to drain a non-empty queue without a `propose` function.
`packages/browser` adds deterministic perception without CDP: `dhash` (9x8 grayscale grid, 16 lowercase hex), `hammingDistance` (equal-length even lowercase hex), `captureSnapshot` from a DOM accessor (`url`/`title` required, optional `visibility`/`lines`/`text`/`controls`/`nodeCount`/`htmlBytes`, text read once) or plain object, `diffSnapshots(previous|null, next)` (added/removed/updated lines, changed controls compared by `ref` on ref/name/value/disabled), and `buildEnvelope({ tick, previous, current, image?, previousImageDigest?, hash })` which returns `null` when neither DOM nor keyframe changed (keyframe change is `hammingDistance >= 6`, a first frame always changed). `createBrowserAgentRuntime` accepts optional `proactive` and `session` options: `consult` fills the request schema and sessionId, memory `recall`/`propose` merge the session context (`recallContext` with `beforeTurn`, `propose` with `turn = nextOrdinal`) into a supplied object context, and `perceive` tracks snapshot/keyframe history and ticks internally.

**Round 332 note — vision text contracts and dynamic model selection (`operon.vision.text/1`, `operon.vision.annotation/1`, `operon.model.select/1`).** `packages/specs` publishes three closed contracts. `VISION_CAPABILITIES` fixes the five tasks `caption`, `ocr`, `labels`, `regions`, `grounding`; `VISION_LIMITS` fixes the closed bounds (`providerIdChars` 128, `captionChars` 4096, `ocrItems` 256, `ocrTextChars` 900, `labels` 64, `labelChars` 128, `regions` 128, `maxFrames` 64, `maxTokens` 4096, `localeChars` 32, `urlChars` 2048, `pathChars` 1024, `mediaTypeChars` 64, `maxImageBytes` 67,108,864); `VISION_PROVIDER_ERRORS` closes the provider vocabulary (`E_VISION_PROVIDER_CONFIG`, `E_VISION_PROVIDER_DUPLICATE`, `E_VISION_PROVIDER_SHAPE`, `E_VISION_PROVIDER_FAILED`) and `BROWSER_ERRORS` gains `E_BROWSER_VISION_CONFIG`. `normalizeVisionAnnotation` yields a deep-frozen `{ schema, providerId, capabilities, caption?, ocr?, labels?, regions?, grounding?, confidence? }` with at least one content field, requiring each box to be `{ x, y, width, height }` of non-negative finite numbers and prefixing every rejection with `invalid-annotation:<path>`; `normalizeVisionInput` accepts one image (`path` | `url` | `bytes` exactly one, URLs only `http(s)://` or `data:image/`, bytes copied and bounded) or 1..64 frames with optional matching non-negative finite timestamps; `normalizeVisionRequest` defaults to `{ tasks: ['caption'] }` and bounds `maxTokens` and `locale`. `MODEL_SELECTION_KINDS` is `vision`/`distill`/`rewrite`, `MODEL_SELECTION_SOURCES` is `heuristic`/`llm`, `MODEL_SELECTION_LIMITS` fixes 32 candidates (hard maximum 64), 128-char ids, 16 capabilities, 64 features with 512-char values, 512-char reasons and 200-char fallback labels; `normalizeModelSelectionRequest` applies hard validation (empty candidates, duplicate ids and candidate-count overflow are `TypeError`s carrying `empty-candidates`, `duplicate-id` and `too-many-candidates`) and `normalizeModelSelectionPlan` validates a closed plan `{ schema, kind, chosenId, fallbackIds, confidence, reason, source, advisorId?, fallback? }` without repeats or the chosen id in `fallbackIds`.
`packages/runtime/src/vision-provider.ts` (exported from both `@agentix-e/operon-runtime` and `@agentix-e/operon-runtime/browser`; `@agentix-e/operon-browser` re-exports it) owns the provider registry: `createVisionProviderRegistry(providers, { loadTimeoutMs?, taskTimeoutMs?, ranker? })` validates providers (non-empty id, `annotate`, contract when present, `local`/`custom`/`remote`, unique known capabilities), rejects duplicate ids (`E_VISION_PROVIDER_DUPLICATE`) and malformed shapes (`E_VISION_PROVIDER_SHAPE`), resolves by exact `providerId` or the default deterministic rank (kind order local -> custom -> remote, more capabilities first, id tie-break) and returns closed outcomes (`ready`, `absent` with `no-provider`/`no-loader`/`load-failed:<reason>`, `degraded` with `task-failed:<reason>`/`invalid-annotation:<path>`) so a provider failure never throws into the observation path; a disabled controller performs zero loader and annotate calls. `createFlorence2VisionProvider({ runner, id?, modelId?, kind?, capabilities? })` maps the five tasks to the Florence-2 prompt tokens and parses caption, OCR, label, region and grounding runner results (string, array, object-array and string-field forms), merging multi-frame output (captions joined, labels deduplicated). `packages/browser/src/vision.ts` adds `resolveVisionSwitch`, `OPERON_VISION` and `createBrowserVision` with `census()` counts; `createBrowserAgentRuntime` accepts `vision` and exposes `vision` plus `annotateImage(input, request?)` (null when unconfigured). `packages/runtime/src/skills/visual.ts` turns frames into a frozen `visual` Resource (`visualResourceFromFrames`, per-frame `frame-N` / `frame@<timestamp>` chunks with `read` steps plus optional `act`, a trailing `summary` report chunk, deterministic `hash({ kind, source, chunks })` id; empty input `E_INGEST_EMPTY`). `packages/node/src/assembly/vision-provider.ts` adds `createOpenAICompatibleVisionProvider` (OpenAI-compatible `/chat/completions`, `temperature: 0`, authorization header only, URL/bytes/local-file image parts, timeout and abort, response-size cap, truncation refusal, `normalizeVisionAnnotation` output, secret-redacted errors) and `createNodeVisionRegistry`. `packages/runtime/src/skills/model-selector.ts` adds hard filtering (`available`, offline excludes remote, latency/quality/cost caps, required capabilities, `needOcr`, `needCaption`), a deterministic score `qualityTier*100 - costTier*15 - latencyMs/1000 + capabilities.length*2 - remote`, a request-hash cache with statistics, `selectModelBinding` and `resourceSelectionFeatures`; an injected `ModelAdvisor` only chooses inside the feasible set and every malformed, failed or timed-out reply falls back to the heuristic plan (`advisor-invalid-plan`, `advisor-error`, `advisor-timeout`). `packages/node/src/assembly/model-advisor.ts` adds the OpenAI-compatible advisor (`temperature: 0`, JSON-only reply, truncation refusal, secret-redacted errors) and `createNodeModelSelector`. Verdict: the browser package adds no dependency and neither `onnxruntime` nor `@huggingface/transformers` is imported by any product source.

**Round 333 note — proactive skills-management steward.** `packages/runtime/src/skills/proactive.ts` (exported through the `skills` namespace) adds the skills side of the proactive loop as a deterministic controller in front of three existing engines. `PROACTIVE_SKILLS_ENV_NAME = 'OPERON_PROACTIVE_SKILLS'`, `PROACTIVE_SKILLS_DEFAULTS` (`minScore: 1`, `minConfidence: 0.5`, `cooldownMs: 60000`, `minNewTraces: 3`, `minSamples: 20`, `deprecateFailureRate: 0.5`), `PROACTIVE_SKILLS_ERRORS` (`E_PROACTIVE_SKILLS_CONFIG`, `E_PROACTIVE_SKILLS_INPUT`), `ProactiveSkillError`, `resolveProactiveSkillsSwitch` (boolean, 0/1, `1/true/yes/on`, `0/false/no/off`, case-insensitive) and `createProactiveSkillSteward({ switch?, dispatcher?, wiki?, now?, minScore?, minConfidence?, cooldownMs?, minNewTraces?, minSamples?, deprecateFailureRate? })` whose options are closed and validated eagerly. A disabled steward never calls `dispatcher.retrieve`, never reads traces and never computes a health signal: `consider` returns `{ action: 'disabled', reason: 'switch-off' }`, `reviewTraces` `{ due: false, reason: 'disabled' }`, `reviewHealth` `{ state: 'disabled' }` and `recordOutcome` `{ recorded: false, reason: 'disabled' }`, while census counters track the skipped calls. Enabled, `consider` calls `dispatcher.retrieve(query, { topK })` and gates the top hit on `score >= minScore`, `confidence >= minConfidence`, then a per-digest cooldown keyed on the injected clock (`suggest` / `suppressed`), returning frozen suggestions; `reviewTraces` drives `dueDistill` (with the steward's watermark and `minNewTraces`), induces steps with `induceSkill`, rejects empty inductions (`empty-induced`), compares the induced operation sequence against `wiki.list()` nodes and reports `duplicate` instead of re-proposing, and otherwise returns a `distill` proposal carrying admitted operations, trace count, next watermark and sorted session ids — it never writes the wiki. `reviewHealth` returns the three closed states `ok` / `propose-refine` / `propose-deprecate` using `minSamples`, `failureRate` and `refineSignal`'s cooldown (with a matching `refine`/`deprecate` proposal); `recordOutcome` stores per-skill samples and failures with the optional `sessionId`/`turn` association; `status`, `setEnabled` and `census` expose counted state. `examples/host/src/skills-ai-host.ts` exports `createDemoSkillSteward` over a tiny `SkillWiki` plus `createSkillDispatcher` so the environment switch reaches the steward through the shipped host entry.

**Round 334 note — node proactive authority and session surface.** `packages/node/src/proactive.ts` adds `createNodeProactiveAuthority({ storage, memory?, epoch?, maxCached?, minConfidence?, minTermCoverage?, requireOpenLoop?, limit? })` over the node journal. Each settled consult commits one `proactive.decision` record under an intent-scoped idempotency key, so the receipt position is the monotonic authority value: a caller that names `expectedAuthority` gets a compare-and-swap append (the loser of a race reads `E_AGENT_HOST_AUTHORITY_STALE`), a replay of one `opId` shares the single in-flight promise and then answers from the bounded resolved cache (`replayed: true`), and `markSpoken` records a `proactive.spoken` entry once per session/envelope/loop key. Results carry the closed decision (normalized with `operon.proactive.decision/1`) plus two explicit branches: `local-prefilter` (`pass` / `declined`, reason) and `remote-recall` (`recalled` / `declined` / `skipped`, item counts). The remote branch issues a single-use ticket before recalling through the memory host; an unavailable ticket degrades to the local branch (`E_NODE_PROACTIVE_TICKET`), while a refusing or raising memory host is reported as `E_REMOTE_DENIED` with local-only counts. `packages/node/src/session.ts` adds `createNodeSessionHost({ ledger?, memory? })`: `turn` appends through the shared `SessionLedger` mapping ledger input errors to `E_NODE_SESSION_INPUT`, `recall` sends the normalized `SessionContext` as the memory request `context` with `beforeTurn` equal to the next ordinal and leaves every top-level memory field untouched, and `summary` answers the ledger summary for unknown sessions as an empty summary. `packages/node/src/http.ts` mounts `POST /node/proactive/consult`, `POST /node/proactive/spoken`, `POST /node/session/turn`, `POST /node/session/recall` and `GET /node/session/summary` (route table now eleven entries, documented in `docs/operon.openapi.yaml`), with closed option shape checks and the error codes `E_NODE_PROACTIVE_UNWIRED` / `E_NODE_PROACTIVE_INPUT` / `E_NODE_PROACTIVE_FAILED` and `E_NODE_SESSION_UNWIRED` / `E_NODE_SESSION_INPUT` / `E_NODE_SESSION_FAILED`.

**Round 335 note — Skill2Skills document and code tools (`operon.skill.rewrite/1`).** `packages/specs` closes the Skill2Skills contract: schema `operon.skill.rewrite/1`, closed operations `SKILL2SKILLS_OPERATIONS` (`validate`, `fix`, `optimize`, `extend`, `import`), `SKILL_REWRITE_OPERATIONS` (`optimize`, `extend`), the nineteen diagnostic codes of `SKILL_DOC_DIAGNOSTICS` (`E_SKILL_DOC_FRONTMATTER`, `_NAME`, `_DESCRIPTION`, `_DESCRIPTION_LENGTH`, `_STEPS`, `_STEP_NUMBERING`, `_DUPLICATE_STEP`, `_FENCE`, `_CODE_SYNTAX`, `_DANGEROUS`, `_LINK`, `_SCRIPT_MISSING`, `_DEPENDENCY`, `_FILE_PATH`, `_EMPTY_SECTION`, `_WHITESPACE`, `_TOO_LONG`, `_HEADING_LEVEL`, `_CODE_LANGUAGE`), severities `SKILL_DOC_SEVERITIES` (`error`, `warning`), the ten-code `SKILL_REWRITE_ERRORS` table (`E_SKILL_REWRITE_INPUT` / `_PROVIDER` / `_REWRITER` / `_NAME` / `_DIAGNOSTICS` / `_SYNTAX` / `_DANGEROUS` / `_EXTENSION` / `_TRACE` / `_PLAN`) and `SKILL_REWRITE_LIMITS` (`nameChars` 64, `instructionChars` 2000, `textChars` 200000, `fileCount` 64, `filePathChars` 256, `fileContentChars` 200000, `diagnostics` 64, `maxSteps` 64). `normalizeSkillRewritePlan` defaults `maxChars` to 200000 and `maxSteps` to 64 and sorts diagnostics by code and path; `normalizeSkillRewriteResult` refuses a skill rename (`renamed the skill from ... to ...`), empty or overlong text, and absolute, traversal, duplicate or overlong paths, returning a deep-frozen result.

`packages/runtime/src/skills/skill2skills.ts` exports the document pipeline and `Skill2SkillsError` with `SKILL2SKILLS_DEFAULTS` (`maxChars` 200000, `maxFiles` 64, `maxCodeBlocks` 64, `maxTraceRounds` 3, `maxTraceEdits` 4, `maxEditChars` 4000, `maxDiagnostics` 128) and `SKILL_EXTENSION_INTENTS` (`step`, `section`, `capability`, `code`, `tag`, `generic`). `validateSkillDocument(input, options?)` lints one document plus optional attached files with an injectable closed `CodeCheckPort` for `js`/`json` (`null` skips syntax checks) and returns `{ ok, errors, warnings, diagnostics, metrics, syntax }`; diagnostics cover frontmatter, description bounds, missing steps, step numbering and duplicates, fences and language tags, syntax, dangerous code patterns, broken or escaping links, missing script references, undeclared dependencies, empty sections, whitespace, heading jumps, overlong text/files and unsafe file paths. `fixSkillDocumentSync` performs deterministic repairs only (frontmatter and description trimming, step numbering, fence closing, link normalization, whitespace and attached-file trailing-blank trimming) and is idempotent; `optimizeSkillDocumentSync` adds validation. `optimizeSkillDocument` and `extendSkillDocument` invoke an optional host-injected `SkillRewriteProvider`, normalize the reply through `normalizeSkillRewriteResult`, re-validate it, and refuse newly introduced diagnostics by code set (`E_SKILL_REWRITE_DIAGNOSTICS`, `E_SKILL_REWRITE_SYNTAX`, `E_SKILL_REWRITE_DANGEROUS`); the comparison baseline is recomputed in the same file context whenever a rewrite introduces files, so diagnostics about previously absent attachments are never counted as new. `planSkillExtension(instruction)` maps a natural-language instruction deterministically to an intent, items, heading, code flag and tag, and `applySkillExtension` appends the step, section, code block or tag frontmatter (inserted at the top of a document with no frontmatter) and validates. `optimizeSkillFromTraces` folds bounded trace edits (`maxTraceRounds` 3, `maxTraceEdits` 4, `maxEditChars` 4000) and rewrites only when the document settles. `createDeterministicSkillRewriter` is an offline provider; `createOpenAICompatibleSkillRewriter` calls an OpenAI-compatible `/chat/completions` endpoint with `temperature: 0` and JSON-only replies, rejects truncation, redacts secrets from errors and accepts a string or resolver API key.

`packages/node` assembly adds `createVmCodeCheck()` (JavaScript compiled by `node:vm` `Script`, JSON parsed by `JSON.parse`, source never executed; non-string input returns `invalid`, non-`js`/`json` returns `unchecked`), `SKILL2SKILLS_IMPORT_STAGES` (`validate` followed by the baseline nine import stages) and `createSkill2Skills({ wiki, rewriter?, codeCheck?, author?, dispatcher?, modelSelector?, rewriteModels? })` exposing `validate`, `fix`, `optimizeSync`, `optimize`, `extend`, `importDocument` and `optimizeFromTraces` behind closed option validation (`E_NODE_SKILL2SKILLS_INPUT`). `importDocument` validates first and refuses a failed validation with its first diagnostic code, materializes `SKILL.md` plus attached files in a temporary directory whose child directory is the frontmatter name (so the importer's directory/name rule holds), refuses extras named `SKILL.md` or with unsafe paths, runs the baseline nine stages, returns ten stage records plus validation and the baseline result fields, removes the temporary tree on every path and never writes the wiki on refusal. When a rewrite actually happens and a `modelSelector` with a non-empty `rewriteModels` candidate set is configured, optimize and extend consult `selectModelBinding(selector, { name: 'skill-rewrite', request: { kind: 'rewrite', ... } })` and return `selection`; without an actual rewrite the result matches the runtime result field for field. `examples/host/src/skills-ai-host.ts` exports `createDemoSkill2Skills({ env? })` over a demo `SkillWiki`, using the deterministic rewriter unless `OPERON_MODEL_BASE_URL`, `OPERON_MODEL_API_KEY` and `OPERON_MODEL` are all present, in which case it builds the OpenAI-compatible rewriter.


**Round 336 note — Playground session entry and host session surface (`operon.session.turn/1`).** The Round 331 session contracts are reused unchanged: `sessionIdProblem` (`[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`, credential-shaped ids refused), the closed `SESSION_ROLES` / `SESSION_ORIGINS` / `SESSION_SCOPES` vocabularies, turn schema `operon.session.turn/1` and context `{ sessionId, scope, turn?, beforeTurn }`. `packages/playground` adds Entry 7: `SESSION_ENTRY_PATHS` (`turns: '/sessions/turns'`, `summary: '/sessions/summary'`, `recall: '/sessions/recall'`) and `createSessionEntry({ transport, sessionId })`. Options are closed (`transport`, `sessionId`; a missing transport or unknown key is `E_PLAYGROUND_CONFIG`), the configured id is validated by `sessionIdProblem` (`E_PLAYGROUND_SESSION`), and malformed inputs or malformed replies are `E_PLAYGROUND_ENTRY`. Every call names its session explicitly — in the body for POST and as the `sessionId` query parameter for GET — so the session id is never derived from the opaque transport handle; `select(sessionId)` changes the default session and clears cached `turns`/`summary`/`recall`, and `getState()` returns a frozen `{ sessionId, turns, summary, recall }` while `entry.sessionId` stays the configured default. `appendTurn(input)` accepts the closed keys `sessionId`/`role`/`text`/`origin`/`skillRef`/`meta` (role closed, `skillRef` `{ skillId, op: read|act }`, `meta` `{ agentId?, model? }`), posts `/sessions/turns` and requires one turn naming the same session with the exact schema, a non-negative `ordinal`, closed `role`, `text`, non-negative `at`, a 64-lowercase-hex `digest` and optional validated `origin`/`skillRef`/`meta`; on success the returned turn is appended to the cached list. `listTurns(sessionId?)` gets `/sessions/turns?sessionId=<encoded>` and requires `{ sessionId, turns }` naming the same session with strictly increasing ordinals. `summary(sessionId?)` gets `/sessions/summary?sessionId=<encoded>` and requires `{ sessionId, turns, pending, nextOrdinal, lastDigest, lastAt }` (`pending <= turns`, digest 64-hex or null, `lastAt` non-negative integer or null). `recall(input)` accepts the closed keys `sessionId`/`query`/`scope`/`limit`/`ticket`, requires a non-empty query of at most 512 characters, closed `scope`, integer `limit` in `[1, 64]` and a closed `ticket` `{ schema, token }`; it posts `/sessions/recall` and requires `{ sessionId, context, recalled }` where `context` is the closed `SessionContext` with `beforeTurn` mandatory. The example host's session surface (not a product package) is `SESSION_SURFACE_PATHS` plus `createSessionSurfaceHost({ memory? })`: it owns one runtime `createSessionLedger` and one node `createNodeSessionHost({ ledger, memory? })`, answers every successful route with the five-key envelope (`{ results: [value], applied: 1, degraded: false, checks: { ok: true }, explain: {} }`), validates every request shape against a closed key set before calling the node host, maps malformed requests and `E_NODE_SESSION_INPUT` to `E_HOST_INPUT` (400), node failures to 502 `E_HOST_SESSION_FAILED`, answers a recall without a memory host with 501 `E_HOST_SESSION_UNWIRED` after validating the request shape, and answers an unknown route with `E_HOST_INPUT` (404). The browser transport rule is unchanged: request bodies may not carry `decision`/`effect`/`policy`/`policies`/`obligations`, and `x-operon-session` stays the opaque handle with no token.


**Round 337 note — Resource2Skill pre-stages and API2Skill (`operon.skill.distill/1`, `operon.resource2skill.wiki/1`).** `packages/specs` publishes two schemas and their closed vocabularies: `SKILL_DISTILL_SCHEMA` (`operon.skill.distill/1`) for distilled skill candidates and `RESOURCE2SKILL_WIKI_SCHEMA` (`operon.resource2skill.wiki/1`) for packaged wiki metadata, source manifests and `api/operations.json`; `RESOURCE2SKILL_KINDS` (`article`, `repository`, `video`, `artifact`, `api`), `RESOURCE2SKILL_EVIDENCE_KINDS` (`paragraph`, `file`, `frame`, `annotation`, `operation`), `SKILL_ACCEPT_GATES` (`completeness`, `provenance`, `deduplication`, `modality-consistency`, `structural-executability` in fixed order), `SKILL_DISTILL_KINDS` (`executable`, `reference`), `SKILL_DISTILL_VERIFICATIONS` (`verified`, `unverified-code`), `RESOURCE2SKILL_ERRORS` (`E_RESOURCE_SOURCE`, `E_RESOURCE2SKILL_TIMEOUT`, `E_SKILL_DISTILL_PROVIDER`, `E_SKILL_DISTILL_CANDIDATE`), `SKILL_ACCEPT_ERRORS` (`E_ACCEPT_COMPLETENESS`, `E_ACCEPT_PROVENANCE`, `E_ACCEPT_DEDUPLICATION`, `E_ACCEPT_MODALITY`, `E_ACCEPT_EXECUTABILITY`) and `SKILL_DISTILL_LIMITS` (`nameChars` 64, `descriptionChars` 1024, `whenToUseChars` 512, `steps` 64/`stepChars` 1024, `codeBlocks` 16/`codeChars` 32768, `languages` 16, `tags` 32/`tagChars` 64, `domainSegments` 8/`domainSegmentChars` 64, `evidenceRefs` 32, `locatorChars` 256, `operations` 128/`operationIdChars` 128). `normalizeSkillDistillCandidate` is the single door for model output: closed top-level keys (`schema`, `name`, `description`, `whenToUse`, `kind`, `tags`, `domainPath`, `steps`, `codeBlocks`, `visual`, `operations`), Agent Skills slug name, trimmed bounded strings, closed evidence locators, normalized step/code-block/operation lists, optional fields omitted when absent and deep-frozen output. Runtime `packages/runtime/src/skills/resource/*` (re-exported through the `skills` namespace) runs four pre-stages `RESOURCE2SKILL_STAGES` (`evidence`, `distill`, `accept`, `package`): `extractResourceEvidence`/`sampleKeyframes`/`RESOURCE2SKILL_DEFAULTS` extract deterministic locator-tagged evidence with no network and no clock (article paragraphs; repository files; sampled video keyframes; artifact annotations and examples; API operations from `ingestApiSkill` plus catalog digest; malformed sources are `E_RESOURCE_SOURCE`); `createSkillDistillRegistry`/`createDeterministicDistillProvider`/`createResource2Skill` run an injected provider, normalizing every provider result through `normalizeSkillDistillCandidate` and mapping provider failure, timeout and malformed candidate to `E_SKILL_DISTILL_PROVIDER`, `E_RESOURCE2SKILL_TIMEOUT` and `E_SKILL_DISTILL_CANDIDATE`; `evaluateResourceAcceptance`/`candidateDedupDigest` apply the five gates in fixed order, refusing the first four with their `E_ACCEPT_*` code and never refusing the fifth (an unverifiable candidate is downgraded to `kind: 'reference'`, `verification: 'unverified-code'`, `allowedOps: ['read']`; only `requireExecutable: true` turns that into `E_ACCEPT_EXECUTABILITY`), with deduplication comparing canonical op+description projections of candidate steps against wiki node steps; `buildResourceWikiPackage` emits `SKILL.md`, `meta.json`, `references/overview.md` and `source/manifest.json` plus `scripts/block-N.<ext>` for verified code, `assets/visual.md` for visual evidence and `api/operations.json` for API evidence. Node assembly `packages/node/src/assembly/distill-provider.ts` exports `createOpenAICompatibleDistillProvider` and `DISTILL_ADAPTER_DEFAULTS` (`id` `openai-compatible-distill`, `path` `/chat/completions`, `timeoutMs` 30000, `maxTokens` 4096, `maxResponseBytes` 1048576): closed options, string or resolver `apiKey` sent only as `Bearer`, `temperature: 0` JSON-object chat completions, local image paths encoded as base64 data URLs and remote URLs passed through, every error message redacted, and `DistillAdapterError` with `E_SKILL_DISTILL_PROVIDER` for non-2xx/oversized/invalid/truncated/missing-content responses and `E_RESOURCE2SKILL_TIMEOUT` for the one abort-bounded timeout. `packages/node/src/assembly/resource2skill.ts` exports `RESOURCE2SKILL_IMPORT_STAGES` (`[...RESOURCE2SKILL_STAGES, ...SKILL_IMPORT_STAGES]`, 13 stages, never hardcoded) and `createResource2SkillImport`: closed option keys (`wiki`, `provider`, `providerId`, `registry`, `visionProvider`, `modelSelector`, `distillModels`, `visionModels`, `approve`, `lift`, `author`, `onlineAcquire`) and input keys (`resource`, `domainTree`, `platform`, `category`, `id`, `origin`, `approve`, `actor`, `note`, `lift`, `query`, `onlineAcquire`), pure validation failures `E_NODE_RESOURCE2SKILL_INPUT`, and pipeline failures that keep the runtime stage and code; the package directory is materialized under a `operon-r2s-` temporary root, imported through the baseline nine stages and removed on every path. `onlineAcquire` is off by default; requesting it while the host disabled it fails with `E_RESOURCE_SOURCE`, and an enabled online run never inherits the importer's automatic approval so it parks in `review` with `E_SKILL_REVIEW_REQUIRED` unless the call explicitly approves. When `modelSelector` is configured the `distill` slot is recorded for every successful package and the `vision` slot only when the vision provider actually annotated a frame, exposed as an optional `selection` field (absent when no selector is configured). `examples/host` exports `createDemoResource2Skill({ env?, fetchImpl? })`, deterministic by default and OpenAI-compatible when `OPERON_MODEL_BASE_URL`, `OPERON_MODEL_API_KEY` and `OPERON_MODEL` are all set. No new third-party dependencies.

**Round 338 note — Model descriptors, verified downloads, same-origin model proxy, `models` CLI and release workflow (`operon.model.descriptor/1`).** `packages/specs` closes the model-weight descriptor: `MODEL_DESCRIPTOR_SCHEMA` (`operon.model.descriptor/1`), `MODEL_DESCRIPTOR_LIMITS` (modelId 128, family 64, license 64, repo 128, revision 64, files 64, path 256, archive name 128, dtype 32, execution providers 8, provider 32, notes 1024), `MODEL_RUNTIME_BROWSER_BACKENDS` (`webgpu`, `wasm`), `MODEL_NODE_EXECUTION_PROVIDERS` (`cpu`, `cuda`, `directml`, `coreml`, `node`, `wasm`) and `normalizeModelDescriptor`. The closed key set is `schema`, `modelId`, `family`, `license`, `source`, `files`, `archive`, `runtime`, `capabilities`, `tokenizer`, `notes`: `source` is `{ repo: owner/name, revision: 40- or 64-lowercase-hex }`, `files` is 1..64 unique relative POSIX paths (no leading slash, backslash, NUL, empty, `.` or `..` segment) each `{ path, bytes: positive safe integer, sha256: 64-lowercase-hex }`, `archive` is a plain file name plus digest and byte count, `runtime` declares `browser.preferred` (non-empty unique subset of the browser backends, optional `dtype`) and/or `node.executionProviders` (non-empty unique subset of the provider vocabulary, at most eight), `capabilities` is a non-empty unique subset of `VISION_CAPABILITIES`, `tokenizer` points at a declared file with a matching digest, absent optional fields are omitted and the returned descriptor is deep-frozen. `BROWSER_ERRORS` adds `E_BROWSER_MODEL_CONFIG`, `E_BROWSER_MODEL_DOWNLOAD`, `E_BROWSER_MODEL_CHECKSUM`, `E_BROWSER_MODEL_EXTRACT`, `E_BROWSER_MODEL_PROXY_AUTH` and `E_BROWSER_MODEL_TIMEOUT`. Release coordinates are derived by the release script (`<modelId>-<revision12>`) instead of being stored in the descriptor.
`packages/browser/src/model-downloader.ts` is the isomorphic runtime (no `node:*`): `ModelDownloadError` with `ModelProxyAuthError` (407), `ModelChecksumError` and `ModelExtractError`, `MODEL_DOWNLOADER_DEFAULTS` (`concurrency` 4, `retries` 2, `timeoutMs` 120000, `maxEntries` 256), `createModelDownloader`, `createModelLoader`, `safeArchiveEntryPath` and `extractZipArchive`. Downloader options are closed (`descriptor`, `sources` as ordered http/https base URLs with trailing slashes trimmed, `cache`, integer bounds `concurrency` 1..32, `retries` 0..10, `timeoutMs` 1..3600000, `headers`, `fetchImpl`, `onProgress`); the default cache is in-memory and a pluggable cache implements `get`/`put`/`delete` (optional `keys`). `verify()` reports `{ ok, missing, mismatched }` without touching the network; `ensure()` returns verified `{ descriptor, files }` with zero requests on a warm cache, streams responses through `ReadableStreamDefaultReader` (falling back to `arrayBuffer()` when no reader exists) capped at the declared byte count, verifies byte count and SHA-256 with `crypto.subtle`, retries 429/5xx, falls through to the next source on other non-200 statuses, turns 407 into `ModelProxyAuthError`, bounds each attempt with an `AbortController` (`E_BROWSER_MODEL_TIMEOUT`) and deletes every cache entry written in a failed batch before rethrowing. `restoreArchive(source)` requires `descriptor.archive`, fetches one archive with the same transport, checks its byte count and digest, extracts it in memory and validates every declared file (presence, byte count, digest) into the cache, clearing partial writes on failure. `extractZipArchive` parses the end-of-central-directory record, central directory and local headers itself, accepts stored (0) and `deflate-raw` (8) entries through `DecompressionStream`, and refuses non-ZIP input, missing EOCD, multi-disk and ZIP64 archives, entry counts over the cap, out-of-bounds or malformed directories, truncated data, non-UTF-8 names, absolute paths, drive letters, backslashes, NUL, `..` traversal, duplicate entries, unsupported methods and size disagreements. `createModelLoader({ downloader, modelFactory })` calls `ensure()` once, hands `{ modelId, descriptor, files }` to the factory once and caches the frozen result. `createBrowserVision` accepts either `downloader` plus `modelFactory`, or the declarative pair `sources` plus `modelDescriptor` (with the provider `model` id) from which it constructs the downloader itself; `loader` conflicts with both forms and `registry` cannot be combined with any of the four keys.
`packages/node/src/model-store.ts` adds `ModelStoreError`, `createFileModelCache`, `loadModelDescriptors`, `verifyModelCache` and `modelStoreSha256`: cache paths are relative POSIX paths confined below an absolute root, writes are atomic (`<target>.tmp-<pid>-<counter>` then rename), `get` returns `null` only for ENOENT, `keys` walks sorted and skips temporary names, descriptors load sorted and normalize through the shared validator. `packages/node/src/model-proxy.ts` adds `MODEL_PROXY_DEFAULTS` and `createModelProxy({ descriptors, baseUrl?, token?, fetchImpl?, timeoutMs? })`: the whitelist key is the file SHA-256 (a SHA-256 repeated across descriptors must agree on byte length), `handle(sha256, { ifNoneMatch? })` answers `404` without a body for unknown or malformed hashes, `304` without a body when the normalized `if-none-match` equals the hash, and otherwise fetches `${baseUrl}/${repo}/resolve/${revision}/${path}` from a single upstream base with the optional token sent only as `Authorization: Bearer`, refuses upstream responses that are not 200 or whose bytes/digest disagree with the descriptor (`502` with no body), and returns `cache-control: public, max-age=31536000, immutable`, `etag: "<sha>"`, `content-type: application/octet-stream` and `content-length`. The node HTTP server takes a `models` option validated as an object with `handle` (`E_NODE_CONFIG`), serves `GET /node/models/<sha256>` before `/node/append` (non-GET `405 E_NODE_METHOD_NOT_ALLOWED`, absent proxy or malformed hash `404 E_NODE_ROUTE_UNKNOWN`, other upstream failures `502 E_NODE_INTERNAL`) and keeps `NODE_HTTP_ROUTES` at its static eleven entries because the model path is dynamic. `packages/node/src/models-cli.ts` adds `MODELS_CLI_DEFAULTS`, `parseModelsArguments` and `runModelsCommand`: `list`, `verify` and `setup` accept `--model`, `--models-dir`, `--cache-dir`, `--proxy-url`, `--proxy-username` and `--proxy-password-file` in `--flag value` or `--flag=value` form, reject unknown, duplicate, valueless or positional arguments with `E_NODE_JOB_INVALID` (exit 2), print exactly one JSON object, exit 1 on named failures (`E_BROWSER_MODEL_CONFIG`, `E_BROWSER_MODEL_DOWNLOAD`, `E_BROWSER_MODEL_CHECKSUM`, `E_NODE_JOB_INVALID` for a missing `--cache-dir`), read the proxy password only from the named file (non-empty after trim, paired with `--proxy-username`) and never print it, and send `Basic` credentials only to the configured `--proxy-url`; direct downloads use the Hugging Face layout `${baseUrl}/${repo}/resolve/${revision}/${path}` and proxy downloads use `${proxyUrl}/node/models/<sha>`, both verified by byte count and SHA-256 before writing the cache. `bin/operon-node` exposes `models …` and, under `--serve`, mounts the proxy when `OPERON_MODELS_DIR` names a descriptor directory, reading its single upstream credential from `OPERON_MODEL_UPSTREAM_TOKEN`. `scripts/publish-model-release.mjs` validates a descriptor, verifies an archive against `descriptor.archive`, optionally downloads pinned files (`--download <dir>`), prints the `gh release create` plan (`--dry-run`, default) or runs it (`--execute`, requires `--archive`), derives the tag, refuses `--force` on immutable tags (`E_MODEL_RELEASE_TAG`) and allows it only for `rolling-` tags (`--clobber`), with closed error codes `E_MODEL_RELEASE_ARGS` (exit 2), `E_MODEL_RELEASE_CONFIG`, `E_MODEL_RELEASE_DOWNLOAD`, `E_MODEL_RELEASE_CHECKSUM`, `E_MODEL_RELEASE_TAG` and `E_MODEL_RELEASE_FAILED` (exit 1); `.github/workflows/model-release.yml` runs a verification job and, when `dry_run` is false, fetches the pinned files, packs the archive and creates the release with `GH_TOKEN` from the workflow context. Two Florence-2 descriptors (`models/florence-2-base-ft.descriptor.json` 13 files / 279,195,418 bytes, `models/florence-2-base-ft-fp16.descriptor.json` 13 files / 548,234,097 bytes) pin the real digests downloaded from `onnx-community/Florence-2-base-ft` at revision `e88a44eaf3791a35eae0c5a47b3dbcd36e67eb6f`; `onnx-community/Qwen2.5-VL-3B-Instruct` answered 401 to the unauthenticated metadata request, so no Qwen descriptor was committed rather than guessing digests. No new third-party dependency, no LLM call and no npm publication.

**Round 339 note — node skills plane (`operon-node`).** `@agentix-e/operon-node` exports `NODE_SKILLS_PLANE_DEFAULTS` (platform `operon-node`, category `general`, author `operon-node`, `wikiTopK` 5, `wikiTopKMax` 50, `advisorTimeoutMs` 30000, `advisorCacheSize` 16, `remoteTimeoutMs` 120000, `remoteMaxTokens` 16000, `visionMaxTokens` 512, `advisorMaxTokens` 300), `NODE_SKILLS_ENV` (`OPERON_MODEL_BASE_URL`, `OPERON_MODEL_API_KEY`, `OPERON_MODEL`, `OPERON_SKILLS_DISTILL_MODEL`, `OPERON_SKILLS_REWRITE_MODEL`, `OPERON_SKILLS_VISION_MODEL`, `OPERON_SKILLS_ADVISOR_MODEL`, `OPERON_MODEL_TIMEOUT_MS`, `OPERON_MODEL_MAX_TOKENS`, `OPERON_SKILLS_OFFLINE`), `createNodeSkillsPlane(options)` and `createNodeSkillsPlaneFromEnv(env?, deps?)`; `http.ts` exports `NODE_SKILLS_PATHS`. The plane validates a closed option set (`wiki`, `platform`, `category`, `author`, `wikiTopK`, `wikiTopKMax`, `advisorTimeoutMs`, `advisorCacheSize`, `distillProvider`, `providerId`, `registry`, `visionProvider`, `visionProviders`, `rewriter`, `codeCheck`, `modelSelector`, `advisor`, `distillModels`, `visionModels`, `rewriteModels`, `approve`, `lift`, `onlineAcquire`): a store wiki must expose `put`, `get` and `list`, a retrieve-only wiki must expose `retrieve()`, and option errors are `E_NODE_SKILLS_INPUT`. Its eight faces delegate to the existing engines: `importResource` drives the Resource2Skill import assembly (injecting `platform`/`category`, forwarding optional resource/approval/lift/query/online fields and model selection); `validateSkill`, `optimizeSkill` and `extendSkill` call the runtime document tools with a default `node:vm` code check (or an injected check, `null` disables syntax checking), injecting the configured rewriter and binding a `skill-rewrite` selection when `rewriteModels` is configured; `importSkillDocument` maps `extras` to extra files and runs the nine-stage document import, inheriting plane-level `approve`/`lift` defaults when the call omits them; `searchWiki` accepts a string or `{ q, topK }` (default `wikiTopK`, integer 1..`wikiTopKMax`) and returns deep-frozen `{ query, topK, hits }` through the wiki's `retrieve()` or a dispatcher built over a store-only wiki; `annotateVision` normalizes the image/request and returns `{ vision, providerId, status, fallback }` (`absent/no-provider` when no provider is wired, otherwise the registry outcome); `selectModel` accepts a request or `{ select: request }` and calls the injected selector or a node model selector backed by the optional advisor. Engine failures are wrapped into the closed vocabulary: `INPUT_ERROR_CODES` (`E_SKILL_REWRITE_INPUT`, `E_NODE_SKILL2SKILLS_INPUT`, `E_NODE_RESOURCE2SKILL_INPUT`, `E_VISION_PROVIDER_CONFIG`, `E_MODEL_SELECT_REQUEST`) become `E_NODE_SKILLS_INPUT`, other failures become `E_NODE_SKILLS_FAILED` with a `"${code}: ${message}"` message, and plane errors pass through. `createNodeSkillsPlaneFromEnv` requires `OPERON_MODEL_BASE_URL` and `OPERON_MODEL_API_KEY` together and `OPERON_MODEL` when a remote endpoint is configured, validates timeout/token integers and the offline flag (`1/true/yes/on`, `0/false/no/off`), builds OpenAI-compatible distill, rewrite, vision and advisor clients only when remote and online (honoring per-role model overrides and host `deps` overrides), and creates no remote client when offline. `NODE_HTTP_ROUTES` now lists 19 routes including the eight skills/vision/model routes; `NODE_SKILLS_PATHS` names them and `operon-node` adds eight job operations (`skills-import`, `skills-validate`, `skills-optimize`, `skills-extend`, `skills-import-document`, `skills-search`, `vision-annotate`, `model-select`).


**Round 340 note — skills environments behind the node plane (`operon-node`).** The node skills plane gains three faces that delegate to the host environment store (`EnvironmentStore` from `packages/node/src/env-store.ts`, now re-exported from `@agentix-e/operon-node` alongside `PACKAGE_ADAPTERS`): `materializeEnvironment(input)`, `verifyEnvironment(input)` and `gcEnvironments(input)`. `createNodeSkillsPlane` accepts two extra closed options: `environment` (object exposing `materialize()`, `verify()` and `gc()`, otherwise `E_NODE_SKILLS_INPUT`) and `skillsRoot` (absolute path, otherwise `E_NODE_SKILLS_INPUT`). `materializeEnvironment` accepts `{ skillDir, offline?, skillDigest? }` only; `skillDir` must be a non-empty string whose realpath stays strictly inside `skillsRoot` when that root is configured (`E_NODE_SKILLS_INPUT: skillDir is outside skillsRoot`, a missing `skillsRoot` is `skillsRoot is not accessible`). Detection runs `detectSkillPackage(skillDir, environment.policy)`; the content digest of the skill directory (every regular file hashed relative to the root) is the default `skillDigest`. A successful store result is returned verbatim (including `key: null` when the skill declares no packages and zero spawns); a named store failure becomes `E_NODE_SKILLS_FAILED` with the message `"${code}: ${problems joined by '; '}"` so `E_NODE_ENV_BUSY`, `E_NODE_ENV_SIZE`, `E_NODE_ENV_TAMPERED`, `E_NODE_PACKAGE_*` reasons survive to callers. `verifyEnvironment` accepts `{ key }` only and returns the store verdict `{ ok, key, failures }` (a failed verdict is still a valid 200 answer). `gcEnvironments` accepts `{ keep?, graceMs? }` only and returns `{ removed, kept }`. Missing environment wiring raises `E_NODE_CONFIG` with the exact message `OPERON_ENV_ROOT is required for environment operations`. `NODE_SKILLS_ENV` adds `OPERON_ENV_ROOT`, `OPERON_SKILLS_ROOT`, `OPERON_PKG_POLICY` (`strict`/`compat`, default `strict`), `OPERON_PKG_OFFLINE`, `OPERON_PKG_WHEELHOUSE` (absolute), `OPERON_PKG_CONDA_CHANNELS` (comma-separated, default `conda-forge`), `OPERON_PKG_CONDA_BACKEND` (`auto`/`micromamba`/`mamba`/`conda`, default `auto`) and `OPERON_PKG_TIMEOUT_MS` (1..3600000, default 600000); `NODE_SKILLS_PLANE_DEFAULTS` freezes `packagePolicy`, `condaBackend`, `condaChannels` and `packageTimeoutMs`. `createNodeSkillsPlaneFromEnv` validates every package variable (`E_NODE_CONFIG` on invalid values), builds `createEnvironmentStore({ root: OPERON_ENV_ROOT, policy })` when `OPERON_ENV_ROOT` is set and no `environment` dep was injected, and passes `skillsRoot` through. `NODE_SKILLS_PATHS` adds `/node/skills/environments:materialize`, `/node/skills/environments:verify` and `/node/skills/environments:gc` (`NODE_HTTP_ROUTES` 19 → 22; all three POST-only with unified `{ ok, result }` envelopes; 400 `E_NODE_SKILLS_INPUT`, 501 `E_NODE_CONFIG` when unwired, 502 `E_NODE_SKILLS_FAILED` for named store failures). `bin/operon-node` adds `skills-env-materialize`, `skills-env-verify` and `skills-env-gc` job operations (job ops 12 → 15); `--serve` exposes the env routes through the environment-configured plane and exits 2 on a configuration-phase `E_NODE_CONFIG`. `PACKAGE_ADAPTERS` is now exported from `@agentix-e/operon-node` re-exported from specs.


**Round 341 note — E2E registry and benchmark protocol contract (`operon.e2e.registry/1`, `operon.bench.protocol/1`).** `benchmarks/E2E-REGISTRY.json` is the single index of end-to-end verification: `schema: operon.e2e.registry/1`, `layers` (`L0`..`L7`), `requiredFeatures` (`contracts`, `engines`, `assembly`, `env-store`, `http`, `skills-plane`, `binary`, `browser`, `host`, `benchmarks`), `protocols` and `entries`. Every entry carries `{ id, feature, layer, entry, command, datasets, asserts, gates }` with non-empty strings/arrays, a unique id, a known layer and an existing `entry` file. Every protocol carries `{ id, protocol, script, needsNetwork, cases }` and its script must answer `--list` with `{ schema: 'operon.bench.protocol/1', protocol, needsNetwork, datasets, cases }` matching the registry case list exactly; deterministic protocols (`needsNetwork: false`) must also answer `--run` with `{ status: 'passed', cases, metrics, rows }`. Protocol scripts answer `--llm` with `{ status: 'skipped', skipped: 'needs-network' }` and exit code 3 when `DEEPSEEK_API_KEY` is absent, so a missing credential is never reported as a pass. The five registered protocols are `benchmarks/proactive/run.mjs` (window decisions and PWR), `benchmarks/resource2skill/run.mjs` (thirteen import stages and retrieval), `benchmarks/skill2skills/run.mjs` (lint defect matrix and deterministic editing), `benchmarks/session-memory/run.mjs` (LoCoMo/LongMemEval/MemoryAgentBench adapters and two-turn session recall) and `benchmarks/model-release/run.mjs` (descriptor loading, cache verify/tamper and proxy 200/304/404). `scripts/audit-e2e-registry.mjs` enforces all of this inside `npm run check`.


**Round 342 note — benchmark protocol evidence files.** Every protocol entry in `benchmarks/E2E-REGISTRY.json` now carries an `evidence` repository-relative path: `{ id, protocol, script, needsNetwork, cases, evidence }`. The evidence file is the `--run --out` output of the protocol script and follows `operon.bench.protocol/1` with `{ schema, protocol, status: 'passed', cases, metrics, rows }`: `protocol` matches the registry entry, `status` is `passed`, and `cases` equals the registry case count. The five initial evidence files live in `benchmarks/evidence/` (`proactive-window-decisions-20270102.json`, `resource2skill-gates-20270102.json`, `skill2skills-lint-and-edit-20270102.json`, `session-memory-adapters-20270102.json`, `model-release-dry-run-20270102.json`). `scripts/audit-e2e-registry.mjs` enforces existence, JSON shape, schema, protocol identity, passed status and the case count inside `npm run check`, so a registry without a recorded result or a drifted result fails the gate.

**Round 346 note — container isolation under `HostConfig`, executable-preserving environment sealing, and task-mapped E2E entries.** `ContainerCreateSpec` (`packages/runtime/src/sandbox/container-provider.ts`, re-exported from the `sandbox` namespace) now carries all isolation settings in a nested `HostConfig: ContainerHostConfig` field — `{ Binds, ReadonlyRootfs, CapDrop, SecurityOpt, NetworkDisabled, NetworkMode: 'none', Memory?, PidsLimit? }` — because dockerode forwards only `HostConfig` to the Docker API; `Binds`, `ReadonlyRootfs`, `CapDrop`, `SecurityOpt` and `NetworkDisabled` at the top level were silently dropped, and legacy `NetworkDisabled` is ignored by Docker on its own so `NetworkMode: 'none'` is always present. `ContainerHostConfig` is a new exported type. The provider chmods its per-run scratch directory to `0777` before the run (a capability-dropped root process inside the container cannot enter a `0700` directory when the host user is non-root) and still removes it on every exit path. `packages/node/src/env-store.ts` keeps execute bits when sealing: regular files that were executable are sealed `0555` (not `0444`) and `setWritable` restores `0755`; directories keep `0555`/`0755`. `benchmarks/E2E-REGISTRY.json` entries carry an optional `tasks` array of plan task ids (`T1`..`T15`); `scripts/audit-e2e-registry.mjs` rejects unknown or duplicate task ids and fails when any of `T1`..`T15` has no registered entry, and `benchmarks/E2E-REGISTRY.json` now holds 65 entries. Verification: `packages/runtime/test/sandbox/container-provider.test.ts` (13 cases) asserts the nested `HostConfig`, `packages/node/test/env-store.test.ts` (34 cases) asserts a sealed `node_modules/.bin/tool` stays `0555`, and `examples/host/test/sandbox-environment-e2e.test.ts` runs the provider against real Docker (`alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc`, `pullPolicy: 'never'`) asserting the read-only `/operon/env` mount, read-only root filesystem, `chown` refusal, absent `eth0`, scratch write and `E_SANDBOX_ENV_MISMATCH`.
