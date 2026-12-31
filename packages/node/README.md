# @agentix-e/operon-node

The Operon node assembly: capability bits and profiles, the single-host assembly root, and a digest-chained fsync reference implementation of `StoragePort`.

## Entry points

- `.` — assembly root, profiles and storage reference.

A node is a host of the runtime: it supplies host-side ports (storage, memory providers) and never re-implements runtime engines.

## Usage

```js
import * as pkg from '@agentix-e/operon-node';
```

See the repository root `README.md` and `docs/` for the architecture, user guide and contract definitions.

## License

MIT
