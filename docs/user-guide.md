# User guide

This guide explains how to use Operon: the concepts you work with, how to author and run a workflow, how runs are controlled and audited, and what the system refuses to do. Exact configuration keys, schemas and route tables live in `AgentiX-E/operon-docs`.

## 1. Quick start

The implementation and the reproducible lab live in `AgentiX-E/operon-docs`:

```bash
git clone https://github.com/AgentiX-E/operon-docs.git
cd operon-docs/operon-lab
npm ci
node run.mjs --list     # list the 61 suites
node run.mjs            # run all suites; writes evidence/<suite>.json
```

Each suite is an acceptance test whose assertions are named and stored in `evidence/<suite>.json`. `node run.mjs --names` lists every recorded assertion name. A suite's evidence file carries `acceptance: true` only when all its assertions pass; missing optional backends are recorded as not-run with a reason, never as passes.

The lab has no third-party dependency in its core suites: most suites import only the Node standard library. Optional external tools (solvers, a TLA+ checker, host builds) are loaded at run time from the environment.

The package sources for `@agentix-e/operon-specs`, `@agentix-e/operon-workflow`, `@agentix-e/operon-sandbox`, `@agentix-e/operon-gateway`, `@agentix-e/operon-agent`, `@agentix-e/operon-skills`, `@agentix-e/operon-node`, `@agentix-e/operon-cluster`, `@agentix-e/operon-federation` and `@agentix-e/operon-playground` live in `packages/` of this repository with their tests and CI gates:

```bash
npm ci
node scripts/check-imports.mjs
node --test packages/*/test/*.test.mjs
node scripts/coverage.mjs
```

They are consumed by local path until published; `packages/sandbox` is private and carries the `sandbox-gateway` executable, `packages/gateway` is private and carries `operon-gateway`, `packages/workflow` carries `operon-worker`, `packages/agent` carries `agent-worker` and `agent-dispatcher`, `packages/skills` carries `skill-worker`, `packages/node` carries `operon-node` (capability resolution, the single-host assembly lifecycle, and the reference `StoragePort` over a digest-chained fsync journal), `packages/cluster` carries `operon-cluster` (route table, RFC 9457 problems, five-key envelope, PEP authorization, idempotency window, SSE resumption and injected-port dispatch), and `packages/federation` carries `operon-federation` (home and mirror sites, immutable references, degraded mirror reads, epoch-fenced promotion and decision parity), and `packages/playgroud` is the public, browser-safe `@agentix-e/operon-playground` client library: it carries no bin, depends only on `specs`, imports no Node built-in, and exposes the deterministic client model, transport and data-only render tree over the gateway routes; its example DOM shell lives in `packages/playgroud/shell`.

CLI entry points read one JSON job from stdin and print one JSON result:

- `agent-worker` takes exactly one of `draft` (planner output: `{goal, steps}`) or `definition`, validates, repairs within bounds, optionally resolves `registry`, compiles, and with `mode: "run"` interprets the compiled steps through the gates until the terminal state. A malformed job exits 2; a stage refusal (`plan`, `validate`, `resolve`, `compile`, `gates`, `interpret`) exits 1 with `stage` in the result.
- `agent-dispatcher` takes `{entries, maxAttempts?, deliverModule?}` and delivers through the module's `deliver(entry)` export (or `OPERON_AGENT_DISPATCH_MODULE`). It folds duplicate idempotency keys, stops at the first failure, reports `pending` and `exhausted`, and never rewrites an entry's key.
- `skill-worker` takes `{op}` with one of `gates`, `search`, `induce`, `ingest` and returns the pure result; a gate refusal exits 1 with its stable code.
- `operon-node` takes `{op}` as `capabilities` (profile or bits to echo and process plan), `assemble` (resolve capabilities, validate and open storage, run the lifecycle and report position), `append` (append through the reference storage with the fixed fold → fence → CAS order), or `position`; a malformed job exits 2 and a refusal exits 1 with its stable code.
- `operon-cluster` takes `{op}` as `routes` (the frozen route manifest), `route` (resolve a method and path to its operation, scope, idempotency flag, params and query), `problem` (map a code to its RFC 9457 document), or `envelope` (validate the five-key envelope); a malformed job exits 2 and a refusal exits 1 with its stable code.
- `operon-federation` takes `{op}` as `reference` (verify an immutable reference), `replicate` (write payloads on the home and report the replication summary and references), `promote` (replicate, promote to a higher epoch and report the fenced old home), `read` (report the mirror projection, optionally partitioned) or `parity` (compare two decision digests); a malformed job exits 2 and a refusal exits 1 with its stable code.
- Every package other than `specs` depends only on `packages/specs`; `packages/agent` and `packages/skills` never import each other, `workflow` and `sandbox` never import each other or `agent`/`skills`, and `gateway`, `cluster` and `federation` import no domain package.

