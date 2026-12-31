# @agentix-e/operon-cluster

The Operon cluster control plane: route table, RFC 9457 problems, five-key envelopes, PEP authorization, Idempotency-Key window, SSE resumption and injected port dispatch.

## Entry points

- `.` — control-plane contracts and assembly.

The cluster composes nodes over real mTLS transports; all ports are injected, so the package stays transport-neutral.

## Usage

```js
import * as pkg from '@agentix-e/operon-cluster';
```

See the repository root `README.md` and `docs/` for the architecture, user guide and contract definitions.

## License

MIT
