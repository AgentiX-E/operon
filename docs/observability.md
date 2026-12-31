# Observability: internal telemetry, pipeline hooks and learning feedback

Operon separates **what the runtime records** from **how a host ships it** and **how a host observes it**.

## 1. Internal telemetry contract (`operon.telemetry/1`)

The contract lives in `@agentix-e/operon-specs` and imports nothing:

- **Records.** Three discriminated unions: `TelemetrySpan` (`kind: 'span'`), `TelemetryMetric` (`kind: 'metric'`) and `TelemetryLog` (`kind: 'log'`). A `TelemetryPort` accepts a batch of records through `emit(records)`; `flush()` and `shutdown()` are optional.
- **Time model.** A span has an absolute `startEpochMs` and a monotonic `durationMs`. The root span of a trace may carry `traceStartEpochMs`. Child spans can therefore arrive before their parent without losing their anchor.
- **Identifiers.** `traceId` is 32 lowercase hex characters and `spanId` / `parentSpanId` are 16 lowercase hex characters (W3C traceparent compatible). `parseTraceparent` and `formatTraceparent` in `@agentix-e/operon-otel` validate and render `version 00` headers.
- **Closed instruments.** `TELEMETRY_INSTRUMENTS` is a frozen registry of 17 metrics with type (`counter` or `histogram`), unit, allowed dimension keys and closed enum values: token usage, operation duration, LLM requests/retries/rate limits, validation failures, agent steps and gate refusals, tool calls/duration, sandbox runs, memory and learning operations, skill refine rounds, workflow nodes, hook errors and telemetry drops.
- **Dimension policy.** Request identity and user content are forbidden metric dimensions (`TELEMETRY_FORBIDDEN_METRIC_KEYS`). Static host tags become `operon.host.<key>` resource attributes; request-scoped tags become `operon.scope.<key>` for the two whitelisted scope keys (`tenant_tier`, `workload_class`).
- **Validation and redaction.** `validateTelemetryRecord`, `validateTelemetryAttributes`, `validateTelemetryTags` and `redactTelemetryAttributes` are pure functions. Credential-shaped attribute values are rejected; key-shaped sensitive attributes are redacted to `<redacted>` before buffering. Bounds live in `TELEMETRY_LIMITS` (attributes, tag lengths, 256 series per metric, log body and reason lengths).
- **Error codes.** `TELEMETRY_ERRORS` names `E_TELEMETRY_RECORD`, `E_TELEMETRY_METRIC`, `E_TELEMETRY_ATTRIBUTE`, `E_TELEMETRY_TAG` and `E_TELEMETRY_TRACEPARENT`.

## 2. Adapter package (`@agentix-e/operon-otel`)

`packages/otel` is the only package allowed to reference `@opentelemetry/*`. Its entries are split:

| Entry | Dependencies | Purpose |
|---|---|---|
| `.` (main) | `@agentix-e/operon-specs` only; no Node built-ins | `parseTraceparent` / `formatTraceparent`, `createOtelResourceAttributes`, OTLP/HTTP JSON encoders and `createOtlpHttpExporter` |
| `./sdk` | optional peer `@opentelemetry/api` (loaded dynamically) | `createOtelSdkTelemetryPort`, a bridge over host-owned tracer/meter/logger providers |

The zero-dependency exporter buffers records, groups series by metric name with one data point per dimension tuple, caps series per metric, redacts/rejects invalid records, posts OTLP JSON to `/v1/traces`, `/v1/metrics` and `/v1/logs`, retries 408/429/5xx and network failures with a bounded attempt count, and reports counts through `stats()`. `emit()` never throws into the pipeline.

The SDK bridge never registers global providers and never shuts down host providers unless `shutdownProviders: true`. Because the SDK allocates its own trace/span ids, span records are buffered and materialized in start-time order so children reference the SDK context assigned to their parent; logs reuse the mapped context for trace correlation.

Golden tests compare the adapter payloads with the official `@opentelemetry/exporter-*-otlp-http` exporters on the same records, and an isolated-tree test proves the main entry works with no `@opentelemetry/*` installed while `./sdk` fails closed with `E_OTEL_SDK_MISSING`.

## 3. Pipeline hooks (`operon.pipeline.hooks/1`)

