# Host integration guide

> **Terminology.** A *host* in this guide is an application that embeds an Operon library package and injects ports, policies and storage. The repository's runnable hosts — `@agentix-e/operon-node`, `@agentix-e/operon-cluster`, `@agentix-e/operon-federation` and `@agentix-e/operon-browser` — are Operon's own environment adapters: each binds Operon to one environment, owns its process or tab lifecycle, and never imports another host. None of them owns the cross-engine composition: the six engines (`oak`, `agent`, `skills`, `workflow`, `sandbox`, `gateway`) live inside the host-neutral `@agentix-e/operon-runtime` package and are exported as namespaces from its server entry; the browser-safe subset (`oak` core and `agent`) is exported from the `@agentix-e/operon-runtime/browser` subpath. Hosts and external applications depend on `@agentix-e/operon-runtime` (and the browser host on `./browser`), never on an engine package. `examples/host` is an example host application's wiring, not a package.
>
> **Former engine package names.** Before Round 234 the engines were published as `@agentix-e/operon-oak`, `operon-agent`, `operon-skills`, `operon-workflow`, `operon-sandbox` and `operon-gateway`. Those names now map to the `oak`, `agent`, `skills`, `workflow`, `sandbox` and `gateway` namespaces of `@agentix-e/operon-runtime`; the snippets on this page use the current form, while later round notes that mention the former names describe the same code.

This guide shows how a host service embeds the public Operon packages without
copying package internals or depending on any one storage, model or review
backend. Every snippet imports only from built package output and has been run
against the repository build.

## 1. Async host driver for workflow calls

`stepOnce` is deliberately synchronous: it reads no clock, random source or I/O
and returns the next program counter, state, effect and at most one fault. When
a host capability must be awaited (database, remote engine, approval service),
keep `stepOnce` authoritative and resolve only `call` instructions first:
compute the call arguments with `evaluate`, await the host handler, then feed
the resolved value back to `stepOnce` through a one-entry registry so the step
still records the canonical `{ kind: 'call', name, out, resultDigest }` effect.

```js
import { workflow as __workflow } from '@agentix-e/operon-runtime';
const { compileDefinition, evaluate, initialState, stepOnce } = __workflow;

async function runProgramAsync(program, functions, input = null) {
  let pc = 0;
  let state = initialState(input);
  let resolved = null;
  for (;;) {
    const instruction = program.code[pc];
    if (instruction?.op === 'call' && resolved === null) {
      const env = { input: state.input, vars: state.vars, output: state.output };
      const args = {};
      for (const [key, expr] of Object.entries(instruction.with ?? {})) {
        args[key] = evaluate(expr, env);
      }
      resolved = { name: instruction.name, value: await functions[instruction.name](args) };
    }
    const registry = resolved === null ? functions : { [resolved.name]: () => resolved.value };
    const step = stepOnce({ program, pc, state, functions: registry });
    if (step.fault) throw Object.assign(new Error(step.fault.title), { code: step.fault.type });
    if (resolved !== null) resolved = null;
    if (step.done) return step.state;
    pc = step.pc;
    state = step.state;
  }
}

const compiled = compileDefinition({
  document: { dsl: '1.1.0', namespace: 'demo', name: 'async-host-demo', version: '1.0.0' },
  do: [
    { set: { city: 'Paris' } },
    { call: 'lookupWeather', with: { city: '${ .vars.city }' }, output: 'weather' },
  ],
});
const finalState = await runProgramAsync(compiled.program, {
  lookupWeather: async ({ city }) => `${city}: 18C`,
});
// finalState.vars -> { city: 'Paris', weather: 'Paris: 18C' }
```

For durable runs, the same effect stream is what `createRuntime` journals:
resolve `call` effects in the host, commit the step, and resume from the
committed position after a crash. Do not re-run a resolved call on replay.

## 2. Host-owned contract injection

Operon packages never import host code. A host defines its own closed contract
set and injects implementations as functions or adapters at construction time
(for example `functions` for workflow calls, `store` for reviews, `provider`
for sandbox runs). Two rules keep injection honest:

- **Missing capability degrades explicitly.** Return a typed outcome
  `{ available: false, degraded: true, code }` (or the feature's typed result
  shape) instead of throwing an untyped error or silently skipping the step.
- **The package owns provenance.** Injected identities appear in the recorded
  event/details (provider name, digest, step count); calls and decisions are
  journaled with the injected implementation's identity rather than trusted
  from caller text.

`createSkillReview` follows this pattern: with no review provider injected,
`review.review()` resolves to a degraded outcome carrying
`E_HITL_PROVIDER_ABSENT` instead of pretending the candidate passed.

## 3. Review flow integration

A host combines the agent's `ReviewStore` with the skills package's
`createSkillReview` flow. The store owns revisions, threads and decisions; the
flow maps `/steps/<index>` pointers, archives proposals and gates registration
on an approval from an actor other than the author.

```js
import { agent as __agent, skills as __skills } from '@agentix-e/operon-runtime';
const { ReviewStore } = __agent;
const { createSkillReview } = __skills;

const store = new ReviewStore();
const review = createSkillReview({
  store,
  onEvent: (event) => { /* stream review events to the UI */ },
});

const skill = {
  path: ['refund', 'policy'],
  name: 'refund.policy',
  steps: [
    { op: 'fetch', tool: 'orders.get' },
    { op: 'verify', guard: 'amount <= limit' },
    { op: 'post', tool: 'refunds.create' },
  ],
};

const submitted = review.submit(skill, { revision: 'r1', author: 'alice' });
// submitted -> { reviewId, revision: 'r1', digest, steps: 3, carried: 0, orphaned: 0 }

const annotated = review.annotate({ pointer: '/steps/1', body: 'check limit source', author: 'bob' });
const thread = review.status().threads[0];
review.resolve({ threadId: thread.id, actor: 'bob' });

const decided = review.decide({
  decision: 'approve',
  actor: 'bob',
  expectedRevision: 'r1',
  expectedDigest: review.status().digest,
});
// decided.ok === true; a different actor from the author is required
// (self-approval is refused with E_REVIEW_SELF_REVIEW)

const hostWiki = { put(node) { return { stored: node }; } };
const registered = review.register({ wiki: hostWiki });
// registered.ok === true; without an approval it refuses with E_SKILL_REVIEW_REQUIRED
```

