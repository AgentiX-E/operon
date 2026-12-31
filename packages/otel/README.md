# @agentix-e/operon-otel

The Operon OpenTelemetry adapter: zero-dependency OTLP/HTTP JSON encoding and export, W3C traceparent handling and an optional SDK bridge behind a structural provider contract.

## Entry points

- `.` — OTLP/HTTP JSON encoding, traceparent and export.
- `./sdk` — optional bridge to an OpenTelemetry SDK provider.

`@opentelemetry/api` is an optional peer dependency; the core encoder has no runtime dependency beyond `@agentix-e/operon-specs`.

## Usage

```js
import * as pkg from '@agentix-e/operon-otel';
```

See the repository root `README.md` and `docs/` for the architecture, user guide and contract definitions.

## License

MIT