`PIPELINE_NODES` is the closed list of lifecycle nodes (`agent.*`, `sandbox.*`, `memory.*`, `learning.*`, `skill.*`, `workflow.*`, `verdict.parsed`). Eight nodes are vetoable (`VETO_PIPELINE_NODES`): `agent.tool.before`, `agent.llm.before`, `sandbox.run.before`, `memory.propose.before`, `learning.feedback.before`, `workflow.node.before`, `skill.evolution.before` and `skill.review.before`.

- Observers receive a validated, redacted `PipelineHookEvent` (`node`, `atEpochMs`, optional `runId`/`traceId`/`spanId`, `attributes`). An observer error is isolated and counted, never propagated into the pipeline.
- Interceptors run only on vetoable nodes. Returning `undefined` allows; returning `{ allow: false, code, reason? }` refuses. The first refusal wins. A throwing interceptor or an invalid verdict fails closed with `E_HOOK_THREW` / `E_HOOK_INPUT`.
- `isPipelineNode`, `isVetoPipelineNode`, `validatePipelineHookEvent` and `validatePipelineVerdict` are exported from `@agentix-e/operon-specs`.
- Runtime implementation (`@agentix-e/operon-runtime`, `observability` namespace): `createPipelineHooks` registers observers (`observe(node | '*', fn)`) and vetoable-node interceptors (`intercept(node, fn)`), validates and redacts every event before dispatch, isolates observer errors and counts them, fails closed on throwing or invalid interceptors (first refusal wins), enforces a bounded recursion depth (default 4, 1..16) that drops nested dispatches and counts them, and returns idempotent disposers. `createTelemetrySink` wraps an optional `TelemetryPort` with deterministic trace/span identifiers and contained `emit`/`flush`/`shutdown` so a throwing or malformed port is counted rather than thrown into the pipeline. Both modules are browser-safe and re-exported from the browser entry.

### Runtime facade and agent host wiring

`createObservability({ hooks?, telemetry?, now? })` in `packages/runtime/src/observability/emit.ts` is the single seam engines use to emit both signals without importing each other:

- `event(node, attributes, ids?)` and `veto(node, attributes, ids?)` dispatch `operon.pipeline.hooks/1` events. A hook registry is created lazily on first access to `obs.hooks`, so an engine with no observers pays nothing. `veto` returns `{ allow: true }` when no registry exists, and a registry that throws on `decide` fails closed with `E_HOOK_THREW` (counted as an interceptor hook error).
- `metric(name, value, attributes)` builds the metric record from the closed `TELEMETRY_INSTRUMENTS` registry and validates the whole record with `validateTelemetryRecord` before sending it; an unknown name, wrong value, missing dimension, forbidden high-cardinality key or invalid enum value is dropped and counted as `operon.telemetry.dropped{reason="invalid"}`. `span` and `log` validate the same way. With no telemetry port every call is inert.
- Hook failures reported by the registry become `operon.hooks.errors{operon.hook.node, operon.hook.kind}` for observer and interceptor failures plus a `hook error` log carrying the same attributes; malformed-event diagnostics are logged only (kind `event`).
- Identifiers and timestamps are derived from the injected clock clamped to a non-negative integer, so hook events stay valid.

`createAgentHost` accepts `hooks` and `telemetry` (a `TelemetryPort` or an existing sink) and emits:

- `agent.run.before` / `agent.run.after` (root span `operon.run`, `operon.surface=agent`) and `operon.agent.steps` on finish (histogram value = executed steps, `operon.agent.outcome=done|refused|error`).
- `agent.step.before` / `agent.step.after` per interpreted step (`operon.step.index`, `operon.step.kind`, `operon.outcome`, `operon.error_code`), `agent.gate.before` / `agent.gate.after` around `runGates`, and `operon.agent.gate.refusals{operon.gate, operon.error_code}` with the gate category (`budget`, `step`/`tool` from the effect, `delegation` for delegation budgets).
- `agent.tool.before` (vetoable, `operon.tool.name`, `operon.tool.source=gateway`) before a delegated `tool`/`run` effect, `agent.tool.after` with the outcome, and `operon.tool.calls` / `operon.tool.duration` (`ok`/`error`).
- Fork steps report delegation budget and nested policy refusals with the same gate metric and `agent.step.after` (outcome `error` for a stale authority or failed branch receipt).
- `memory.recall.before` / `memory.recall.after` and `memory.propose.before` (vetoable) / `memory.propose.after` with `operon.memory.operations{operon.memory.op, operon.outcome}`. A throwing memory runtime is counted, observed and re-thrown for direct calls; fork memory recall stays fail-open through the degraded outcome.