## 4. Sandbox gateway guide

Providers are registered before the registry is frozen; a late registration is
refused with `E_REGISTRY_FROZEN` instead of changing isolation after boot.

```js
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const {
  createProviderRegistry, createSandboxGateway, resolveAdmission,
  scriptedChannel, queuedChannel,
} = __sandbox;

const registry = createProviderRegistry();
registry.register('host-tool', {
  run: async (request) => ({ exitCode: 0, stdout: request.command.join(' '), artifacts: [] }),
});
registry.freeze(); // ['host-tool']

const gateway = createSandboxGateway({
  registry,
  providerId: 'host-tool',
  declaredTier: 'J+D',
  available: ['J+D'],
  profile: 'production',
});
const result = await gateway.run({ opId: 'op-1', command: ['/bin/echo', 'hi'] });
// result: exitCode 0, stdoutBytes, checks { effectiveTier: 'J+D', degraded: false, providerId }
```

Contracts checked by the gateway:

- `validateRunRequest` accepts a closed 12-field request
  (`opId`, `skillDigest`, `runtime`, `intent`, `capabilities`, `command`,
  `stdinBytes`, `mounts`, `limits`, `network`, `closureEpoch`) and refuses
  unknown fields with `E_SANDBOX_REQUEST_INVALID`.
- `resolveAdmission({ declared, available, profile })` picks the declared tier
  when available and otherwise falls back only to a lower tier. Production
  refuses tier `J` both at assembly and at resolve time with
  `E_SANDBOX_TIER_NOT_PRODUCTION`; `degraded` is true when the effective tier
  differs from the declared one.
- Human-in-the-loop channels: `scriptedChannel(['approve'])` returns scripted
  answers synchronously and refuses an exhausted queue with `E_HITL_EXHAUSTED`.
  `queuedChannel({ timeoutMs })` returns a pending promise per `ask()`, accepts
  answers with `answer(id, decision)`, exposes `pending()` and rejects pending
  asks with `E_HITL_TIMEOUT` or `E_HITL_CLOSED` on `close()`.

## 5. Deterministic evidence

Strip wall-clock and other run-local fields before hashing, then serialize with
the canonical JSON encoder and hash its UTF-8 bytes. Two runs with the same
logical outcome then produce the same digest.

```js
import { createHash } from 'node:crypto';
import { workflow as __workflow } from '@agentix-e/operon-runtime';
const { canonical, hash } = __workflow;

function evidenceDigest(record) {
  const { startedAt, finishedAt, durationMs, ...stable } = record;
  const text = canonical(stable); // key-sorted, deterministic JSON
  return { digest: hash(stable), sha256: createHash('sha256').update(text).digest('hex') };
}
```

## 6. Error-code namespaces

Each package exports its stable codes as a frozen constants object; branch on
`error.code` (never on message text). The main vocabularies are:

| Package / namespace | Constants object | Prefix / examples |
|---|---|---|
| `@agentix-e/operon-specs` | `SKILL_ERRORS`, `STORAGE_ERRORS`, `REVIEW_ERRORS` | `E_SKILL_*`, `E_STORAGE_*`, `E_REVIEW_*` (e.g. `E_SKILL_REVIEW_REQUIRED`, `E_REVIEW_SELF_REVIEW`) |
| `runtime` — `workflow` namespace | `WORKFLOW_ERRORS` | `E_WORKFLOW_*`, `E_FUNCTION_DESCRIPTOR_INVALID`, `E_TOOL_UNRESOLVED`, `E_STEP_LIMIT` |
| `runtime` — `sandbox` namespace | `SANDBOX_ERRORS` | `E_SANDBOX_*`, `E_EGRESS_*`, `E_APPROVAL_*`, `E_HITL_*`, `E_REGISTRY_FROZEN` |
| `runtime` — `skills` namespace | `SkillReviewError` / `SKILL_REVIEW_PROVIDER_ERRORS` | review-flow refusals plus provider codes `E_HITL_PROVIDER_*` |
| `runtime` — `agent` namespace | `COMPILER_ERRORS`, `LOOP_ERRORS`, `VERDICT_ERRORS`, `AGUI_ERRORS`, `OUTBOX_ERRORS` | review/plan/loop refusal families |
| `@agentix-e/operon-cluster` | `CLUSTER_ERRORS` | `E_CLUSTER_*` plus HTTP status mapping via `PROBLEM_STATUS` |
| `@agentix-e/operon-federation` | `FEDERATION_ERRORS` | `E_FEDERATION_*` |
| `@agentix-e/operon-node` | `NODE_ERRORS`, `STORAGE_ERROR_CODES` | storage and node port refusals |
| `@agentix-e/operon-playground` | `PLAYGROUND_ERRORS` | `E_PLAYGROUND_*` |
| `runtime` — `skills` namespace (API skill layer) | `API_SKILL_ERRORS` | `E_APISKILL_*` and planner/HTTP codes |

## 7. External evaluation harnesses with DeepSeek