## 2. Core concepts

| Concept | Meaning |
|---|---|
| **Goal** | the user's natural-language statement of what should happen |
| **Workflow definition (OWS)** | a closed, typed document describing tasks and control flow; the compiler's only input |
| **Diagnostic** | a compile-time finding with an `instancePath` identifying the offending node and a stable code |
| **Compiled program** | the validated target produced by `compile()` |
| **Frozen artifact** | the content-addressed compiled program a run executes; referenced by digest |
| **Run** | one execution of a frozen definition, identified by `runId` and an idempotency key |
| **Position / checkpoint** | the committed step address of a run; the key for workflow resume |
| **Generation** | the frozen definition a run is executing; replanning produces `g+1` for future work |
| **Skill** | a reusable, scoped procedure that can be retrieved and edited under gates |
| **Trace / journal entry** | an immutable fact about a run: span, status, guardrail, evaluation, approval |
| **Attribution** | a read-only, evidence-bound analysis of where a failed run first departed and why |
| **Evidence pack** | a content-addressed bundle of run records, decisions and attestations |

## 3. Authoring a workflow definition

A definition has a document header (`dsl: "1.1.0"`, `namespace`, `name`, `version`) and a body containing steps. It may also carry `input`, `use` (capability/registry references), `timeout`, `output`, `schedule` and `evaluate` blocks.

The task vocabulary is closed: `call`, `do`, `fork`, `emit`, `for`, `listen`, `raise`, `run`, `set`, `switch`, `try`, `wait`. Shared fields are closed too (`if`, `input`, `output`, `export`, `timeout`, `then`, `metadata`). Anything outside these sets is a compile-time error, not a runtime surprise.

You can write definitions by hand or let the planner produce them. Both go through the same `compile()`, the same conformance suite and the same replay checks. A small illustrative shape:

```json
{
  "document": { "dsl": "1.1.0", "namespace": "billing", "name": "refund-diff", "version": "1.0.0" },
  "do": [
    { "kind": "call", "id": "fetch", "call": "billing.fetchDiffs", "then": "decide" }
  ]
}
```

(The exact task syntax is defined by the OWS schema; see `operon-docs` for the authoritative field list.)

## 4. Compile, diagnose, repair and freeze

1. **Compile** the definition with `compile()`. Success yields a `CompiledProgram`.
2. **Read diagnostics** if compilation fails. Every diagnostic names a path inside the document and a reason (structure, expression, ordering, registry membership, policy).
3. **Repair within bounds.** A bounded repair loop may change only defects a diagnostic attributes to a specific node. It never reformats or rewrites unrelated steps, and it stops at its configured budget.
4. **Freeze.** The compiled program is content-addressed. Runs reference the digest, not a chat transcript, so two runs can be compared and audited.

Rule of thumb: validation without a repair path converts a silent defect into a stopped service; a pipeline that repairs without bound converts a defect into a rewrite. Operon does neither: it rejects what it cannot attribute and repairs only what it can.

## 5. Running and controlling a run

A run advances through a position and commits checkpoints. Submission is idempotent: retrying the same request with the same idempotency key returns the same run instead of creating a second one.

Three different continuation operations exist, and they are deliberately not one API:

| Need | Key | Effect |
|---|---|---|
| Continue a workflow after a crash or pause | `position` | resumes execution from the exact committed step |
| Replay events after a dropped connection | `lastEventId` | resends events; does not advance run state |
| Deliver an answer to a suspended question | `threadId` / `interruptId` / `answerId` | starts a new run carrying the answer |

Using the wrong key is a contract error, not a best-effort fallback. A step that must not run twice is protected by its step address and idempotency key.

When a planner lacks required information, it does not guess: the definition compiles an AskUser interaction (question, allowed answers, expiry) and suspends the run. Answers return through the interaction channel above. Expired or stale answers are refused.