### Compose, sandbox, verdict and workflow wiring

`OperonEnvironment` accepts optional `hooks` and `telemetry`; `createOperonRuntime` validates them (malformed entries fail with `E_COMPOSE_ENVIRONMENT_INVALID`), builds one `createObservability` facade, passes it to the sandbox port, the workflow worker and the agent, and exposes it as `OperonRuntime.observability`. `createRuntimeHost` in the example host forwards its own optional `hooks` and `telemetry` options into the same environment, so a host process configures observability once and every engine shares the facade. `Observability` values are sanitised through `safeAttributeCode` (`packages/runtime/src/observability/attributes.ts`): an engine value that does not fit `^[A-Za-z0-9_.:-]{1,64}$` becomes the caller's fallback instead of failing record validation.

- **Sandbox port** (`createSandboxPort(environment, { observability? })`): emits `sandbox.run.before` (vetoed through the hook registry; a refusal throws `SandboxError` with the verdict code and never calls the provider) and `sandbox.run.after` with `operon.provider`, `operon.outcome` and `operon.error_code`, plus `operon.sandbox.runs{operon.provider, operon.outcome}` and `operon.tool.calls` / `operon.tool.duration` with `operon.tool.source=sandbox`.
- **Verdict parsing** (`agent.judge`): emits `verdict.parsed` (`operon.verdict.status`, `operon.verdict.score` on success; `operon.validation.kind=verdict_parse`, `operon.validation.code` on failure) and counts `operon.validation.failures{operon.validation.kind=verdict_parse, operon.validation.code}`.
- **Oak tool effects** (`agent.executeEffect`): after port and tool-name validation, `agent.tool.before` is vetoable (`operon.tool.name`, `operon.tool.source=oak`); a refusal returns `{ ok: false }` with the verdict code and never touches the kernel port. Every outcome emits `agent.tool.after` plus `operon.tool.calls` / `operon.tool.duration` with `operon.tool.source=oak`; execution results keep the raw provider code while attributes carry the sanitised code.
- **Workflow worker** (`createWorker({ observability? })`): each step emits `workflow.node.before` (vetoed; a refusal throws `WorkflowError` with the verdict code and skips the commit), `workflow.commit.before` / `workflow.commit.after` around the CAS commit (a refused commit reports `operon.error_code` and the node finishes as `E_WORKFLOW_COMMIT_FAILED`), and `workflow.node.after` with `operon.workflow.pc`, `operon.workflow.op`, `operon.outcome` plus `operon.workflow.nodes{operon.workflow.outcome}`. A step fault finishes the node as `error` without an error code.

### LLM, skill lifecycle and learning wiring