An external harness can use DeepSeek whenever it can point at an
OpenAI-compatible `/chat/completions` endpoint. That is the same contract the
API-skill clients already speak, so no Operon-specific harness shim is needed:

```bash
export OPENAI_BASE_URL="https://api.deepseek.com/v1"   # harness setting name varies
export OPENAI_API_KEY="$DEEPSEEK_API_KEY"              # injected by the Runner secret
export OPENAI_MODEL="deepseek-chat"                    # or deepseek-reasoner
```

Use `deepseek-chat` for the non-reasoning arm and `deepseek-reasoner` for the
reasoning arm; when a reasoning response carries `reasoning_content`, replay it
verbatim on the next tool-carrying request as required by DeepSeek thinking
mode. Only the harness process receives the key; it is never written into a
report, fixture, commit or `.env` file.

Harnesses fall into two groups:

- **Configurable base URL** (the common case for agent-safety and tool-use
  suites): set the base URL, model and key in the harness configuration and
  leave the official scorer and task files untouched. Record the model, prompt
  and tool-choice settings next to the score so the comparison is reproducible.
- **Vendor-wired client**: keep the harness's task runner and scorer, replace
  only its model transport with `createChatClient` (plain text),
  `createToolCallClient` (native tools) or `createOpenAICompatiblePlanner`
  (planner/judge JSON). All three enforce `maxRequests` / `maxTotalTokens`
  before the network, retry HTTP 429 and 5xx with the pinned policy, and keep
  the API key out of errors and stats.

The workflows in this repository follow that split. RESTBench
(`scripts/restbench-benchmark.mjs`), BFCL single-turn
(`scripts/bfcl-benchmark.mjs`), BFCL multi-turn
(`scripts/bfcl-multi-turn-benchmark.mjs`) and the paired judge
(`benchmarks/judge-paired/run.mjs`) run the provider-agnostic clients against
the pinned official datasets under explicit request and token budgets.
`bfcl.yml` and `bfcl-multi-turn.yml` also accept `system_prompt` and
`tool_choice` dispatch inputs for preregistered ablations; the arm report
records `systemPromptHash` (SHA-256 of the prepended system prompt, or `null`)
and `toolChoice` (`auto` / `none` / `required`, or `null` when the client
default applied). Both scripts accept the literal prompt or the token
`@tool_discipline`, which resolves to the package's exported
`BFCL_TOOL_DISCIPLINE_PROMPT` so hosts and harnesses share one measured
constant instead of retyping it. The measured prompt is pinned by SHA-256 in
`benchmarks/runner-config.json` (`presets.tool_discipline.promptSha256`); both
`scripts/check-runner-config.mjs` and the product test recompute that digest
from the built constant, so the harness text and the measured evidence cannot
drift apart. Prompt and tool-choice changes are reported as an ablation arm,
never folded into the upstream scoring code.

Round 229 exposes the Open Workflow `run` task to hosts through two optional `OwsRunOptions` ports: `processes` (`shell`, `script` and `container` overrides, with `createProcessRuntime({ docker })` to inject a preconfigured Docker client) and `resolveWorkflow` (child-document lookup keyed by namespace/name/version). The default runtime is the host's `/bin/sh`, `node`/`python3` and a lazy dockerode 5.0.1 Docker Engine client; comparing the alternatives, dockerode speaks the Engine API directly with typed create/attach/wait/logs/remove calls and multiplexed log decoding, whereas a CLI invocation requires a `docker` binary and fragile stdout parsing and a raw HTTP client would reimplement the multiplexed attach protocol without benefit. Operon stays image-free: no Operon image or Helm chart is produced; hosts provide a Docker-compatible engine (Docker, or Podman's Docker socket) or inject their own runtime, and container tasks fail with `E_WORKFLOW_OWS_RUNTIME` when no engine is reachable.

Round 230 exposes Open Workflow event, scheduling and extension controls to hosts. `OwsRunOptions.eventBus` accepts any `OwsEventBus` (the default per-run bus is in-memory and is not shared across runs); `createEventBus()` provides the in-memory bus and `readEventValue(event, read)` projects CloudEvents. Hosts that schedule workflow instances call `isValidCronExpression`/`nextCronTime`/`nextScheduledRunAt` and project triggering events with `scheduledWorkflowInput`, then launch `runOpenWorkflowDocument`; workflow `timeout` is enforced inside the run and aborts active event subscriptions through the `AbortSignal`, so hosts do not need a second timer. `use.extensions` executes in the same run and trace as the wrapped task, tagging before/after tasks under `/extensions/<name>/before|after`, so host audit consumers see the full chain; extension hooks never recurse into nested extensions.

Round 231 exposes the compiled semantic kernel to hosts as the `oak` namespace of `@agentix-e/operon-runtime`. A host injects a store through `OakKernelProvider` (`operon.oak.provider/1`, validated by `assertOakProvider`) instead of depending on a concrete store: compile a kernel from a schema, records and pinned evaluator; read its frozen definition view; execute read-only queries that return a structured verdict (refused queries are 200 with `ok: false`, never transport errors); propose signed sigma patches and approve them as new generations; and read lineage, audit head, bundle and bounded read model. The built-in `createOakProvider()` is the reference implementation; it owns no host memory provider and the contract names no host type, so a host with its own storage or audit backend supplies its own implementation without changing the package. `createOakRouter(provider)` serves the seven §14.12 routes without a socket, and `createOakServer({ provider | router, tls, maxBodyBytes })` wraps it in `node:http` or `node:https`; supplying `tls.ca` enforces mutual TLS. Compile and patch-proposal posts honour `Idempotency-Key` (same key and body replay, same key with a different route or body is `409 E_OAK_IDEMPOTENCY_CONFLICT`). Audit entries are ordinary 13-element chain entries under `db-node/audit/chain/v1`, so a host audit verifier can check kernel events and compare heads with node events without translation; `buildBundle`/`verifyBundle` give a third party the evidence without the repository.

