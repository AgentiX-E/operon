# Verification guide

Every public claim about Operon's behavior is produced by a command in `AgentiX-E/operon-docs/operon-lab`. This guide explains where the evidence lives and how to reproduce it.

## 1. The evidence model

- The lab is a set of 64 suites. Each suite writes `operon-lab/evidence/<suite>.json` containing its assertions, the values it measured, and an `acceptance` flag.
- A full run writes `operon-lab/evidence/summary.json`: suite totals, passed counts, failed counts and the overall totals. The current full-run reading is 64 suites, 1,709 assertions, 1,699 passing, 0 failing, 10 not-run (missing optional backends). The `mesh` suite spawns seven real service processes — three `operon-cluster --serve` members, two federation sites in independent trust domains and two `operon-gateway --serve` processes — with per-domain OpenSSL P-256 CAs, server certificates with localhost / 127.0.0.1 SANs and clientAuth client certificates, and checks HTTPS mutual-TLS handshakes, Bearer authentication and scope, the five-key envelope, idempotent replay and 422 conflict, CAS format validation, unwired ports, anonymous / rogue / cross-domain refusal, SIGTERM and SIGINT drain without force, federation reference and duplicate folding, epoch promotion fencing, identical gateway snapshots, resumable SSE cursors and gateway refusal codes; the suite records all eleven assertions as not-run with a clone hint when the `operon` checkout is absent.
- A missing backend is recorded as **not-run with a reason**, never silently as a pass.
- Documents are checked by the `docs` suite: every suite row, total, duration, error code, section reference and assertion name printed in `OPERON-TECHNICAL-PLAN.md`, `OPERON-WHITEPAPER.md` and `README.md` is compared against the evidence files or the source tree.

## 2. Reproduce the lab

```bash
cd operon-docs/operon-lab
npm ci
node run.mjs               # everything
node run.mjs formal        # one suite
node run.mjs --names       # every assertion name from the last run
node run.mjs docs          # the document gates
```

Optional dependencies are loaded from the environment at run time:

- `z3-solver` (npm) enables the unbounded obligation check in-process;
- `OPERON_CVC5` (cvc5 1.2.0 binary) adds the independent second opinion;
- `OPERON_CVC5_ALETHE` (cvc5 1.1.2 binary) is the proof source read by a proof checker;
- `OPERON_CARCARA` (path list) selects the proof checker build(s);
- `OPERON_TLA2TOOLS` points at `tla2tools.jar` for the TLA+/TLC cross-check.

Without these tools the formal suite still runs, still exits zero where the design says it must, and records the unproved obligations as not-run with the command that closes them. The `formal` workflow in CI pins all three branches: two solvers, all tools, and no solver.

### Package gates

The package sources in `AgentiX-E/operon` are verified by `.github/workflows/ci.yml` on every push:

```bash
npm ci
node scripts/check-imports.mjs           # dependency boundaries, export surface, .d.ts shape
node scripts/pack-smoke.mjs              # pack, extract and import every package tarball offline
node --test packages/*/test/*.test.mjs   # all package tests
node scripts/coverage.mjs                # per-file v8 coverage: bytes, lines, branches, functions
```

