# @agentix-e/operon-specs

Shared contracts, closed vocabularies and pure deterministic validators for Operon: no I/O, no environment access.

## Entry points

- `.` — closed vocabularies, error codes and validators.

Every other Operon package depends on this package for cross-package contracts; it must never depend on them.

## Usage

```js
import * as pkg from '@agentix-e/operon-specs';
```

See the repository root `README.md` and `docs/` for the architecture, user guide and contract definitions.

## License

MIT
