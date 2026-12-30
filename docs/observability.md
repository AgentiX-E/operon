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

## 4. Learning port (`operon.learning.port/1`)

`LearningPort` is the host-injected feedback boundary for recall, record and optional distillation. Feedback kinds are closed (`rating`, `edit`, `outcome`, `clarify`, `abstain`, `preference`). `normalizeLearningRecallQuery`, `normalizeLearningRecordInput` and `normalizeLearningDistillInput` enforce the bounds in `LEARNING_LIMITS` before a provider sees a request. Product packages never import a learning provider; a host adapter supplies one.

## 5. Privacy rules

- No prompt, completion, tool argument, query text, API key or credential enters a metric dimension, span attribute or log body by default.
- Log bodies are static short sentences (`validation failed`, `hook error`, `budget exhausted`).
- Credential canaries must not appear anywhere in an OTLP payload, span attribute or resource bag; tests assert this both for dropped records and redacted attributes.
- Host tags are validated with the same closed tag policy as the contract; invalid or credential-shaped tags reject the resource construction instead of leaking.