## 6. Generations and replanning

Replanning reads the behavior history of the current generation and produces the next definition, which is frozen as generation `g+1`. A running generation is never rewritten in place; runs already in flight finish on the generation they started with, and new runs use `g+1`. Old generations remain readable, so "which plan produced this run" is always answerable and the effect of a replan can be measured against its predecessor.

## 7. Skills, memory and sandbox

- **Skills** are retrieved, scaffolded and edited through a dedicated worker. Distillation has two clocks: a batch clock that distills experience into candidate skills, and a refinement trigger that decides when a skill may be edited. Skill changes are gated and measured; harmful edits must be detectable.
- **Skill review.** A candidate is reviewed before registration with `createSkillReview({ store })`, where `store` is an injected review store such as `ReviewStore` from `@agentix-e/operon-agent` (skills never import agent). Submit a candidate with a revision and author; annotate steps through `/steps/<index>` pointers (out-of-range or malformed pointers and blank bodies are refused); propose bounded edits that must name the reviewed revision (stale revisions are refused); decide with `approve`, `request-changes` or `comment` bound to the exact revision digest — any non-approval needs a non-blank `note`, and the author cannot approve their own candidate. `register({ wiki })` writes the candidate into `SkillWiki` only after an approval of its exact digest and otherwise returns `E_SKILL_REVIEW_REQUIRED`.
- **API skills.** `ingestApiSkill({ curl, postman, insomnia, openapi, samples, overrides })` is deterministic and makes no network calls: each adapter validates its input and throws `E_API_SKILL_INPUT` on malformed descriptors, credential headers collapse to `$secrets.<NAME>` references and are never stored as values, executable scripts or shell substitutions are skipped and only counted in `ignoredCode`, and descriptors merge by method and path shape with sorted provenance and a canonical `digest`. `composeSkill({ catalog, task, inputs, name, version })` splits clauses, scores operations by lexical, synonym and method intent, binds path and body fields to declared inputs or earlier step outputs (`{{steps.<id>.outputs.id}}`), marks non-read steps as writes, retries only read steps and validates the result before freezing it. `validateSkill` fails with `E_COMPOSE_UNKNOWN_OPERATION`, `E_COMPOSE_UNRESOLVED_BINDING`, `E_COMPOSE_CYCLE`, `E_COMPOSE_INLINE_CODE` or `E_COMPOSE_SECRET_LITERAL` when a step references an unknown operation, binds without a declared input or earlier output, references a later step, embeds inline code or carries a credential-shaped literal. `toArazzo(skill, catalog)` validates first and exports an Arazzo 1.0.1 workflow with `$input`, `$steps` and `$response.body#/...` expressions. Catalog operations also carry deterministic `semantics` (`entity`, canonical `action`, typed `consumes`/`produces` edges, with explicit `x-semantic-type` and `x-taxi-type.name` annotations winning over inferred names); the composer binds path and body producers by semantic type first, synthesizes required body fields from the request schema when no example exists and derives `extract.outputs.id` from wrapped response examples or schemas. `projectResponse(skill, stepId, body, { maxBytes })` resolves a step's declared outputs, lists missing paths explicitly (never guesses) and omits outputs past the byte budget (default 65536) with `truncated` and `omitted`. `toMcpTools(catalog, { environment })` exports MCP tools with merged input schemas (path, query, body), `readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint` annotations and `$secrets` references only. `planSkill({ catalog, task, planner })` accepts any provider `{ provider, model?, propose }`: the proposal is JSON-normalized, must pass `validateSkill`, and otherwise the deterministic composer supplies the skill while failures are recorded (`source: 'deterministic'`, `errors`). `fromArazzo(document, catalog)` rebuilds and validates a `operon.apiskill.skill/v1` document from an exported Arazzo 1.0.1 workflow (runtime expressions rewritten back to `{{...}}` bindings), so `toArazzo(fromArazzo(doc, catalog), catalog)` is idempotent; `executeSkill(skill, catalog, { inputs, transport, maxTransitions })` runs a validated skill against an injected `transport.invoke(request)` (no built-in network), resolves input and earlier-output bindings, checks `status-in` success criteria, projects declared outputs, and follows `goto`/`end`/`retry` transitions (reads retry, writes stop) under a bounded transition budget; `runArazzo(document, catalog, options)` rebuilds and runs in one call and returns `{ schema: 'operon.apiskill.runtime/v1', ok, reason, outputs, steps, calls }`. `toA2ASkills(catalog, { name, description, version, endpoint })` exports an A2A agent card (`operon.apiskill.a2a/v1`) with one skill per operation, unique kebab-case ids, non-empty tags and `xOperon` method/path/auth/semantics metadata. `normalizeRestBenchPath`, `normalizeRestBenchSolution`, `isSubsequence` and `evaluateRestBench({ tasks, predictions })` normalize RESTBench solution paths to `(METHOD, path shape)` pairs and report Correct Path Rate (gold path is a subsequence of the prediction), Exact Path Rate, per-task delta and average delta against the gold length. `resolveTarget(catalog, operation, environment, { path, query })` resolves an operation against `non-prod` or `prod` (path parameter substitution with URL encoding, deterministic sorted query string, `host`/`port`/`hostKey`), refuses unknown environments and never falls back across environments (`E_APISKILL_ENV_UNAVAILABLE` for a missing or unusable base URL, `E_APISKILL_PATH_PARAM` for an unbound or empty path parameter). `evaluateSkill({ skill, catalog, inputs, proxy })` runs a validated skill against `non-prod` only and only through an injected Staff Proxy client (`{ transport: 'staff-proxy', invoke(request) }`): each step resolves bindings, records the resolved target and the proxy verdict, fails closed when a response is not `via: 'staff-proxy'` or is denied, checks `status-in` / 2xx criteria and projects outputs, and returns a frozen content-addressed `operon.apiskill.evaluation/v1` object (`digest` covers skill digest, catalog digest, environment, pass, trace and outputs). `evaluationIsCurrent(evaluation, skill, catalog)` re-hashes both inputs and evidence. `buildReleaseChangeSet({ skill, catalog, evaluation, requestedBy, at, note })` requires a current passing Non-Prod Staff Proxy evaluation and throws `ReleaseError` with `E_APISKILL_EVALUATION_UNAVAILABLE`, `E_APISKILL_ENVIRONMENT_NOT_EVALUABLE`, `E_APISKILL_EVALUATION_NOT_PASSING`, `E_APISKILL_EVALUATION_STALE` or `E_APISKILL_NOT_PROD`; it produces an `api-skill-release` change set whose `networkWhitelist` lists Prod operations as pending permanent items, whose `evaluationNetwork` lists the Non-Prod network actually used, and whose `manifestDigest` equals `hash(releaseManifest(changeSet))`. `networkFootprint(skill, catalog, environment)` returns the frozen, sorted, deduplicated static footprint (`environment`, `permanent`, `host`, `port`, `hostKey`, `method`, `path`, `urlTemplate`, `operationId`, `stepId`, `reason`) that both whitelist lists come from, and `verifyChangeSetDigest(changeSet)` re-derives the id and manifest digest so any edit after build is detected. `createReleaseHub()` provides an in-memory `open`/`answer`/`get` task hub; `requestRelease({ hub, changeSet })` opens a task whose `subjectDigest` is the manifest digest with a binding that pins the Prod whitelist and Non-Prod evaluation network, and `decideRelease({ hub, taskId, answer, whitelistStore })` refuses a wrong revision (`E_APISKILL_REVIEW_CONFLICT`), a malformed decision (`E_APISKILL_REVIEW_DECISION`), an unknown task (`E_APISKILL_REVIEW_UNKNOWN`) or a changed answer on a resolved task (`E_APISKILL_REVIEW_CLOSED`), folds a replay to `duplicate: true` with `applied: 0`, applies nothing for a rejection, and only on a fresh `approve` writes one method-scoped entry per `host|port` (`methods` sorted, `grantedBy: release:<changeSetId>`) so unapproved methods on the same origin are still refused by `EgressPolicy`. `evaluatedFact({ changeSetId, evaluation })`, `releaseRequestedFact({ changeSet })` and `releaseApprovedFact({ changeSet, approvedBy, appliedAt })` build content-addressed journal entries (`ApiSkillEvaluated`, `ApiSkillReleaseRequested`, `ApiSkillReleaseApproved`) carrying immutable payloads; `validateApiSkillFact(entry)` enforces the envelope, environment (`non-prod`), transport (`staff-proxy`), steps, Prod/permanent whitelist items, disjoint evaluation network and content-addressed `idemKey`; `reduceApiSkillFacts(entries)` folds entries idempotently per `idemKey` and refuses conflicting payloads (`E_API_SKILL_FACT_CONFLICT`), approvals of unknown releases (`E_API_SKILL_FACT_UNKNOWN_RELEASE`) and approvals whose whitelist digest or item count does not match the requested release (`E_API_SKILL_FACT_MISMATCH`).
- **Memory and host knowledge** are accessed through ports to host repositories (`cortex`, `microglia`). Host policy decisions are enforced by Operon; identity and audit contexts are carried through.
- **Sandboxes** enforce isolation tiers (`S0` through `S4`), tool allowlists and egress rules. Execution can run in-process in a restricted shell, in a delegated interpreter, or in a container; the requested tier and the effective tier are recorded separately.

