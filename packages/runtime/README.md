# @agentix-e/operon-runtime

The Operon runtime: the host-neutral composition root plus the six internal engines (agent, skills, workflow, sandbox, gateway and the semantic kernel).

## Entry points

- `.` — the full server and host entry (`dist/index.js`).
- `./browser` — the browser-safe subset (`dist/browser.js`).

Six CLI entries are installed under `bin/` (`operon-node` hosts are installed from `@agentix-e/operon-node`; `agent-worker`, `agent-dispatcher`, `operon-worker`, `operon-gateway`, `sandbox-gateway` and `skill-worker` are the runtime workers).

## Usage

```js
import * as pkg from '@agentix-e/operon-runtime';
```

See the repository root `README.md` and `docs/` for the architecture, user guide and contract definitions.

## License

MIT