Round 232 makes OaK a host-injected capability. A host composes `agent` with `oak: createOakPort(kernel)` (or with one of the four cortex-backed reference ports `createBrowserOakKernelPort` / `createNodeOakKernelPort` / `createClusterOakKernelPort` / `createFederationOakKernelPort` from `@agentix-e/operon-{browser,node,cluster,federation}`). Each host adapter takes `{ cortex, ontology, records, functions?, evaluatorId? }`: cortex is injected as a value with `compileOntology(document)`, its returned `fingerprint` becomes the kernel evaluator digest, the ontology document is validated and compiled by `ontologyKernel`, and the result is wrapped by `createOakPort` into an `operon.oak.port/1` port. Pass `agent.oakTools()` (or `projectOakTools(port)`) into `resolveCapabilities(definition, { tools, skills })`; `agent.executeEffect({ type: 'tool', tool, args, slots? })` then calls the port and returns `kind: 'oak'` with the structured tool result. Cortex is never imported by a product package: `scripts/check-imports.mjs` allows the word only in host `memory-cortex.ts`, `oak-cortex.ts` and `index.ts`, and the oak root entry is browser-safety-gated. For a portable host, `createOakPort` accepts any frozen `OakKernel`; the server entry's `oak.createOakServer` (the `oak` namespace re-exports the HTTP adapter; it is not reachable from `@agentix-e/operon-runtime/browser`) serves the seven routes over `node:http`/`node:https` with the same provider contract.

Round 235 adds the host-neutral composition root to `@agentix-e/operon-runtime`. A host stops assembling engines itself and supplies an environment to `createOperonRuntime(environment)`: `{ sandbox: { registry, providerId, declaredTier?, available?, profile? }, journal?, epoch?, functions?, workerId?, leaseTicks?, nowTick?, history?, skills?, memory?, oak?, limits? }`. The result is `{ agent, workflow, sandbox, skills, submitPlan }`: `agent` is wired with an async `IWorkflowClient` view over the workflow engine (`workflow.client`, sharing its idempotency map with `workflow.local`), the sandbox gateway adapted to the specs `SandboxProvider`, and the `SkillWiki` adapted to the specs `SkillIndex`. `submitPlan(draft, input?, { start?, drive? })` projects a plan draft with `planToWorkflowDefinition` (a valid workflow definition for `set`, `call`, `run`, `wait`, `emit` and `listen`; fields the definition cannot carry are refused by name), starts it through the async port and drives it; `planToOpenWorkflowDocument` projects `set`/`call`/`emit` into a valid Open Workflow 1.1.0 document. The local workflow client interface is now `WorkflowClient` (its sync/`drive` surface); `IWorkflowClient` names only the async specs port, which `toAsyncWorkflowClient` and `createAsyncWorkflowClient` implement. The bin contracts use the same rule: `agent-worker`'s `execute.runtimeModule` names an ESM file exporting `createOperonRuntime` (the product export) and the bin passes `execute.environment` to it, while `agent-dispatcher` and `sandbox-gateway` load a module whose default export is the port value itself (`deliver(entry)`, a provider object with `run(request)`).

Round 236 wires the composition root into a runnable example host and turns the wiring audit into a gate. `examples/host` adds `createRuntimeHost(options)`, which composes `createOperonRuntime` with the node host in one process: `providerId`/`provider` are registered in a frozen sandbox registry; `sandboxTier` (default `S2`) is mapped to its provider tier for the runtime's sandbox environment and admitted by the node assembly through `resolveIsolationAdmission`; `available` (default `['J+D']`) and `profile` (default `production`) reach both; `capabilities` defaults to `full`; `storageFile`/`journalFile` default to in-memory and also accept files; optional `functions`, `memory`, `oak`, `skills` and `limits` pass straight to the composition root; `server` overrides the node listener. The result is `{ storage, assembly, runtime, agentDelegate, server }`: node storage, node assembly, the wired runtime, a node agent delegate over that storage, and the node HTTP server with `/node/agent/delegate` mounted. `createRuntimeEffectExecutor({ runtime, tools })` is the delegate's executor: `run` effects cross the runtime sandbox port and return `runResultToJson` (JSON with base64 bytes), `tool` effects call a host tool with `{ sessionId, runId, opId, pc }` (`undefined` becomes `null`), and malformed commands/args, unknown tools and unsupported effect types are refused with `E_HOST_EFFECT_INPUT`, `E_HOST_TOOL_UNKNOWN` and `E_HOST_EFFECT_UNSUPPORTED` (a thrown failure keeps its code or becomes `E_HOST_EFFECT_FAILED`). The host stays an application: the node package still contains no cross-engine wiring. `scripts/audit-wiring.mjs` now fails on broken wiring invariants (a bin factory with no product owner, engine cross-imports, compose not consuming the four engines, a host importing another host) and runs as a CI step; new tests in `examples/host/test/runtime-effect.test.ts` and `examples/host/test/runtime-host.test.ts` (8 cases) drive a real node server over HTTP with real storage and journal files. Verification: `npm run typecheck` clean; `npm run check` 2,305 tests / 2,302 pass / 0 fail / 3 skipped; `npm run coverage` 335 source files at 100.00% on all four dimensions; zero LLM calls, CNY 0; not published to npm, not claimed SOTA.