`scripts/coverage.mjs` fails when any source file is below 95% in any of the four dimensions; the report lists each file's four numbers, so a regression is visible in the job log. There are 10 packages, 129 source files and 555 tests. The final-answer actor tests drive a real local HTTP chat endpoint and a real local HTTP API endpoint: scripted model turns call catalog operations, observations return bounded with `truncated: true`, non-serializable observations and executor failures become error observations, invalid actions are counted without aborting, the step budget stops an unanswered episode with `max-steps`, chat budget exhaustion propagates as `E_APISKILL_BUDGET`, and the produced answers are scored by the `answer`-mode judge; executor tests cover percent-encoded paths, merged query arguments, JSON bodies, non-2xx and text/empty responses, response truncation, HEAD without a body, request timeouts and dropped connections without leaking the URL. The cluster and gateway listeners accept an optional `tls` material object (`{ key, cert, ca? }`): a `ca` requires and verifies client certificates (mutual TLS), and the `--serve` entrypoints resolve `--tls-key` / `--tls-cert` / `--tls-ca` over the environment over the config file, reading the PEM files at start-up. The tests exercise the real HTTPS handshake with an authorized client, a missing certificate, a certificate from another CA, and the absence of a `ca` (server-only TLS), plus subprocess runs of both binaries over mutual TLS. The Staff Proxy retry tests run against a real local HTTP listener that returns scripted 429/5xx responses, stalls past the timeout or resets the socket: they prove reads recover with `Retry-After` or jittered exponential backoff, retries drain a token bucket and stop when it is empty, writes are never retried, denials make zero requests, non-timeout transport failures map to `E_EGRESS_TRANSPORT` without a retry, and `metrics()` reports `recovered`/`exhausted`/`budgetBlocked` counts; `scripts/resilience-benchmark.mjs` records the same fault-injection matrix as JSON (10/10 scenarios, read recovery rate 1.0, zero write retries, zero denied-host requests). `scripts/check-imports.mjs` fails when `agent` imports `skills` (or the reverse), when `workflow` or `sandbox` imports each other or `agent`/`skills`, when `gateway` imports any domain package, when any package imports `db-stack`, `operon-lab` or an assembly package, when `playgroud` imports any Node built-in, when `playgroud` stops being public, loses the `@agentix-e/operon-playground` name or gains a bin, when `sandbox` or `gateway` stops being private, when `node`, `cluster` or `federation` becomes private, when a package loses its declared bin, or when a declared export is missing. The HA CONNECT transport test starts two real local CONNECT proxies (the first answers 403, the second tunnels), an HTTP target and the real package source: a POST travels through the second endpoint with one 403 failover, while a write timeout after the tunnel is established surfaces as `ETIMEDOUT` with zero connections to the second proxy; `metrics()` reports the frozen `operon.apiskill.connect-transport.metrics/v1` counts, a denied Staff Proxy call reaches neither proxy, and an allowed call produces exactly one allow audit line without leaking the token. The `docs` suite in `operon-lab` is the gate for the design documents, not for these packages. The shell end-to-end test launches headless Chromium over the DevTools protocol against the real gateway and its example host assembly (file-backed sessions and decisions, reference policy decision point) over a real socket, and exercises the panel tablist (order, bounded overflow, roving tabindex, arrow/Home/End keys, hidden inactive panels), roving tree focus, branch collapse/expand, type-ahead, a default-denied action rendered as the gateway's refusal and not cleared by healthy polls, a permitted selection reaching the action path, live deltas, and real accessibility-tree assertions (tab/tabpanel/treeitem roles and states, hidden and collapsed subtrees absent); the review surface test checks the three labelled landmarks (navigation, a document region rendered as a `section`, complementary), the read-only diff table with `scope="col"` headers, the open-thread count, draft persistence across reload, Enter switching files, a permitted `review.submit` reaching the dispatcher with its arguments and the draft discarded afterwards, and the agent-ended note with a disabled send button (including its accessibility-tree `disabled` state); a second review test covers the decision group (approve, request-changes, comment), reply drafts persisted by thread id and restored on reload, and the `review.reply`, `review.resolve` and `review.decide` actions reaching the dispatcher through policy permits, with controls disabled after an approved status or an ended session; a third review test opens the inline thread composer from a diff line, persists the draft under the file/line key, restores it after reload, submits `review.thread` through the dispatcher with the file, line and body and discards the draft on success, discards a draft on cancel, and keeps an open composer editable with sending and all comment buttons disabled after a live ended session (with the accessibility tree exposing the column header, comment buttons, send button and textbox); a fourth review test queues two comments in the pending review, checks the stored batch and its restoration after reload, removes one, queues another, submits the pair as one `review.pending` action with its `threads` array, and observes the example host's review board (`createReviewBoard`) append both threads with their new-line quotes, raise the open count through a live push and, after `review.decide`, push an approved snapshot that disables the decision buttons; the gateway host tests also cover the review board's action semantics, batch atomicity, stale-context refusals and document validation, and the file-backed draft store's per-user isolation, digest-only keys, monotonic revisions, reload, entry and tombstone caps, input validation and refusal of damaged or malformed files; the skills package adds seven candidate-review tests against a real `ReviewStore` and `SkillWiki`: `/steps/N` pointer resolution and refusal of out-of-range, malformed and blank annotations, carried and orphaned annotations across revisions, revision-bound bounded edit proposals, stale revision and digest refusals, non-approval reasons, self-approval refusal, the registration gate (before a decision, after `request-changes`, and for a different candidate digest) with idempotent post-approval registration, and clone isolation of the submitted candidate; a further review test opens three separate Chromium profiles against the same host: the first writes a draft that lands in the digest-keyed draft file, a second empty-storage profile pulls it through `POST /gateway/drafts`, the second edits it, the first reloads and converges on the newer server value, the second clears its draft and the server records a tombstone that removes the first profile's stale local copy on reload, a fresh draft clears the tombstone, sending clears the local draft and deletes the server entry, and a third fresh profile sees an empty composer. A sixth browser test injects `axe-core` 4.14.1 (a root devDependency read from node_modules, not a runtime dependency) into a real Chromium page and runs the WCAG 2.2 A/AA and best-practice rule set over the plan view and the review surface in plan, review, line-composer and pending-batch states at a 1280x900 desktop viewport, then repeats the scan at 420x900: every scan has zero violations and zero colour-contrast nodes axe cannot decide, a negative control (an injected button with no accessible name) must be reported as `button-name` or the test fails, and geometry assertions confirm the desktop panes are disjoint with diff cells inside the document pane and comment controls at least 24x24 px, and that the narrow layout stacks vertically without horizontal scrolling. Because automated rules cover only part of WCAG (see the manual and assistive-technology checklist in docs/user-guide.md), the scan adds to the accessibility-tree and keyboard assertions rather than replacing them. A machine without a Chromium/Chrome binary fails the test with a clear message rather than skipping it. The coverage counter covers `packages/*/src`; the example host layer in `packages/gateway/host` and the shell are exercised by the hosted gateway tests and the browser test rather than counted as package source.