- **Chat client** (`createChatClient({ observability?, purpose? })`): every `chat()` call emits `agent.llm.before` (vetoable; a refusal throws `PlannerError` with the verdict code and never touches the network), then one `gen_ai.chat` client span (`gen_ai.operation.name=chat`, provider/model codes, max tokens, temperature, input/output tokens, `operon.purpose`, `gen_ai.response.finish_reasons` on success or `error.type` on failure), `gen_ai.client.operation.duration` and `gen_ai.client.token.usage` histograms, `operon.llm.requests{operon.purpose, operon.outcome}`, `operon.llm.retries` / `operon.llm.rate_limited` (`operon.reason` is one of `429`, `5xx`, `timeout`; `rate_limited` fires on every HTTP 429 response) and `agent.llm.after`. The call purpose is closed (`chat`, `planner`, `judge`, `repair`, `rerank`): `createChatPlanner` tags `propose` as `planner` and `repair` as `repair`. Prompts, completions and credentials never enter a record.
- **HTTP planner** (`createOpenAICompatiblePlanner({ observability?, purpose? })`): the same span/metrics/events through the shared `skills/apiskill/llm-telemetry.ts` helpers (`propose` defaults to `planner`, `repair` is always `repair`) and token usage parsed from the response envelope.
- **Planner validation** (`planSkill({ observability? })`): every propose/repair exception, malformed JSON or `validateSkill` rejection counts `operon.validation.failures{operon.validation.kind=planner_repair, operon.validation.code}` with the sanitised error code.
- **Skill refinement** (`refineSkill({ observability? })`): `skill.refine.before` / `skill.refine.after` events, one `operon.skill.refine.rounds{operon.skill.outcome=improved|tie|rejected}` per held-out evaluated candidate (outcome compared against the current baseline with `tieTolerance`) and a `operon.skill.refine` internal span (`operon.skill.outcome`, `operon.refine.rounds`, `operon.skill.steps`).
- **Harness evolution** (`acceptHarnessRound(..., { observability? })`): the vetoable `skill.evolution.before` node guards acceptance; a refusal returns a rejected `RoundVerdict` with `reason=hook:<code>` and never runs `selectRound`; allowed rounds emit `skill.evolution.after` with `ok` or `rejected`.
- **Skill review** (`createSkillReview({ observability? })`): the vetoable `skill.review.before` node guards the provider review (`review()` returns a degraded outcome carrying the verdict code and `cause=pipeline hook denied` when refused); every path emits `skill.review.after` with `ok`, `error` or `refused`.
- **Learning runtime** (`createLearningRuntime({ port, observability? })`): wraps an `operon.learning.port/1` implementation. Inputs are normalised (invalid input throws `LearningError` with the contract code), `recall` emits `learning.recall.before/after`, `record` emits `learning.record.before/after` plus the vetoable `learning.feedback.before` (`operon.feedback.kind`) and `learning.feedback.after`, and every operation counts `operon.learning.operations{operon.learning.op=recall|record|distill, operon.outcome}`. Provider failures degrade to `{ ok: false, degraded: true, code, reason }` (`recall` non-array results count as provider failure; a missing `distill` degrades with `E_LEARNING_UNAVAILABLE`).

## 4. Learning port (`operon.learning.port/1`)

`LearningPort` is the host-injected feedback boundary for recall, record and optional distillation. Feedback kinds are closed (`rating`, `edit`, `outcome`, `clarify`, `abstain`, `preference`). `normalizeLearningRecallQuery`, `normalizeLearningRecordInput` and `normalizeLearningDistillInput` enforce the bounds in `LEARNING_LIMITS` before a provider sees a request. `createLearningRuntime` in `packages/runtime/src/learning` is the product-side wrapper: it validates against those normalisers, emits the `learning.*` hooks and `operon.learning.operations` counters and degrades provider failures into typed `{ ok: false, degraded: true, code, reason }` outcomes instead of throwing. Product packages never import a learning provider; a host adapter supplies one.

The example host ships one such adapter, `createMicrogliaLearningPort` in `examples/host/src/adapters/microglia-learning.ts`. It takes an already opened microglia instance through a structural interface (no product package imports `@agentix-e/microglia`; `scripts/check-imports.mjs` forbids it in packages and benchmarks) and maps the contract as follows: microglia's `task` scope is the host-fixed `defaultTaskType` shared by recall and record; a record's `taskId` becomes the microglia task-instance id, which is what distinct-task corroboration counts; recall packs map to `{id, text, score, kind}` items (`statement` → `text`, `confidence` → `score`); every feedback kind opens one committed run and issues the matching `rate`/`edit`/`outcome`/`clarify`/`abstain`/`preference` call (`edit` commits the unknown prior output and requires text or value, because microglia rejects an edit that does not change the output); `distill` runs the store distiller and returns its report with the adapter tag, task id and example count. Kind-specific inputs that microglia would reject (`clarify` without text, `preference` without chosen/rejected run attributes) fail with `E_HOST_MICROGLIA_LEARNING` before a run is opened, so the learning runtime degrades instead of leaving a dangling run.

## 5. Privacy rules

- No prompt, completion, tool argument, query text, API key or credential enters a metric dimension, span attribute or log body by default.
- Log bodies are static short sentences (`validation failed`, `hook error`, `budget exhausted`).
- Credential canaries must not appear anywhere in an OTLP payload, span attribute or resource bag; tests assert this both for dropped records and redacted attributes.
- Host tags are validated with the same closed tag policy as the contract; invalid or credential-shaped tags reject the resource construction instead of leaking.