Round 237 removes the prototype experiment suite from `AgentiX-E/operon-docs` and makes this repository self-contained for verification: the ten pinned evidence files referenced by `benchmarks/runner-config.json` now live in `benchmarks/evidence/`, that config and the competitor-suite registry point at `AgentiX-E/operon`, the OpenAPI description moved to `docs/operon.openapi.yaml`, and a new `docs/contracts.md` states the cross-feature contracts (layer ownership, closed ports, the agent↔workflow projection and execution contract, the composition environment, bin contracts and the gateway edge). `scripts/check-imports.mjs` no longer names the removed prototype. Verification: `npm run check` 2,305 tests / 2,302 pass / 0 fail / 3 skipped; `npm run coverage` 335 source files at 100.00% on all four dimensions; `node scripts/audit-wiring.mjs` status OK; zero LLM calls, CNY 0; not published to npm, no SOTA claim.

Round 295 makes `operon-worker` the host the round-230 paragraph describes rather than leaving the scheduling loop to each caller. A job may carry an `ows` document instead of a `definition`: the worker compiles it, reports the next fire time from `nextScheduledRunAt` (using `at` as the cursor and `completedAt` for an `after` schedule), projects `schedule.on` events into the run input with `scheduledWorkflowInput` and runs the document once with `runOpenWorkflowDocument`; `--check` validates either job shape without running it (every issue reported) and `--print` prints a definition with `printDefinition`. Exit 0 is a completed run or a clean check, 1 a failed run or an invalid document, 2 an unreadable job. `skill-worker` adds `op: 'arazzo'` for `toArazzo`. Functions are still library-only: a run whose tasks call host functions goes through `runOpenWorkflowDocument(compiled, input, { functions })`. Contract: `docs/contracts.md §34`.

Round 296 closes the assembly gap named in round 232 and the host part of the capability baseline. `createRuntimeHost({ oakCortex })` builds the node OaK port from a cortex compiler (`compileOntology`); `oak` and `oakCortex` are mutually exclusive (`HOST_ERRORS.INPUT`). `createHost(options)` accepts `agent` and returns it as `HostAgent | null`; passing options builds the runner with the built-in ask port (`offeredTools` `['operon_ask_user']`) and `close()` drains pending questions. For a host that offers the sandbox network tools, `examples/host/src/egress.ts` composes the guarded fetcher and the toolkit in one call: `createHostSandboxToolkit({ egress: { guard, hop, maxRedirects?, maxBytes? }, webSearch?, apiClient?, services? })` builds the fetcher with `createEgressFetch` and passes it to `createSandboxToolkit`, so `api_call` and `web_search` share one guard and one hop transport; `createHostEgressFetch` exposes the fetcher alone. Contract: `docs/contracts.md §35`.

**Round 328 — `createProcessRuntime({ envPolicy })`.** A host that embeds the Open Workflow `run` task chooses which host variables its shell and script children inherit: `{ inherit: 'allowlist', allow: [...] }` (default `PATH`, `LANG`, `TZ`), `{ inherit: 'all' }` for the previous whole-environment behavior, or `{ inherit: 'none' }`. The workflow's own `environment` map is always forwarded and overrides the scratch `HOME` / `TMPDIR` when declared; otherwise each call gets a private scratch directory that is removed on success, failure and failed start. A host that needs a different interpreter path should inject its own `processes` override (`OwsProcessRuntime`), because a child that cannot be started is refused with `E_WORKFLOW_OWS_RUNTIME` and `details.executable` rather than silently retried. Container tasks receive only the declared environment; bind mounts take an optional `:ro` suffix or `{ hostPath, readOnly }` and a read-write mount of a protected host path is refused in-process before the Docker-compatible engine is contacted.

**Round 329 — host package plane and environment store.** A host that lets skills declare package dependencies now injects one environment store into `createPackagePlane({ environment, policy?, offline?, timeoutMs?, adapters?, env? })` and gets back a `binding` with the read-only `pathEntries` and `PATH`/`PYTHONNOUSERSITE` style `vars` a sandbox should expose; `createEnvironmentStore({ root, policy?, runner?, now?, platform?, runtimes?, maxBytes?, env? })` owns materialization, locking (`E_NODE_ENV_BUSY` on a held `<key>.lock`), lock-drift refusal (`E_NODE_PACKAGE_LOCK_DRIFT`), file-level tamper verification (`E_NODE_ENV_TAMPERED`), GC and manifest listing. Strict mode is the default and plans only argv arrays: no shell, no package scripts, no sdist, no `uv run`; `mode: 'compat'` keeps the legacy `pip --target`/`npm install`/`uv run` commands for migration only. Seed the store's process environment with `env: { PATH }` when the host's package managers live outside the default `PATH`; the store never forwards other host variables (`HOME`, tokens) unless injected. `createExternalSkillImport` accepts either an injected `environment` store or an `OPERON_ENV_ROOT` directory (an empty value is treated as unset; a blocked root fails at `install` before any manager runs). Contract: `docs/contracts.md §10`, §12 and the Round 329 note.

**Round 330 — host environment binding for sandbox runs.** A host that installs skill environments (Round 329) can now bind them to sandbox requests. Pass the node store's resolver straight through: `createEnvironmentResolver(store)` already returns `{ key, root, layout, manifestDigest, skillDigest, pathEntries, vars, runtimes }`, which is the sandbox `EnvironmentResolver` binding shape. Register `createContainerSandboxProvider({ engine?, images: { default, python?, node? }, envResolver, pullPolicy?, memoryBytes?, pidsLimit?, scratchRoot? })` as the rootfs provider, or implement your own `SandboxProvider` whose `describe()` returns `{ providerId, capabilities, filesystem: 'rootfs', envBinding: true, network: false }` and which calls `resolveEnvBinding`, `buildEnvVars` and `assertExecutableInside` from the `sandbox` namespace. A request with `environment: { key }` on a provider without `envBinding && rootfs` is `E_SANDBOX_ENV_UNSUPPORTED` with zero provider calls; an unmaterialized key is `E_SANDBOX_ENV_MISSING`, a skill digest disagreement `E_SANDBOX_ENV_MISMATCH`, and an executable outside the environment root or system directories `E_SANDBOX_ENV_EXEC_OUTSIDE`. An agent `run` effect may carry `environmentKey` (64 lowercase hex); it fills `environment: { key }` on the request, and a malformed key is refused as `E_EFFECT_INVALID` without touching any port. The provider never reads `process.env`: compose a scratch directory per run and pass it to `buildEnvVars`. Contract: `docs/contracts.md §8` and the Round 330 note.


