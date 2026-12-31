# @agentix-e/operon-browser

The Operon browser axis: runs an Operon agent host inside a normal browser tab or worker without CDP, with a near/far memory provider and a gateway delegate transport.

## Entry points

- `.` — the browser host runtime.
- `./page-control` — optional page control with CDP and W3C WebDriver providers plus launchers.

The host keeps the runtime provider contracts; it does not import any test or benchmark code.

## Usage

```js
import * as pkg from '@agentix-e/operon-browser';
```

See the repository root `README.md` and `docs/` for the architecture, user guide and contract definitions.

## License

MIT