## 8. Models and providers

Models are used for planning, bounded repair proposals and optional reranking. They never adjudicate outcomes. Provider access sits behind provider-agnostic interfaces:

- LLM providers are configured by injection; switching provider is a configuration change, not a code change.
- Embedding providers follow the same rule, with an offline fallback possible.
- **Secrets are never written into definitions, documents or repositories.** API keys enter through environment variables (CI secret stores) and are not logged.

## 9. Configuration

Configuration is closed: unknown keys and out-of-range values are rejected rather than ignored, and capability features default to off until enabled. Configuration falls into five groups for the attribution layer — `enabled`, `tracing`, `attribution`, `visualization`, `persistence` — with documented defaults (for example, attribution is disabled by default and a replay budget caps work per trace). The complete table of keys, defaults, bounds and error codes is maintained in `operon-docs`.

## 10. APIs

Operon exposes two planes:

- **Control plane** — configure features, list and fetch runs/traces, inspect views.
- **Data plane** — submit a run, append trace spans/provenance, seal a trace, record an attribution or replay, and stream UI events.

The gateway fronts the view and linkage contracts under `/gateway/*` (including action dispatch and event streaming). The browser Playground is a client of those routes only; it never connects directly to the control plane. The authoritative OpenAPI description is shipped in `operon-docs/operon-lab/api/operon.openapi.yaml`.