**Round 331 — proactive consultation, session context and browser perception.** A browser host can now run the agent runtime without CDP and give it a perception loop: call `perceive({ observation, image?, tick? })` with either a DOM accessor (`url()`, `title()`, optional `visibility()`, `lines()`, `text()`, `controls()`, `nodeCount()`, `htmlBytes()`) or a plain snapshot object; the runtime diffs against the previous snapshot, hashes the frame when supplied, and returns a frozen `operon.perception/1` envelope, or `null` when nothing changed. Pass `{ proactive: true | { enabled?, minConfidence?, gate? } }` to wire a deterministic proactive gate: `consult({ envelope, message, confidence?, query?, sessionId? })` returns an `operon.proactive.decision/1` with one of `disabled`, `already-spoken`, `low-confidence`, `gate-declined`, `speak`; disabled performs zero memory recalls and zero gate calls. Pass `{ session: { id?, ledger?, recallScope? } }` to bind a session: the runtime generates `session-<hash>` when `id` is omitted, creates an in-memory ledger when `ledger` is omitted, and merges `{ sessionId, scope, beforeTurn }` into `recall` requests and `{ sessionId, turn }` into `propose` requests (an object context from the caller is preserved and extended; a non-object context is `E_BROWSER_AGENT_CONFIG`). Ledgers can be shared across runtimes by injecting one `createSessionLedger({ now?, hash?, maxTurnsPerSession?, writeBehind? })`; appending turns, then `flush(propose)` writes pending turns in session/ordinal order and stops on the first failure. Contract: `docs/contracts.md` Round 331 note.

**Round 332 — vision text providers and dynamic model selection.** A host that wants image understanding injects a vision provider instead of bundling an inference runtime: `createVisionProviderRegistry(providers, { loadTimeoutMs?, taskTimeoutMs?, ranker? })` from `@agentix-e/operon-runtime` (also re-exported by `@agentix-e/operon-browser`) accepts any `{ id, contract?, modelId?, kind?, capabilities?, load?, annotate(input, request) }` and returns `ready`, `absent` or `degraded` outcomes; failures become a closed outcome and the observation stays intact. For local Florence-2 inference, supply a runner with `run({ task, prompt, input, maxTokens?, locale? })` and optional `ready()` to `createFlorence2VisionProvider`; the product imports no ONNX or transformer runtime. For a remote OpenAI-compatible endpoint, use `createOpenAICompatibleVisionProvider({ baseUrl, model, apiKey?, path?, timeoutMs?, maxTokens?, headers?, fetchImpl? })` from `@agentix-e/operon-node`; the API key may be a string or resolver and appears only in the Authorization header, every error is redacted and responses are validated by `normalizeVisionAnnotation`. A browser host wires the same capabilities as `createBrowserAgentRuntime({ vision: true | options })`, calls `annotateImage(input, request?)` and reads `census()` plus the exported `OPERON_VISION` switch; `perceive` stays the DOM/frame-keyframe channel. For visual frames without a vision model, `skills.visualResourceFromFrames(frames, options)` in `@agentix-e/operon-runtime` produces a deterministic `visual` Resource ready for ingest. Model choice is likewise injected: `createModelSelector({ advisor?, advisorTimeoutMs?, cacheSize? })` hard-filters candidates and always returns a heuristic plan unless an advisor chooses another feasible id; `createOpenAICompatibleModelAdvisor({ baseUrl, apiKey, model, path?, timeoutMs?, maxTokens? })` implements the advisor over `/chat/completions` at `temperature: 0`, and `createNodeModelSelector` composes it for node hosts. `selectModelBinding(selector, { name, request })` resolves the chosen candidate to its concrete `modelId` for a slot, and `resourceSelectionFeatures(input)` derives the deterministic feature object a host puts on a selection request. With no advisor configured the selector performs zero network calls. Contract: `docs/contracts.md` Round 332 note.

**Round 333 — proactive skills steward in a host.** A host exposing the skills side of the proactive loop calls `createProactiveSkillSteward({ switch, dispatcher, wiki, now?, ...thresholds })` from the `skills` namespace and reads its switch from `resolveProactiveSkillsSwitch(env.OPERON_PROACTIVE_SKILLS)` or its own boolean; `consider`, `reviewTraces`, `reviewHealth` and `recordOutcome` answer frozen results, and the steward only proposes (distill/refine/deprecate) — importing or editing skills stays with the host's authority. `examples/host` demonstrates the wiring via `createDemoSkillSteward`.

**Round 334 — node proactive authority and session host.** A node host can attach the proactive controller to its journal with `createNodeProactiveAuthority({ storage, memory?, ... })` and its session ledger with `createNodeSessionHost({ ledger?, memory? })`; both are also reachable through the node HTTP server (`POST /node/proactive/consult`, `POST /node/proactive/spoken`, `POST /node/session/turn`, `POST /node/session/recall`, `GET /node/session/summary`). Pass `expectedAuthority` when a caller must win a race (the loser reads `E_AGENT_HOST_AUTHORITY_STALE`) and supply a memory host only when remote recall is wanted — without one the remote branch is skipped and the local prefilter still decides.