## 3. Verify the formal artifact

```bash
cd operon-docs/operon-lab
node formal/certificate.mjs evidence/formal/certificate.json
```

The verifier hashes the six proved sources, checks the seven obligations and their independent second opinions, checks parity, blind spots, the ecosystem survey, the proof-checker counts (including refusing a checker summary with no supporting claims), and refuses any wall clock. It uses no solver, no JVM and no WASM. The portable core of the certificate is 6,652 bytes (4,705 compact) and is byte-identical across machines with or without optional tools; the full archive adds the optional cross-check and proof-survey sections.

## 4. Verify attribution readings

```bash
cd operon-docs/operon-lab
node run.mjs rca
```

The `rca` suite runs six attribution arms over 600 deterministic synthetic trajectories (5 seeds × two length strata × 60), reports exact/within-one/top-3/agent accuracy, `pass^5`, replay counts, edge F1 and state accuracy, with paired McNemar tests, bootstrap confidence intervals and Holm correction. Node, three-node Raft (leader kill, restart) and two-cluster federation runs use real processes and mutual TLS when the `db-stack` cluster build is available.

These are controlled synthetic readings. **No external LLM failure-attribution benchmark has been run here, and no state-of-the-art claim is made.** The pre-registered external protocol (no-ground-truth first, length-stratified, cost reported, a real-replay versus LLM-verdict mechanism arm) is described in `OPERON-TECHNICAL-PLAN.md` §57.10.

## 5. Continuous integration

`.github/workflows/formal.yml` runs the formal suite in three configurations on every push touching the formal layer:

1. `smt` — z3 in-process plus cvc5 1.2.0: two solvers, parity and the certificate;
2. `all-tools` — adds TLA+/TLC, cvc5 1.1.2 as proof source and Carcara 1.1.0 as proof checker;
3. `without-solver` — removes the solver: the suite must stay green and print the gap as not-run.

`.github/workflows/formal-nightly.yml` weekly rebuilds the proof grid with two checker builds to keep the multi-build proof survey honest. `.github/workflows/benchmark.yml` runs the deterministic RESTBench baseline on every change to the API-skill layer and, on `workflow_dispatch`, the budgeted provider-agnostic chat planner and judge arm using the organization-level `DEEPSEEK_API_KEY` secret, an embedding hybrid-recall arm using `ZHIPU_API_KEY`, and a final-answer actor arm (`--answer`) that reports `not-run` when `answer_base_url` / `OPERON_ANSWER_BASE_URL` is empty and otherwise runs the step-bounded actor plus answer-mode judge under explicit request and token ceilings with an optional `OPERON_ANSWER_API_KEY` secret; the report records requests, prompt/completion tokens and remaining budgets, never the key. One planner pass yields three ablation arms (deterministic, LLM-only, hybrid fallback) with paired bootstrap deltas and judge verdicts; dispatch inputs choose the model (`deepseek-chat` or `deepseek-reasoner`), per-call and total token ceilings, per-request timeout, the dataset subset, temperature and response-format mode, the planner prompt also asks for the fewest steps that achieve the instruction, and `planSkill` canonicalizes a known operation's missing or non-canonical `method`/`path` copies from the catalog, and an unknown `operationId` only when exactly one catalog operation matches its normalized method and path, recording each rewrite with its `field`; the report carries per-task gold and predicted paths, validation errors, judge verdicts and reasons.

## 6. Reporting

Issues and design discussions use the repositories' issue trackers. When filing a defect, include the suite name and assertion name from `evidence/<suite>.json`, the command that reproduces it, and whether a backend was missing (not-run) or present.