### Playground client

`@agentix-e/operon-playground` is the browser-side library for the four product entries (`build`, `learn`, `import`, `improve`). It is a client, not a gateway: every decision stays on the server.

- **Session handle, not a token.** Requests carry the `x-operon-session` handle only; an `Authorization` header or any token-shaped value is refused before sending. Request bodies must not contain `decision`, `effect`, `policy`, `policies` or `obligations`.
- **Envelope validation.** Every response is checked for the exact five-key envelope (`results`, `applied`, `degraded`, `checks`, `explain`) before the client reads it.
- **Events.** The SSE decoder implements WHATWG framing (byte order mark, CR/LF/CRLF across chunks, comments, multi-line data joined with newlines, dispatch on a blank line, `id`/`retry` rules). AG-UI state snapshots replace the model, deltas apply atomically to the last snapshot and ask for a resync on drift (patching refuses prototype member paths), and answers are derived from their content so a retry folds onto the same `answerId`.
- **Views and selection.** View models derive the plan hierarchy from step paths (`parentId`, per-sibling `posInSet`/`setSize`, levels, nearest present ancestor when an intermediate segment is absent), compute focus order and check WCAG contrast locally; `buildRenderTree` turns a view model into data-only element/text nodes using a host label catalog (missing entries fall back to the key), closed tag and attribute allowlists and text-only values. The tree is flat: every visible treeitem is a direct child of the `role="tree"` list and carries `aria-level`, so a parent's visible text never includes its descendants and its `aria-label` stays exact for WCAG 2.5.3; parent items carry `aria-expanded`, leaves never do, and collapsed branches omit their descendants entirely. Trees carry `aria-level`, per-sibling `aria-posinset`/`aria-setsize`, an `aria-label` and one roving `tabindex="0"`. `visibleTreeNodes` flattens open branches, `moveTreeFocus` applies ArrowUp/ArrowDown/Home/End plus Left/Right (moving to parent or first child; collapse/expand state stays with the host), `typeAheadTreeFocus` matches visible labels case-insensitively with wrapping and key fallback. Selection changes are published through the bus as `view.select` actions, and a publisher cannot withdraw a published selection.
- **Browser shell.** `packages/playgroud/shell` is an example host: it reads the session handle from a server-rendered `<meta name="operon-session">`, streams views from `/gateway/stream` with cursor resumption and reconnect, mounts the panel tablist and each panel's render tree with `createElement`/`setAttribute`/`createTextNode`, keeps inactive tabpanels `hidden` (so they leave the accessibility tree) and focusable with `tabindex="0"`, handles tab ArrowLeft/ArrowRight/Home/End/click, tree Left/Right branch collapse/expand, Home/End/Up/Down, printable-character type-ahead, Enter/Space selection and action buttons, and shows any failure as its named `E_PLAYGROUND_*` code. A transport alert clears when a stream poll succeeds; a refused action or selection stays until the next successful user action. The shell itself holds no decision; every side effect goes through the gateway action path.
- **Accessibility checks.** `axe-core` 4.14.1 (a root devDependency, never a runtime dependency) scans the shell in real Chromium under the WCAG 2.2 A/AA and best-practice tags at desktop and narrow viewports, with a negative control (an injected button with no accessible name must be reported) and geometry checks for the three-pane review layout. Automated rules cover only part of WCAG, so release acceptance also keeps the Chromium accessibility-tree assertions and a manual/assistive-technology checklist: full keyboard walk with no trap; visible focus and logical focus order across tabs, tree and review panes; screen-reader reading order and announcements for tab selection, tree expansion, pending/composer updates and alerts; 200% browser zoom and 320 CSS px reflow without horizontal scrolling; forced-colours/high-contrast mode; reduced-motion preference; and label-in-name for every visible control label.
- **Panels.** `buildPanels` turns the session's views into an ordered layout: kinds follow the closed `PANEL_ORDER` precedence, ties break on `viewId`, the count is bounded to `PANEL_LIMIT` (4) with excess views reported in `overflow`, and the active view is kept when it is still visible (otherwise the first panel becomes active) — changing selection never reorders tabs. `movePanelFocus` applies the WAI-ARIA Tabs keys (ArrowLeft/ArrowRight with wrapping, Home/End); `buildPanelBar` renders a `role="tablist"` of `role="tab"` buttons with `aria-controls`, `aria-selected`, roving `tabindex` and catalog labels inside the closed node and attribute allowlists.
- **Review.** `normalizeReview` accepts a server-projected review document and rejects anything outside the closed vocabularies: review status (`open`, `changes-requested`, `approved`, `rejected`), file status (`added`, `modified`, `deleted`, `renamed`) and thread status (`open`, `closed`, `orphaned`); file paths and thread ids must be unique; `openCount` is derived from open threads and a supplied value must agree. The output is frozen and sorted (files by path, threads by file then line then id). `buildReviewLayout` derives file counts and deterministic diff rows (old/new line numbers, `context`/`add`/`delete` kind, `+`/`-`/space marker) and binds threads to the new line; `buildReviewTree` renders three labelled landmarks — navigation, the document as a named `section` region inside the shell's `main` landmark (never a nested `main`), and annotation — with the diff as a native read-only table, `aria-current="true"` on the active file only, the open-thread count, a `role="note"` note when the agent session has ended, and a textarea plus send button disabled while the session is gone or the draft is blank. `createReviewDrafts` writes and reads drafts through injected synchronous storage under `operon.review.draft.v1:<reviewId>:<revision>:<digest>` (URI-escaped): a reload with the same reference restores the draft, a different revision or digest never inherits it, an unreadable or tampered entry counts as no draft so rendering continues, and a refused write or delete is a named failure. The shell integrates the surface: file buttons switch the active file and keep focus, typing saves or discards the draft, and the send button posts `review.submit` with the view, review id, revision, digest and draft as its arguments through the gateway action path (policy decision and dispatcher); on success the draft is discarded and the draft area cleared, while a refusal keeps the draft and shows its alert. The surface also renders a status line and a labelled decision button group for the closed decision set (`approve`, `request-changes`, `comment`) disabled when the review is not open or the agent session ended, and every open thread gets a reply textarea, a reply button (disabled while the reply draft is blank) and a resolve button; closed and orphaned threads carry no composer and show the resolver when present. Reply drafts persist through `saveReply` / `loadReply` / `discardReply` under `operon.review.reply.v1:<reviewId>:<revision>:<digest>:<threadId>` with the same tamper checks, and the shell posts `review.reply`, `review.resolve` and `review.decide` with the view, review reference and thread or decision argument through the action path, discarding the reply draft and returning focus on success. The diff table carries a fourth `Comment` column: every row with a new line has a `Comment on <file>:<line>` button (deleted lines have none, and every comment button is disabled once the session ends). Choosing one opens an inline composer row (`data-review-composer="<file>:<line>"`, `colspan="4"`) beneath the anchored line with a labelled textarea (`New thread on <file>:<line>`), an `Add comment` button disabled while the draft is blank or the session ended, and a `Cancel` button; opening the line loads its saved thread draft, and typing saves or clears it through `createReviewDrafts` under `operon.review.thread.v1:<reviewId>:<revision>:<digest>:<file>:<line>` (the stored JSON binds the file and line; an unreadable entry counts as no draft). Sending posts `review.thread` with the view, review reference, file, line and body through the action path, discarding the draft and returning focus to that line's comment button; `Cancel` discards the draft and returns focus the same way. A live push that ends the session keeps an open composer and its draft editable but disables sending and every comment button. Live pushes update the review without duplicating threads or dropping the draft, and they keep focus on the active review control by carrying its identifying attributes across the re-render. The inline composer also has an `Add to pending review` button (disabled while the draft is blank or the session ended). The annotations pane renders a `Pending review` region labelled as a landmark: it shows the queued comment count, an empty state, every queued comment with its `file:line` and body, a `Remove` button per comment (focus moves to the next remove control, or back to the line's comment button when the batch becomes empty) and a `Submit pending review` button disabled while the batch is empty or the session ended. The batch is stored under `operon.review.pending.v1:<reviewId>:<revision>:<digest>` as JSON binding the review reference and a sorted array of unique `{file, line, body}` items (at most `REVIEW_PENDING_MAX` = 64, non-blank bodies): an empty batch removes the key, a reload restores the batch, a new revision or digest never inherits it, corrupt entries read as empty, and a refused write or delete is a named failure. Submitting posts one `review.pending` action with the view, review reference and `threads` array through the action path, discarding the batch only after acceptance and focusing the active file's first comment button. `createSyncedReviewDrafts` wraps this local store with server synchronisation: every save or discard (review draft, reply, thread, pending batch) is mirrored to `POST /gateway/drafts` through one serial queue, `pull()` validates the server snapshot (`revision`, live `entries`, `tombstones`) and merges it into local storage before the shell opens the stream — a live entry overwrites the same local key, a tombstone removes a stale local copy so a deletion from another device converges, a local-only draft is kept, and a failed sync is reported through the optional error callback without stalling later writes; an optional journal (the shell uses `sessionStorage`) keeps unacknowledged keys dirty across reloads so `pull()` drains the mirror queue first, never lets a stale snapshot or tombstone overwrite a dirty local draft, and mirrors dirty keys again until acknowledged — and the example shell calls `pull()` before starting its stream so a draft written in another session or device appears on reload. The example host's `createReviewBoard` shows how a host advances review state from permitted actions (`review.thread`, `review.pending`, `review.reply`, `review.resolve`, `review.decide`): it checks the review reference, derives the thread quote from the new-line anchor, records the opening comment as the first reply, recomputes `openCount`, advances the status (approve → approved, request-changes → changes-requested, comment → open) and returns a frozen snapshot for the next push.
- **Example host assembly.** `packages/gateway/host` wires the gateway to real host ports for tests and local runs: a file-backed session store (opaque handles; only SHA-256 digests are stored; expiry and revocation checked against an injected clock), a reference policy decision point (total default-deny, orderless over a sorted policy snapshot, deny-overrides, deterministic `evaluationId` and `policiesDigest`, `actorScope` from the subject's tenant) and a file-backed decision authority from which the dispatcher reloads decisions by `evaluationId`, and a file-backed draft store (`drafts.json`, version 2) whose per-user buckets are keyed by SHA-256(subject + NUL + tenant), each with a monotonic revision, revision-tagged live entries and deletion tombstones whose oldest are pruned past the 256-key per-user cap, holding the draft text under bounded keys (1..240 characters) and values (at most 262144 characters), with atomic tmp + fsync + rename writes and refusal of damaged, malformed or over-capacity files; `createHost` wires it to `POST /gateway/drafts` by resolving each session handle to its subject on every call, so a revoked session answers 404 even while its gateway stream is still open, and a restarted host keeps both sessions and drafts. `createHost` also accepts injected `sessions`, `decisions` and `drafts` ports and needs no state directory when all three are provided (a partial injection is `E_HOST_INPUT`). It is an example layer, not part of the gateway export surface.
- **Entries.** Each entry maps one product flow to the gateway routes and validates the server's state, gate and acceptance results without re-implementing planning, distillation, ingestion or improvement.

## 11. Failures and error codes

Failures are explicit and typed. Error codes use domain prefixes (`E_*`); examples that appear in the runtime contracts include `E_NOT_LEADER` for a write sent to a Raft follower, `E_POLICY_DENY` for a denied policy decision, and the per-subsystem conflict/fencing codes such as `E_RCA_IDEM_CONFLICT`, `E_RCA_NOT_HOME` and `E_RCA_HOME_FENCED`.

Rules:

- **Fail closed.** An approval that cannot be verified, an expired answer, a stale digest or a fenced epoch blocks the action.
- **No silent downgrade.** If an optional backend is absent, the result is `NOT RUN` with a reason and a reproduce command, not a pass.
- **Idempotency conflicts are rejected** rather than overwriting the first accepted record.
- **Error codes are catalogued**; documentation is checked against the implementation, so a documented code exists or is explicitly listed as declared-only.

## 12. Deployment topologies

- **Single node:** `bin/operon-node` composes the processes for one machine.
- **Cluster:** `bin/operon-cluster` fronts the control plane with the route table, problem documents, envelopes, PEP authorization, idempotency window and SSE resumption; the replicated log and audit trail come from the host storage over `db-stack`. Followers refuse writes; a leader change or full restart preserves committed state.
- **Federation:** `bin/operon-federation` serves a read-only mirror of a home cluster. Promotion bumps the epoch; the old home is fenced; backfill catches the mirror up.

Persistence is supplied by the host as a nine-method `StoragePort` (`append`, `read`, `position`, `fold`, `checkpoint`, `fence`, `mirror`, `view`, `promote`). Writes obey a fixed order — idempotent fold → epoch fence → compare-and-set — and reads report the position they observed together with the applied barrier. A host with its own replicated log (for example NovaDB over `db-stack`) implements the port and can assemble only `operon-agent` and `operon-skills`, without importing `operon-node`, `operon-cluster` or `operon-federation`.

While `AgentiX-E/db-stack`, `cortex` and `microglia` are under active development, their packages are consumed through local links; coordinates stay stable after release. Docker and Helm are not required deployment paths.

## 13. Observability and evidence

- **Traces** are built from immutable journal entries. Spans carry only `operon.*` attributes and are marked non-authoritative; evaluations and guardrails are recorded as facts.
- **Views** are projections of the trace model. The vocabulary projects to OpenTelemetry GenAI and OpenInference without storing foreign keys.
- **Live updates** use AG-UI events over SSE with monotonic event ids; event resume replays from `lastEventId` without advancing state.
- **Evidence packs** package runs, approvals, replays and attestations with digests. Sign-off supports three modes: `dryrun` (rehearsal with no side effects), release signing, and freeze (blocks scheduling changes). Signatures are off by default.

### Attribution

Attribution answers which step first caused a failure, with evidence. It runs as a read-only layer over traces:

- edges are labelled `compiled`, `observed` or `inferred`;
- anomalies are `residual` (a value disagrees with its declared inputs) or `unknown` (missing declared provenance);
- states are `source`, `dormant`, `propagated`, `clean`;
- a candidate is accepted only after **real counterfactual replay** flips the final outcome; when no replay flips within budget, the verdict is `unattributed`;
- records are advisory (`writesToSelectRound: false`) and can never rewrite the decision that produced the trace.

## 14. Limits and non-goals

- The compiler does not read natural language; the planner does, and must emit a definition.
- Attribution does not select or re-rank optimization decisions; it produces advisory evidence.
- External benchmarks (for example failure-attribution benchmarks) are not yet run in this project; no state-of-the-art claim is made. The local attribution readings are from a controlled synthetic world and are labelled as such.
- The current stage is design validation with a reproducible lab, not a product release; release readiness is declared only when the documented gates pass.
- No dependency on Docker or Helm; no single-vendor lock-in for LLMs or embedding models.