**Round 335 — Skill2Skills tools in a host.** A host that offers document validation, repair, optimization and import calls `createSkill2Skills({ wiki, rewriter?, codeCheck?, author?, dispatcher?, modelSelector?, rewriteModels? })` from `@agentix-e/operon-node`; `validate`/`fix`/`optimizeSync`/`optimize`/`extend`/`optimizeFromTraces` mirror the runtime tools, and `importDocument({ text, files?, platform, category, id, origin, ... })` validates, materializes the document plus extras in a temporary directory, walks the nine audited import stages and returns ten stage records (`SKILL2SKILLS_IMPORT_STAGES`); a refused validation or import never writes the wiki and always removes the temporary tree. Inject `createVmCodeCheck()` (the default) to compile-check `js`/`json` attached files without executing them, pass `null` to skip syntax checks, or supply a host `CodeCheckPort`. When optimize/extend should choose among models, pass a `modelSelector` together with a non-empty `rewriteModels` list; a `selection` field is returned only when a rewrite actually ran. For an OpenAI-compatible rewriter use `createOpenAICompatibleSkillRewriter({ baseUrl, apiKey, model })` (string or resolver key, `temperature: 0`, JSON-only reply); `createDemoSkill2Skills({ env })` wires a demo wiki with the deterministic rewriter by default and switches to the OpenAI-compatible one when `OPERON_MODEL_BASE_URL`, `OPERON_MODEL_API_KEY` and `OPERON_MODEL` are all present.


**Round 336 — exposing sessions to a browser host.** A host that wants the Playground session panel exposes three routes with `createSessionSurfaceHost({ memory? })` from `@agentix-e/operon-example-host` (or an equivalent surface of its own) and declares the default session id in the page with `<meta name="operon-sessions" content="<sessionId>">`. `POST /sessions/turns` takes `{ sessionId, role, text, origin?, skillRef?, meta? }` and answers one turn; `GET /sessions/turns?sessionId=...` answers `{ sessionId, turns }`; `GET /sessions/summary?sessionId=...` answers the summary; `POST /sessions/recall` takes `{ sessionId, query, scope?, limit?, ticket? }` and answers `{ sessionId, context, recalled }` after forwarding the closed `SessionContext` (`beforeTurn` at the next ordinal) to the injected memory provider. Every reply carries the five-key envelope and every refusal is named: `E_HOST_INPUT` (400) for a malformed body, query or unknown route, `E_HOST_SESSION_UNWIRED` (501) for a recall when no memory host was configured (the request shape is still validated first), and `E_HOST_SESSION_FAILED` (502) when the node host fails. The surface owns a runtime session ledger and a node session host, so a host that already runs `createNodeSessionHost` can reuse its own ledger and memory instead of the example wrapper. On the browser side `createSessionEntry({ transport, sessionId })` is the client and `createSessionPanel({ doc, transport, sessionId, reportError })` the reference UI; neither derives the session id from the transport handle, so the same entry works with any host that implements the three documented routes.


**Round 337 — importing resources as skills.** A host that turns an article, repository, video, artifact or OpenAPI document into a wiki skill uses `createResource2SkillImport({ wiki, provider?, providerId?, registry?, visionProvider?, modelSelector?, distillModels?, visionModels?, approve?, lift?, author?, onlineAcquire? })` from `@agentix-e/operon-node`. `importResource({ resource, platform, category, ... })` returns a result carrying `stage`, `code`, `detail`, the full 13-stage record list (`RESOURCE2SKILL_IMPORT_STAGES`), the extracted `evidence`, normalized `candidate`, acceptance outcome, package `meta`/`manifest`/`files`/`packageDigest`, the baseline import fields (`path`, `name`, `reviewId`, `frontmatterOk`, `securityFlags`, `normalization`, `retrievalRank`) and `onlineAcquire`; any refusal stops at its named stage without writing the wiki, and the temporary `operon-r2s-` tree is always removed. Providers implement `{ id, capabilities?, distill(request) }`; register them with `createSkillDistillRegistry` and pass either `provider` or `providerId` plus the registry. For a remote model use `createOpenAICompatibleDistillProvider({ baseUrl, apiKey, model, path?, timeoutMs?, maxTokens?, fetchImpl? })`: it posts a `temperature: 0` JSON-object request to `/chat/completions`, sends the key only as `Bearer`, redacts secrets from every error, accepts string or resolver keys, encodes local image paths as base64 data URLs, and returns the parsed candidate unchanged so the runtime normalizer stays the only validation door. Approval is never implicit online: `onlineAcquire` defaults off, requesting it without the host switch is `E_RESOURCE_SOURCE`, and an approved call must still pass `approve: true` to clear the review gate. When choosing models dynamically, pair `modelSelector` with `distillModels` (and, with a vision provider, `visionModels`); the result carries an optional `selection` with the chosen bindings. `createDemoResource2Skill({ env?, fetchImpl? })` from `@agentix-e/operon-example-host` wires a demo wiki plus the deterministic provider by default and switches to the OpenAI-compatible provider when `OPERON_MODEL_BASE_URL`, `OPERON_MODEL_API_KEY` and `OPERON_MODEL` are all set.

**Round 338 — hosting model weights.** A browser host that runs a local VLM passes `createBrowserVision({ enabled, model, modelDescriptor, sources, modelFactory, annotate })`: vision builds the downloader, verifies every file against the descriptor, and calls `modelFactory({ modelId, descriptor, files })` once with the verified byte map; a host that fetches weights itself passes `downloader` (anything with `ensure()` and `descriptor`) plus `modelFactory` instead, and may use `restoreArchive(url)` to restore a verified release zip. A Node host that caches weights on disk uses `createFileModelCache(root)`, `loadModelDescriptors(dir)` and `verifyModelCache(cache, descriptor)` from `@agentix-e/operon-node`; to serve them to browsers through the same origin, pass `createModelProxy({ descriptors, baseUrl?, token?, fetchImpl?, timeoutMs? })` as the `models` option of `createNodeServer` (or set `OPERON_MODELS_DIR` and `OPERON_MODEL_UPSTREAM_TOKEN` for `operon-node --serve`), then point a browser downloader's `sources` at the node origin. Upstream credentials stay on the node: they are sent only as `Authorization: Bearer` to the configured upstream, never returned in a response body, and the proxy only serves descriptor-listed SHA-256 hashes. Operators run `operon-node models list` (metadata), `verify` (offline, CI-ready) and `setup --cache-dir DIR [--proxy-url URL --proxy-username USER --proxy-password-file FILE]` (download, verify, write cache, JSON on stdout, exit 0/1/2), and maintainers publish archives with `node scripts/publish-model-release.mjs --model ID --archive ZIP --execute` (immutable `<modelId>-<revision12>` tags; `--force` only on `rolling-` tags).

**Round 339 note — mounting the node skills plane.** Construct the plane from `createNodeSkillsPlane({ wiki, ...providers })` when the host owns the wiki and provider instances, or from `createNodeSkillsPlaneFromEnv(process.env, { wiki?, fetchImpl? })` to use `OPERON_MODEL_BASE_URL`/`OPERON_MODEL_API_KEY`/`OPERON_MODEL` with optional per-role `OPERON_SKILLS_{DISTILL,REWRITE,VISION,ADVISOR}_MODEL`, `OPERON_MODEL_TIMEOUT_MS`, `OPERON_MODEL_MAX_TOKENS` and `OPERON_SKILLS_OFFLINE`. Pass it as `skills` to `createNodeServer` (the server validates the eight-method shape at construction with `E_NODE_CONFIG`); without it the eight routes answer 501 `E_NODE_SKILLS_UNWIRED`. Clients call `POST /node/skills/resources:import`, `POST /node/skills/validate`, `POST /node/skills/optimize`, `POST /node/skills/extend`, `POST /node/skills/documents:import`, `GET /node/skills/wiki?q=&topK=`, `POST /node/vision/annotate` and `POST /node/models/select` and read `{ ok: true, result }`; malformed bodies and closed-input refusals are 400 `E_NODE_SKILLS_INPUT`, wrong methods 405, and engine failures 502 `E_NODE_SKILLS_FAILED`. The `operon-node` binary exposes the same operations as job envelopes (`op` plus the method input, output `{ ok, result }` or `{ ok: false, code, message }`, exit 0/1/2); `--serve` constructs the plane from the environment, exits 2 on half configuration, and refuses malformed option/input shapes as configuration errors at startup.


**Round 340 — hosting skill environments on a node.** A node host that needs per-skill dependency isolation creates one environment store with `createEnvironmentStore({ root, policy?, adapters?, runner?, platform?, runtimes?, maxBytes?, env? })` (root must be absolute and outside the OS temp directory) and passes it as `environment` to `createNodeSkillsPlane({ wiki, environment, skillsRoot })`; alternatively set `OPERON_ENV_ROOT` (plus optional `OPERON_SKILLS_ROOT`, `OPERON_PKG_POLICY`, `OPERON_PKG_OFFLINE`, `OPERON_PKG_WHEELHOUSE`, `OPERON_PKG_CONDA_CHANNELS`, `OPERON_PKG_CONDA_BACKEND`, `OPERON_PKG_TIMEOUT_MS`) and call `createNodeSkillsPlaneFromEnv(process.env)`, which constructs the store for you. Setting `skillsRoot` confines materialization to skill directories whose realpath lies inside that absolute root: anything else is refused with 400 `E_NODE_SKILLS_INPUT` (`skillDir is outside skillsRoot`). The plane exposes `POST /node/skills/environments:materialize` (`{ skillDir, offline?, skillDigest? }`), `POST /node/skills/environments:verify` (`{ key }`) and `POST /node/skills/environments:gc` (`{ keep?, graceMs? }`); a server whose plane has no environment answers 501 `E_NODE_CONFIG` with `OPERON_ENV_ROOT is required for environment operations`. Hosts that import external skills through `createExternalSkillImport` can share the same store instance so the importer's install stage and the HTTP/CLI materialize path hit one cache. `bin/operon-node --serve` wires the environment from the environment variables; `operon-node` job mode exposes the three operations as `skills-env-materialize`, `skills-env-verify` and `skills-env-gc`.


**Round 341 — embedding Operon in a host with example helpers.** `@agentix-e/operon-example-host` now exports three small composition helpers that demonstrate the supported injection points without hiding product validation: `createVisionHost({ providers?, loadTimeoutMs?, taskTimeoutMs?, ranker? })` returns `{ providerIds, annotate }` over the product vision registry so a host can plug a local Florence-2 provider or an OpenAI-compatible endpoint; `createSkillsPlaneHost(options)` builds `createNodeSkillsPlane` with a default `SkillWiki` when `wiki` is omitted while keeping the full closed option set (`distillProvider`, `rewriter`, `visionProvider`, `visionProviders`, `modelSelector`, `advisor`, `environment`, `skillsRoot`, approval and lift defaults); `createSessionHost({ memory?, ledger? })` wraps `createNodeSessionHost` and adds `runTurns(sessionId, turns)` to replay a scripted transcript through the product turn envelope, preserving ordinals and recall context. All three validate options eagerly and refuse unknown fields with `E_HOST_INPUT`.
