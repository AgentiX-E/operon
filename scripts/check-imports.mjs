#!/usr/bin/env node
// Dependency boundary and export-surface gate for every package.
//
// 1. specs imports nothing; every other package imports only its declared
//    dependencies, local modules, and node builtins. agent must never import
//    skills, workflow and sandbox must never import each other, and gateway
//    imports no domain package (it is a transport adapter over ports).
// 2. No package names a domain engine or a removed prototype; db-stack packages are
//    allowed only when they are declared dependencies of the assembly package.
// 3. The documented export surface exists at runtime and every declared bin is present.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];

const PACKAGES = ['specs', 'runtime', 'browser', 'node', 'cluster', 'federation', 'playground', 'otel'];
// The engines live inside runtime as internal modules; only the composition
// root and the two entries may cross engine directories.
const ENGINES = ['oak', 'agent', 'skills', 'workflow', 'sandbox', 'gateway'];
const PUBLIC_NOT_PRIVATE = ['runtime', 'browser', 'node', 'cluster', 'federation', 'playground', 'otel'];
// Packages that are both runtime and host implementation: they own a host-side
// memory server and may inject a cortex-backed provider through a seam.
const HOST_PACKAGES = new Set(['browser', 'node', 'cluster', 'federation']);
const importRe = /(?:from\s+|import\s*\()\s*['"]([^'"]+)['"]/g;
const manifests = new Map(PACKAGES.map((pkg) => [
  pkg,
  JSON.parse(readFileSync(join(root, 'packages', pkg, 'package.json'), 'utf8')),
]));
const imported = new Map(PACKAGES.map((pkg) => [pkg, new Set()]));
for (const pkg of PACKAGES) {
  const dir = join(root, 'packages', pkg, 'src');
  // Recursive: a nested module is still a module. The Playground keeps its
  // entries and AG-UI client in subdirectories, and a boundary that only reads
  // the top level would not see an import placed one level down.
  for (const file of readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.mjs') || f.endsWith('.ts'))) {
    const source = readFileSync(join(dir, file), 'utf8');
    const rel = `packages/${pkg}/src/${file}`;
    const specs = [...source.matchAll(importRe)].map((m) => m[1]);
    for (const spec of specs) {
      imported.get(pkg).add(spec);
      const local = spec.startsWith('./') || spec.startsWith('../');
      const nodeBuiltin = spec.startsWith('node:');
      const declared = Object.keys(manifests.get(pkg).dependencies ?? {})
        .some((dependency) => spec === dependency || spec.startsWith(`${dependency}/`));
      // OpenTelemetry is a host capability: only the adapter's SDK bridge names
      // it, and only through an optional peer dependency.
      if (spec.startsWith('@opentelemetry/')) {
        if (pkg === 'otel' && file === 'sdk.ts') continue;
        failures.push(`${rel}: @opentelemetry import is only allowed in packages/otel/src/sdk.ts (${spec})`);
        continue;
      }
      if (pkg !== 'otel' && (spec === '@agentix-e/operon-otel' || spec.startsWith('@agentix-e/operon-otel/'))) {
        failures.push(`${rel}: only host applications may import the OTel adapter (${spec})`);
      }
      if (spec === '@agentix-e/microglia' || spec.startsWith('@agentix-e/microglia/')) {
        failures.push(`${rel}: product source must not import microglia; hosts adapt it behind operon.learning.port/1 (${spec})`);
      }
      if (spec.includes('benchmarks/')) {
        failures.push(`${rel}: package source must not import benchmark tooling (${spec})`);
      } else if (spec.includes('operon-example-host') || spec.includes('examples/')) {
        failures.push(`${rel}: package source must not import the external example host (${spec})`);
      } else if (pkg === 'specs') {
        failures.push(`${rel}: specs must not import (${spec})`);
      } else if (!(spec === '@agentix-e/operon-specs' || local || nodeBuiltin || declared)) {
        failures.push(`${rel}: disallowed import ${spec}`);
      }
      if (pkg === 'playground' && nodeBuiltin) {
        failures.push(`${rel}: playground is a browser client and must not import ${spec}`);
      }
    }
    if (/(?:db-stack|micro-kinetic)/i.test(source)) {
      failures.push(`${rel}: must not reference a domain engine`);
    }
    // Hosts (browser/node/cluster/federation) may carry the cortex adapter; the
    // provider-contract packages (specs/agent/skills/...) stay cortex-free, and
    // even a host names cortex only in its dedicated memory adapter module and
    // the index that re-exports the adapter.
    const cortexAdapter = HOST_PACKAGES.has(pkg)
      && (file === 'memory-cortex.ts' || file === 'oak-cortex.ts' || file === 'index.ts');
    if (!cortexAdapter && /cortex/i.test(source)) {
      failures.push(`${rel}: must not reference a domain engine outside the host memory adapter`);
    }
    if (/(?:searxng|serpapi|search_engine_query|fetch_url_content)/i.test(source)) {
      failures.push(`${rel}: product source must not embed an evaluation search provider`);
    }
    if (/\b(?:BFCL_[A-Z0-9_]+|Bfcl[A-Z]\w*|PyFloat|PyRaw|pyJsonDumps|pyAdd|pySub|pyMul|pyDiv|pyRound|dpsToPrec|mpmathLogRepr|parseBfclCallString)\b|py-runtime/.test(source)) {
      failures.push(`${rel}: product source must not embed BFCL evaluation fixtures`);
    }
    if (pkg === 'runtime' && file.startsWith('skills/') && /\b(?:evaluateRestBench\w*|scoreRestBenchTask|summarizeRestBench|restBenchRecordsToTasks|skillSolutionPaths|bootstrapPairedDelta|runRestBenchAnswerEpisode|createCatalogHttpExecutor|evaluateSkillTransfer|buildJudgeMessages|parseJudgeVerdict|adoptJudgePort|createHeuristicJudgePort|auditJudgeEvaluation|measureJudgeCalibration)\b/.test(source)) {
      failures.push(`${rel}: product source must not embed RESTBench evaluation harnesses (owned by benchmarks/restbench)`);
    }
    if (pkg === 'specs' && /process\.env/.test(source)) {
      failures.push(`${rel}: specs must not read the environment`);
    }
  }
}

// Browser-safety: the agent kernel and the browser runtime entry must stay
// free of Node builtins, so an Operon agent host runs unchanged in a tab or a
// worker. The gate walks the module graph rather than trusting the entry file.
const importClauseRe = /(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;
function moduleGraph(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(importClauseRe)) {
      const spec = match[1];
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const target = resolve(dirname(file), spec.replace(/\.js$/, '.ts'));
      if (existsSync(target)) stack.push(target);
    }
  }
  return seen;
}
function assertBrowserSafe(entry, label) {
  for (const file of moduleGraph(entry)) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(importClauseRe)) {
      if (match[1].startsWith('node:')) {
        failures.push(`${label}: ${file.slice(root.length + 1)} imports Node builtin ${match[1]}`);
      }
    }
  }
}
assertBrowserSafe(join(root, 'packages', 'browser', 'src', 'index.ts'), 'browser runtime');
for (const file of readdirSync(join(root, 'packages', 'browser', 'src'), { recursive: true }).filter((f) => f.endsWith('.ts'))) {
  const source = readFileSync(join(root, 'packages', 'browser', 'src', file), 'utf8');
  for (const match of source.matchAll(importRe)) {
    const spec = match[1];
    if (spec === '@agentix-e/operon-runtime') {
      failures.push(`packages/browser/src/${file}: browser host must import @agentix-e/operon-runtime/browser, not the server root (${spec})`);
    }
  }
}
for (const file of readdirSync(join(root, 'packages', 'runtime', 'src', 'agent'), { recursive: true }).filter((f) => f.endsWith('.ts'))) {
  assertBrowserSafe(join(root, 'packages', 'runtime', 'src', 'agent', file), 'agent browser-safe');
}
assertBrowserSafe(join(root, 'packages', 'runtime', 'src', 'oak', 'index.ts'), 'oak core browser-safe');
assertBrowserSafe(join(root, 'packages', 'runtime', 'src', 'browser.ts'), 'runtime browser entry');
assertBrowserSafe(join(root, 'packages', 'otel', 'src', 'index.ts'), 'otel main entry');
for (const file of moduleGraph(join(root, 'packages', 'otel', 'src', 'index.ts'))) {
  const source = readFileSync(file, 'utf8');
  if (/from\s+['"]@opentelemetry\//.test(source)) {
    failures.push(`packages/otel/src/index.ts graph: main entry must not import @opentelemetry (${file.slice(root.length + 1)})`);
  }
}
for (const file of moduleGraph(join(root, 'packages', 'runtime', 'src', 'browser.ts'))) {
  const rel = file.slice(join(root, 'packages', 'runtime', 'src').length + 1);
  const top = rel.split('/')[0];
  if (['skills', 'workflow', 'sandbox', 'gateway', 'compose'].includes(top)) {
    failures.push(`runtime browser entry reaches server-side module ${rel}`);
  }
  if (rel === 'oak/http.ts' || rel.startsWith('oak/http')) {
    failures.push(`runtime browser entry reaches the oak HTTP adapter ${rel}`);
  }
}
const runtimeSrc = join(root, 'packages', 'runtime', 'src');
for (const engine of ENGINES) {
  const dir = join(runtimeSrc, engine);
  if (!existsSync(dir)) continue;
  for (const file of readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.ts'))) {
    const abs = join(dir, file);
    const source = readFileSync(abs, 'utf8');
    for (const match of source.matchAll(importClauseRe)) {
      const spec = match[1];
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const target = resolve(dirname(abs), spec.replace(/\.js$/, '.ts'));
      const rel = target.slice(runtimeSrc.length + 1);
      const targetTop = rel.split('/')[0];
      if (ENGINES.includes(targetTop) && targetTop !== engine) {
        failures.push(`packages/runtime/src/${engine}/${file}: engine must not import ${targetTop} (${spec})`);
      }
      if (['compose', 'index.ts', 'browser.ts'].includes(targetTop)) {
        failures.push(`packages/runtime/src/${engine}/${file}: engine must not import the composition layer (${spec})`);
      }
    }
  }
}
// The composition layer is the only module allowed to cross engine boundaries,
// and it must actually consume the four engines the assembly wires together:
// a runtime that merely re-exports engines is not a composition root.
const composeDir = join(runtimeSrc, 'compose');
if (!existsSync(composeDir)) {
  failures.push('packages/runtime/src/compose: the composition root is missing');
} else {
  const composeImports = new Set();
  for (const file of readdirSync(composeDir, { recursive: true }).filter((f) => f.endsWith('.ts'))) {
    const source = readFileSync(join(composeDir, file), 'utf8');
    for (const match of source.matchAll(importClauseRe)) {
      const spec = match[1];
      if (!spec.startsWith('../')) continue;
      const targetTop = spec.slice(3).split('/')[0];
      if (targetTop.length > 0) composeImports.add(targetTop);
    }
  }
  for (const engine of ['agent', 'skills', 'workflow', 'sandbox']) {
    if (!composeImports.has(engine)) {
      failures.push(`packages/runtime/src/compose: composition root does not consume the ${engine} engine`);
    }
  }
}
for (const host of ['browser', 'node', 'cluster', 'federation']) {
  const dir = join(root, 'packages', host, 'src');
  for (const file of readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.ts'))) {
    const source = readFileSync(join(dir, file), 'utf8');
    for (const match of source.matchAll(importRe)) {
      const spec = match[1];
      for (const other of ['browser', 'node', 'cluster', 'federation']) {
        if (other === host) continue;
        if (spec === `@agentix-e/operon-${other}` || spec.startsWith(`@agentix-e/operon-${other}/`)) {
          failures.push(`packages/${host}/src/${file}: hosts must not import host ${other} (${spec})`);
        }
      }
    }
  }
}

// Benchmark harnesses are allowed to consume the product through its public
// package entry points only. A benchmark that reaches into `packages/*/src`,
// or imports a product package that is not published as a host runtime,
// has escaped the product/benchmark boundary even if no product file imports
// it back. Federation is a public host runtime package (node, cluster and
// federation must not be private) and is consumed here as a dataset backend;
// the product never imports anything from `benchmarks/`.
const BENCHMARK_ALLOWED_PRODUCT = new Set([
  '@agentix-e/operon-runtime',
  '@agentix-e/operon-browser',
  '@agentix-e/operon-browser/page-control',
  '@agentix-e/operon-specs',
  '@agentix-e/operon-federation',
]);
const benchmarkRoot = join(root, 'benchmarks');
for (const entry of readdirSync(benchmarkRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const srcDir = join(benchmarkRoot, entry.name, 'src');
  if (!existsSync(srcDir)) continue;
  for (const file of readdirSync(srcDir, { recursive: true }).filter((f) => f.endsWith('.ts'))) {
    const source = readFileSync(join(srcDir, file), 'utf8');
    const rel = `benchmarks/${entry.name}/src/${file}`;
    for (const match of source.matchAll(importRe)) {
      const spec = match[1];
      if (spec.startsWith('node:') || spec.startsWith('./')) continue;
      if (spec === '@agentix-e/microglia' || spec.startsWith('@agentix-e/microglia/')) {
        failures.push(`${rel}: benchmark must not import microglia (${spec})`);
        continue;
      }
      if (spec.startsWith('@agentix-e/')) {
        if (!BENCHMARK_ALLOWED_PRODUCT.has(spec)) {
          failures.push(`${rel}: benchmark may not import product package ${spec} outside the public allow-list`);
        }
        continue;
      }
      if (spec.startsWith('../../') && /^(\.\.\/\.\.\/[a-z0-9-]+\/dist\/)/.test(spec)) continue;
      if (spec.startsWith('@agentix-e/operon-')) continue;
      failures.push(`${rel}: benchmark imports a non-public path (${spec})`);
    }
  }
}

const expectedDeps = {
  specs: [],
  runtime: ["@agentix-e/operon-specs", "dockerode", "@noble/post-quantum", "@pydantic/monty", "just-bash"],
  browser: ["@agentix-e/operon-runtime", "@agentix-e/operon-specs"],
  node: ["@agentix-e/db-node", "@agentix-e/operon-runtime", "@agentix-e/operon-specs"],
  cluster: ["@agentix-e/db-cluster", "@agentix-e/operon-runtime", "@agentix-e/operon-specs"],
  federation: ["@agentix-e/db-federation", "@agentix-e/operon-runtime", "@agentix-e/operon-specs"],
  playground: ["@agentix-e/operon-specs"],
  otel: ["@agentix-e/operon-specs"],
};
for (const [pkg, expected] of Object.entries(expectedDeps)) {
  const manifest = manifests.get(pkg);
  const dependencies = manifest.dependencies ?? {};
  const deps = Object.keys(dependencies).sort();
  if (JSON.stringify(deps) !== JSON.stringify([...expected].sort())) {
    failures.push(`packages/${pkg}/package.json: unexpected dependencies ${JSON.stringify(deps)}`);
    continue;
  }
  for (const dependency of expected) {
    const version = dependency === '@noble/post-quantum' ? '0.8.1'
      : dependency === 'dockerode' ? '5.0.1'
        : dependency === '@pydantic/monty' ? '1.7.0'
          : dependency === 'just-bash' ? '3.6.5'
            : dependency.startsWith('@agentix-e/db-') ? '3.3.0' : '0.1.0';
    if (dependencies[dependency] !== version) {
      failures.push(`packages/${pkg}/package.json: ${dependency} must be pinned to ${version}`);
    }
  }
}

// A declared workspace dependency must be a real import: a dependency that
// only exists in package.json (or only in tests through a relative path)
// misstates the public package graph and fails to install for consumers.
for (const pkg of PACKAGES) {
  for (const dependency of Object.keys(manifests.get(pkg).dependencies ?? {})) {
    if (!dependency.startsWith('@agentix-e/')) continue;
    const used = [...imported.get(pkg)].some((spec) => spec === dependency || spec.startsWith(`${dependency}/`));
    if (!used) failures.push(`packages/${pkg}/package.json: declared ${dependency} is never imported by its source`);
  }
}

// `@opentelemetry/*` may never be a package dependency: the adapter carries it
// as an optional peer, installed by the host that assembles SDK providers.
for (const pkg of PACKAGES) {
  const manifest = manifests.get(pkg);
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (name.startsWith('@opentelemetry/')) {
      failures.push(`packages/${pkg}/package.json: @opentelemetry dependency must be an optional peer (${name})`);
    }
  }
  for (const name of Object.keys(manifest.peerDependencies ?? {})) {
    if (name.startsWith('@opentelemetry/') && manifest.peerDependenciesMeta?.[name]?.optional !== true) {
      failures.push(`packages/${pkg}/package.json: peer ${name} must be optional`);
    }
  }
}

for (const pkg of PUBLIC_NOT_PRIVATE) {
  const manifest = JSON.parse(readFileSync(join(root, 'packages', pkg, 'package.json'), 'utf8'));
  if (manifest.private === true) {
    failures.push(`packages/${pkg}/package.json: must not be private`);
  }
  if (pkg === 'playground' || pkg === 'otel') {
    if (manifest.name !== `@agentix-e/operon-${pkg}`) {
      failures.push(`packages/${pkg}/package.json: package name must be @agentix-e/operon-${pkg}`);
    }
    if (Object.keys(manifest.bin ?? {}).length !== 0) {
      failures.push(`packages/${pkg}/package.json: a library package ships no bin`);
    }
    continue;
  }
  for (const [name, target] of Object.entries(manifest.bin ?? {})) {
    if (typeof target !== 'string' || target === '') failures.push(`packages/${pkg}/package.json: bin ${name} has no target`);
  }
  if (Object.keys(manifest.bin ?? {}).length === 0) {
    failures.push(`packages/${pkg}/package.json: missing worker/gateway bin`);
  }
}

const required = {
  specs: ['COMPONENTS', 'STRUCTURAL', 'RRSI', 'annealBudget', 'normalizeEdit', 'screenBeforeScore',
    'boundedRepair', 'ledgerYield', 'componentCredit', 'pruneSet', 'noiseFloor', 'allowedCost',
    'initialState', 'selectRound', 'proposerPlan', 'OAK_KERNEL_PORT',
    'STORAGE_METHODS', 'ASK_FIELDS', 'ASK_ERRORS', 'ASK_ANSWER_FIELDS', 'ASK_FREE_TEXT',
    'ACCESS_ITEM_KINDS', 'ACCESS_DISCLOSURE_KINDS', 'ACCESS_DENIAL_FIELDS', 'ACCESS_ERRORS',
    'ACCESS_DENIAL_SCHEMA', 'ACCESS_DENIAL_STAGES', 'ACCESS_WORKFLOW_KINDS',
    'AccessError', 'DenialLedger', 'digestOf', 'projectAccess', 'selectItem', 'visiblePrompt',
    'checkRequirements', 'buildDenialRecord', 'preplanAccess', 'verifyDenialChain',
    'denialSpan', 'denialSkillOptSignal', 'denialSkillLensVerdict', 'DENIAL_SPAN',
    'SKILL_OPT_SIGNAL', 'SKILL_LENS_VERDICT', 'DENIAL_FEEDBACK_DEFAULTS',
    'OTHER_VALUE', 'OTHER_ROW', 'freeTextProblem', 'presentationRows', 'presentationDigest', 'canonicalAskJson',
    'BEHAVIOR_FORBIDDEN_FIELDS', 'SKILL_GATE_ORDER',
    'JUDGE_AUDIT_GATE', 'SKILL_RELEASE_GATE_ORDER', 'JUDGE_ERRORS', 'NO_POSITION', 'SKILL_REVIEW_FILE',
    'SKILL_REVIEW_PROVIDER_CONTRACT', 'SKILL_REVIEW_EVENTS', 'SKILL_REVIEW_PROVIDER_ERRORS', 'SKILL_REVIEW_SKIP_REASONS',
    'MEMORY_PROVIDER_CONTRACT', 'MEMORY_SCHEMA_VERSIONS', 'MEMORY_ORIGINS',
    'MEMORY_PROVIDER_REQUIRED_METHODS', 'MEMORY_PROVIDER_OPTIONAL_METHODS', 'MEMORY_PROVIDER_FIELDS',
    'MEMORY_USABLE_STATES', 'MEMORY_ORIGIN_RANK', 'MEMORY_LIMITS', 'MEMORY_RESERVED_REQUEST_FIELDS',
    'MEMORY_ERRORS', 'MEMORY_TICKET_ERRORS', 'MEMORY_AGUI', 'MEMORY_SCHEMA_POLICY',
    'OAUTH_PROTECTED_RESOURCE_PATH', 'AUTH_CHALLENGE_ERRORS', 'AUTH_CHALLENGE_LIMITS', 'isScopeToken',
    'normalizeScopes', 'protectedResourceMetadataUrl', 'buildBearerChallenge',
    'normalizeProtectedResourceMetadata', 'createSessionMemoryBackend',
    'OBSERVABILITY_SCHEMA', 'OBSERVABILITY_LIMIT', 'OBSERVABILITY_PAGE_SCHEMA', 'OBSERVABILITY_EXPORT_SCHEMA',
    'OBSERVABILITY_QUERY_KEYS', 'OBSERVABILITY_PAGE_QUERY_KEYS', 'OBSERVABILITY_EXPORT_FORMATS',
    'OBSERVABILITY_PAGE_LIMIT_DEFAULT', 'OBSERVABILITY_PAGE_LIMIT_MAX', 'OBSERVABILITY_AUDIT_COLUMNS',
    'OBSERVABILITY_STATUSES', 'OBSERVABILITY_DECISIONS', 'OBSERVABILITY_METRIC_KEYS',
    'normalizeObservabilityQuery',
    'OBSERVABILITY_STREAM_SCHEMA', 'OBSERVABILITY_STREAM_EVENTS', 'OBSERVABILITY_STREAM_RESET_REASONS',
    'OBSERVABILITY_STREAM_RETRY_MS', 'OBSERVABILITY_STREAM_HEARTBEAT_MS',
    'OBSERVABILITY_STREAM_POLL_MS_DEFAULT', 'OBSERVABILITY_STREAM_POLL_MS_MAX',
    'MODEL_DESCRIPTOR_SCHEMA', 'MODEL_DESCRIPTOR_LIMITS', 'MODEL_RUNTIME_BROWSER_BACKENDS',
    'MODEL_NODE_EXECUTION_PROVIDERS', 'normalizeModelDescriptor'],
  oak: ['OAK_ERRORS', 'OAK_CONTRACT_VERSION', 'OakError', 'OAK_OPERATORS', 'OAK_TYPES', 'OAK_PROVIDER_CONTRACT',
    'OAK_ROUTES', 'AUDIT_DOMAIN', 'GENESIS_DIGEST', 'OAK_OPERATOR_SET',
    'canonicalJson', 'digestOf', 'sha256Hex', 'checkDL', 'assertSemantic', 'validateQuery', 'repairQuery',
    'runOperator', 'composeFunction', 'executeFunction', 'trialFunction', 'FunctionCatalog',
    'inspectRecord', 'buildGraphSnapshot', 'graphIndex', 'gateGraph', 'gateRows',
    'createEvaluator', 'reconcile', 'assertEvaluatorPinned', 'summarize',
    'compileKernel', 'verifyKernelDigest', 'mutateKernel', 'parseSigma', 'proposePatch', 'signApproval',
    'applyPatch', 'KernelLineage', 'planQuery', 'effectiveQuery', 'finalizeResult', 'naiveSelect',
    'executeKernel', 'kernelFromCorpus', 'AuditTrail', 'verifyTrail', 'buildBundle', 'verifyBundle',
    'spanForVerdict', 'projectMetrics', 'readModel', 'labelCardinality',
    'assertOakProvider', 'kernelView', 'createOakRouter', 'OAK_PORT_ERRORS', 'createOakPort', 'ONTOLOGY_KERNEL_DEFAULTS', 'ontologyKernel'],
  agent: ['createAgent', 'createWorker', 'isOakKernelPort', 'projectOakTools',
    'initialHarnessSearch', 'screenHarnessEdits', 'acceptHarnessRound', 'planHarnessRound',
    'planToDefinition', 'compileDraft', 'repairDefinition', 'resolveCapabilities',
    'interpretStep', 'runGates', 'commitBatch', 'parseVerdict', 'DecisionGuard', 'createAskEnvelope', 'answerAsk',
    'AskSession', 'presentationRows', 'presentationDigest', 'toEvents', 'foldAgUiEvents', 'applyJsonPatch', 'BehaviorLog', 'ReviewStore',
    'annotateAguiEvents', 'validateAguiEvents', 'AGUI_METADATA_LIMITS', 'AGUI_OFFICIAL_EVENT_TYPES',
    'createOutboxEntry', 'planOutbox', 'dispatchOutbox', 'OUTBOX_ERRORS',
    'createPreplanGate', 'AccessGateError', 'createMemoryRuntime', 'fromAnswer',
    'createReferenceMemoryProvider', 'MemoryError'],
  skills: [
    'evaluateGates',
    'assertSkillOakPort',
    'oakSkill',
    'runOakSkillStep',
    'SKILL_OAK_ERRORS',
    'SkillOakError',
    'SkillWiki',
    'AliasLedger',
    'buildIndex',
    'search',
    'ingest',
    'induceSkill',
    'hashCanonicalJson',
    'applyEdit',
    'refineSkill',
    'dueDistill',
    'refineSignal',
    'createSkillReview',
    'skillReviewFiles',
    'SkillReviewError',
    'SKILL_REVIEW_FILE',
    'SKILL_REVIEW_STATES',
    'SKILL_REVIEW_PROVIDER_CONTRACT',
    'SKILL_REVIEW_EVENTS',
    'SKILL_REVIEW_PROVIDER_ERRORS',
    'SKILL_REVIEW_SKIP_REASONS',
    'HitlHttpError',
    'A2A_SIGNATURE_ALGORITHMS',
    'signA2AAgentCard',
    'verifyA2AAgentCard',
    'jcsStringify',
    'jcsBytes',
    'API_SKILL_FACT_SCHEMA',
    'API_SKILL_EXECUTION_SCHEMA',
    'executeReleasedSkill',
    'executionIsCurrent',
    'resolveOperationAuth',
    'resolveOperationHeaders',
    'prepareOperationAuth',
    'oauth2CredentialId',
    'assertOperationCredentialHosts',
    'operationArgumentDigest',
    'ARGUMENT_DIGEST_PREFIX',
    'createOAuth2TokenSource',
    'OAUTH2_TOKEN_DEFAULTS',
    'OAUTH2_DPOP_DEFAULTS',
    'OAUTH2_DPOP_MAX_NONCE_RETRIES',
    'OAuth2DpopNonceChallenge',
    'createOAuth2DpopTokenFetcher',
    'OAUTH2_FENCE_DEFAULTS',
    'OAUTH2_FENCE_MAX_CLAIMS',
    'createFencedOAuth2TokenSource',
    'DPOP_RESOURCE_SCHEME',
    'DPOP_RESOURCE_DEFAULTS',
    'dpopResourceHeaders',
    'dpopResourceNonce',
    'dpopResourceChallenge',
    'reduceApiSkillFacts',
    'materializeApiSkillWhitelist',
    'HITL_HTTP_DEFAULTS',
    'createHitlHttpClient',
    'HITL_TASK_KINDS',
    'HITL_TASK_STATUSES',
    'HITL_HUB_DEFAULTS',
    'HITL_DECISION_RULES',
    'createHitlHub',
    'ACCESS_MAPPING_SCHEMA',
    'ACCESS_MAPPING_PURPOSE',
    'ACCESS_MAPPING_TASK_KIND',
    'ACCESS_MAPPING_EFFECTS',
    'requestMappingTask',
    'mappingAnswerValidator',
    'submitMappingAnswer',
    'ACCESS_DISCLOSURE_SCHEMA',
    'ACCESS_RELEASE_PURPOSE',
    'AccessDisclosureError',
    'normalizeAccessMapping',
    'buildAccessDisclosure',
    'assertAccessDisclosure',
    'validateDisclosureAnnotations',
    'requestAccessReleaseTask',
    'accessReleaseValidator',
    'denialSpanOf',
    'skillOptSignalFromDenials',
    'skillLensVerdictFromDenials',
    'ASK_DECISION_SCHEMA',
    'buildAskTask',
    'openAskTask',
    'askDecisionValidator',
    'askTaskView',
    'HITL_SERVER_DEFAULTS',
    'encodeHitlEvent',
    'createHitlHttpServer',
    'CONNECT_TRANSPORT_DEFAULTS',
    'createConnectTransport',
    'HTTP_TRANSPORT_DEFAULTS',
    'HTTP_TRANSPORT_METRICS_SCHEMA',
    'createHttpTransport',
    'API_SKILL_TOOL_CALL_SCHEMA',
    'REQUEST_GOVERNOR_SCHEMA', 'REQUEST_GOVERNOR_DEFAULTS', 'REQUEST_GOVERNOR_MAX_PENALTY',
    'createRequestGovernor', 'resolveRateLimiter',
    'API_SKILL_TOOL_TRANSPORT_DEFAULTS',
    'API_SKILL_TOOL_TRANSPORT_ERRORS',
    'createApiCallTransport',
    'TOOL_CALL_DEFAULTS',
    'TOOL_CHOICES',
    'normalizeOpenAITools',
    'createToolCallClient',
    'toolCallArgumentText',
    'catalogGrantImpact',
    'createApiSkillLifecycle',
    'API_SKILL_CHAT_SCHEMA',
    'CHAT_DEFAULTS',
    'createChatClient',
    'createChatPlanner',
    'extractJsonObject',
    'API_SKILL_PLANNER_MAX_REPAIR_ROUNDS',
    'API_SKILL_PLANNER_REPAIR_REMINDER',
    'SKILL_PREFERENCE_SCHEMA',
    'API_SKILL_STAFF_PROXY_SCHEMA',
    'API_SKILL_STAFF_PROXY_METRICS_SCHEMA',
    'STAFF_PROXY_RETRY_DEFAULTS',
    'createStaffProxy',
    'createStaffProxyClient',
    'createStaffProxyObservabilityPort',
    'STAFF_PROXY_RPC_SCHEMA',
    'STAFF_PROXY_RPC_DEFAULTS',
    'createStaffProxyRpcServer',
    'createStaffProxyRpcClient',
    'createSkillDelegateExecutor',
    'SKILL_DELEGATE_ERRORS',
    'SKILL_MANIFEST_SCHEMA', 'SKILL_MANIFEST_LIMITS', 'SKILL_MANIFEST_ERRORS', 'SkillManifestError',
    'fileDigest', 'buildSkillManifest', 'verifySkillManifestDigest', 'verifySkillManifestFiles',
    'RESOURCE2SKILL_STAGES', 'RESOURCE2SKILL_DEFAULTS', 'Resource2SkillError',
    'extractResourceEvidence', 'sampleKeyframes', 'evaluateResourceAcceptance', 'candidateDedupDigest',
    'SKILL_ACCEPT_GATES', 'buildResourceWikiPackage', 'createSkillDistillRegistry',
    'createDeterministicDistillProvider', 'createResource2Skill',
  ],
  browser: ['BrowserError', 'BROWSER_ERRORS', 'createBrowserAgentRuntime',
    'createBrowserMemoryProvider', 'createWebStorageStore', 'createGatewayDelegateTransport',
    'createHttpMemoryRemote',
    'MODEL_DOWNLOADER_DEFAULTS', 'ModelDownloadError', 'ModelProxyAuthError', 'ModelChecksumError',
    'ModelExtractError', 'createModelDownloader', 'createModelLoader', 'extractZipArchive',
    'safeArchiveEntryPath'],
  workflow: ['WorkflowError', 'WORKFLOW_ERRORS', 'validateDefinition', 'compileDefinition', 'collectCalls',
    'evaluate', 'evaluateArg', 'evaluationOrLiteral', 'initialState', 'stepOnce', 'runProgram',
    'createJournal', 'createRuntime', 'createLeaseRegistry', 'createWorker', 'createWorkflowClient',
    'createTriggers', 'TRIGGER_KINDS', 'projectRuns', 'toPosition', 'comparePositions', 'NO_POSITION',
    'ARAZZO_VERSION', 'ARAZZO_SCHEMA', 'ARAZZO_DEFAULTS', 'ARAZZO_PARAMETER_LOCATIONS', 'ARAZZO_ACTION_TYPES',
    'validateArazzo', 'compileArazzo', 'initialArazzoState', 'stepArazzo', 'runArazzo',
    'evaluateArazzoExpression', 'evaluateArazzoCriterion',
    'AUDIT_SCHEMA', 'AUDIT_DEFAULTS', 'AUDIT_REDACTED', 'AUDIT_SENSITIVE_KEYS', 'redactAuditValue',
    'createWorkflowAudit', 'exportWorkflowAudit', 'importWorkflowAudit',
    'HOST_STATE_SCHEMA', 'HOST_STATE_DEFAULTS', 'createHostStateStore',
    'stepOnceAsync', 'runProgramAsync',
    'OPENWORKFLOW_VERSION', 'OPENWORKFLOW_SCHEMA', 'INTEROP_DEFAULTS',
    'createOpenWorkflowTransport', 'bindArazzoWorkflow', 'runOpenWorkflow'],
  sandbox: ['SandboxError', 'SANDBOX_ERRORS', 'SANDBOX_TOOL_NAMES', 'SANDBOX_TOOL_ERRORS',
    'normalizeEnvBinding', 'resolveEnvBinding', 'buildEnvVars', 'assertExecutableInside',
    'ENV_SYSTEM_PATH_ENTRIES', 'ENV_BINDING_LAYOUTS', 'ENV_BINDING_VARS',
    'createContainerSandboxProvider', 'CONTAINER_PROVIDER_ID', 'CONTAINER_ENV_MOUNT', 'CONTAINER_WORKDIR',
    'TOOL_SERVICES_DEFAULTS', 'SANDBOX_TOOLKIT_DEFAULTS', 'toolConfigError', 'toolInputError',
    'isPlainRecord', 'assertOptionsObject', 'assertInputObject', 'positiveIntegerOption',
    'boundedStringOption', 'deepFreeze', 'retryDelayMs', 'createSandboxToolkit',
    'WEB_SEARCH_TOOL_NAME', 'WEB_SEARCH_ERRORS', 'WEB_SEARCH_DEFAULT_ENDPOINT', 'WEB_SEARCH_DEFAULTS',
    'WEB_SEARCH_RRF_K', 'WEB_SEARCH_READABILITY_MIN_CHARS', 'WEB_SEARCH_CITATION_EXCERPT_MAX_CHARS',
    'WEB_SEARCH_CAPABILITIES', 'resolveWebSearchCapabilities', 'createWebSearchTool',
    'API_CLIENT_TOOL_NAME', 'API_CLIENT_ERRORS', 'API_CLIENT_METHODS', 'API_CLIENT_DEFAULTS',
    'API_CALL_FORBIDDEN_REQUEST_HEADERS', 'createApiClientTool',
    'TOOL_GATEWAY_DEFAULTS', 'TOOL_GATEWAY_ERRORS', 'createToolGateway',
 'TIERS', 'assertTier', 'resolveAdmission', 'createProviderRegistry',
    'validateRunRequest', 'WHITELIST_SCHEMA_VERSION', 'emptyWhitelistState', 'digestState', 'validateWhitelistState',
    'createMemoryWhitelistStore', 'createFileWhitelistStore', 'normalizeHost', 'normalizeUrl', 'isPrivateHost',
    'isPrivateAddress', 'createEgressRule', 'createEgressPolicy', 'createEgressGuard', 'EGRESS_DECISIONS',
    'createApprovalAuthority', 'scriptedChannel',
    'queuedChannel', 'createSandboxGateway', 'createSandboxSession', 'runResultToJson',
    'ISOLATION_TIERS', 'ISOLATION_TO_PROVIDER_TIER', 'assertIsolationTier', 'providerTierForIsolation',
    'resolveIsolationAdmission', 'createSandboxPortGroup',
    'createSandboxHttpHandler', 'startSandboxHttpServer', 'SANDBOX_HTTP_DEFAULTS', 'SANDBOX_HTTP_ERRORS',
    'PERMIT_RECEIPT_SCHEMA', 'PERMIT_HOLDER_PROOF_SCHEMA', 'PERMIT_HOLDER_PROOF_DEFAULTS',
    'PERMIT_LEDGER_SCHEMA_VERSION', 'PERMIT_MAX_USES', 'PERMIT_REVOCATION_MODES', 'PERMIT_ERRORS',
    'generatePermitKeyPair', 'permitReceiptSigningInput', 'permitReceiptDigest', 'permitOperationKeyOf',
    'permitHolderProofSigningInput', 'createPermitSigner', 'createPermitHolderProofSigner',
    'createPermitVerifier', 'createPermitLedger',
    'createMemoryPermitLedgerStore', 'validatePermitLedgerState',
    'FILE_PERMIT_LEDGER_DEFAULTS', 'createFilePermitLedgerStore',
    'SPEND_LEDGER_SCHEMA_VERSION', 'SPEND_LEDGER_DEFAULTS', 'SPEND_REVOCATION_MODES',
    'SPEND_OPERATION_OUTCOMES', 'SPEND_OPERATION_STATES', 'FILE_SPEND_LEDGER_DEFAULTS',
    'validateSpendLedgerState', 'createMemorySpendLedgerStore', 'createFileSpendLedgerStore',
    'createSpendLedger',
    'PERMIT_BUDGET_SCHEMA_VERSION', 'validatePermitBudgetState', 'createMemoryPermitBudgetStore',
    'createFilePermitBudgetStore', 'createPermitBudgetGate',
    'CONSENSUS_SPEND_DEFAULTS', 'CONSENSUS_SPEND_MAX_ATTEMPTS', 'CONSENSUS_SPEND_ERRORS',
    'createConsensusSpendLedger',
    'TRANSPARENCY_LOG_SCHEMA_VERSION', 'TRANSPARENCY_LOG_DEFAULTS', 'TRANSPARENCY_LOG_MAX_ATTEMPTS',
    'TRANSPARENCY_LOG_ERRORS', 'transparencyLeafHash', 'transparencyCheckpointInput',
    'createTransparencySigner', 'createTransparencyVerifier', 'verifyTransparencyInclusion',
    'verifyTransparencyConsistency', 'createTransparencyLog',
    'TRANSPARENCY_WITNESS_SCHEMA_VERSION', 'TRANSPARENCY_WITNESS_DEFAULTS',
    'TRANSPARENCY_WITNESS_MAX_ATTEMPTS', 'TRANSPARENCY_WITNESS_ERRORS',
    'TRANSPARENCY_WITNESS_STATUS', 'transparencyNoteKeyId',
    'encodeTransparencyCheckpointNote', 'parseTransparencySignedNote',
    'createTransparencyNoteSigner', 'createTransparencyCosigner',
    'verifyTransparencyLogSignatures', 'verifyTransparencyNoteCosignatures',
    'verifyTransparencyCosignedCheckpoint', 'transparencyOriginHash',
    'createTransparencyWitness', 'startTransparencyWitnessServer',
    'createTransparencyGossipMonitor',
    'TRANSPARENCY_GOSSIP_DEFAULTS', 'TRANSPARENCY_GOSSIP_MAX_NOTE_BYTES',
    'TRANSPARENCY_GOSSIP_ERRORS', 'createTransparencyGossipClient',
    'TRANSPARENCY_MLDSA_SCHEMA_VERSION', 'TRANSPARENCY_MLDSA_SIGNATURE_TYPE',
    'TRANSPARENCY_MLDSA_LENGTHS', 'TRANSPARENCY_MLDSA_ERRORS',
    'encodeTransparencyMldsaCosignatureInput',
    'createTransparencyMldsaKeyPair', 'transparencyMldsaKeyId',
    'encodeTransparencyMldsaVKey', 'parseTransparencyMldsaVKey',
    'createTransparencyMldsaCosigner', 'createTransparencyMldsaNoteSigner',
    'verifyTransparencyMldsaCosignatures',
    'verifyTransparencyMldsaSubtreeCosignature', 'verifyTransparencyMldsaCosignatureLine',
    'TRANSPARENCY_SUBTREE_ERRORS', 'isTransparencySubtree',
    'verifyTransparencySubtreeConsistency',
    'TRANSPARENCY_POLICY_SCHEMA_VERSION', 'TRANSPARENCY_POLICY_LIMITS',
    'TRANSPARENCY_POLICY_ERRORS', 'encodeTransparencyVKey', 'parseTransparencyVKey',
    'parseTransparencyPolicy', 'formatTransparencyPolicy',
    'verifyTransparencyPolicyCheckpoint',
    'TRANSPARENCY_PROOF_SCHEMA', 'TRANSPARENCY_PROOF_LIMITS', 'TRANSPARENCY_PROOF_ERRORS',
    'encodeTransparencyProof', 'parseTransparencyProof', 'verifyTransparencyProof',
    'TRANSPARENCY_LIST_SCHEMA', 'TRANSPARENCY_LIST_LIMITS', 'TRANSPARENCY_LIST_ERRORS',
    'parseTransparencyList', 'formatTransparencyList', 'verifyTransparencyListCheckpoint',
    'TRANSPARENCY_MIRROR_SCHEMA_VERSION', 'TRANSPARENCY_MIRROR_DEFAULTS',
    'TRANSPARENCY_MIRROR_MAX_ATTEMPTS', 'TRANSPARENCY_MIRROR_LIMITS',
    'TRANSPARENCY_MIRROR_ERRORS', 'TRANSPARENCY_MIRROR_STATUS',
    'createTransparencyMirror', 'startTransparencyMirrorServer',
    'DPOP_PROOF_TYP', 'DPOP_PROOF_ALG', 'DPOP_PROOF_ALGS', 'DPOP_DEFAULTS', 'DPOP_ERRORS',
    'generateDpopKeyPair', 'dpopThumbprintOfPublicKey', 'dpopHtuOf',
    'createDpopProver', 'createDpopNonceIssuer', 'createDpopVerifier',
    'DPOP_SERVER_SCHEME', 'DPOP_SERVER_METADATA_KEY', 'DPOP_SERVER_DEFAULTS', 'DPOP_CHALLENGE_ERRORS',
    'dpopServerChallenge', 'dpopServerMetadata', 'createDpopResourceServer'],
  otel: ['createOtlpHttpExporter', 'parseTraceparent', 'formatTraceparent', 'createOtelResourceAttributes',
    'OTEL_ADAPTER_SCHEMA', 'OTEL_ADAPTER_VERSION', 'OTEL_SCOPE_NAME', 'encodeOtlpAttributes', 'spanToOtlp',
    'logToOtlp'],
  gateway: ['canonical', 'digestOf', 'ViewRegistry', 'VIEW_ERRORS', 'LinkageBus', 'BUS_ERRORS',
    'arbitrate', 'ARBITER_ERRORS', 'RENDER_CAPABILITIES', 'subjectFromSession', 'createActionPath',
    'createDispatcher', 'ACTION_ERRORS', 'redactHeaders', 'Gateway', 'foldEvents', 'STREAM_ERRORS',
    'GATEWAY_ROUTES', 'DRAFT_ERRORS', 'DRAFT_KEY_MAX', 'DRAFT_VALUE_MAX', 'GATEWAY_HTTP_DEFAULTS',
    'createGatewayServer', 'encodeFrame', 'encodeStream', 'encodeStreamUpdate',
    'createRemoteAgentDelegate', 'createPooledAgentDelegate', 'POOLED_DELEGATE_DEFAULTS',
    'SERVE_DEFAULTS', 'SERVE_SIGNALS', 'parseServeArgs', 'loadServeConfig', 'resolveServeOptions', 'startServe',
    'OBSERVABILITY_ROUTE', 'OBSERVABILITY_STREAM_ROUTE', 'OBSERVABILITY_ERRORS', 'isObservabilityPort',
    'isObservabilityStreamUpdate', 'isObservabilityWatch'],
  node: ['NodeError', 'NODE_ERRORS', 'StorageError', 'STORAGE_ERROR_CODES', 'STORAGE_ERRORS', 'STORAGE_METHODS',
    'canonical', 'hash', 'CAPABILITY_BITS', 'PROFILES', 'PROCESS_ROLES', 'BASE_BINS', 'isBit',
    'processesUnder', 'processCount', 'resolveCapabilities', 'capabilityEcho', 'assertEcho',
    'ambiguousBins', 'allBins', 'createNodeStorage', 'CLOCKS', 'SANDBOX_TIERS',
    'validateStoragePort', 'createAssembly',
    'NODE_HTTP_DEFAULTS', 'NODE_HTTP_ROUTES', 'NODE_MEMORY_PATHS', 'NODE_PROACTIVE_PATHS', 'createNodeServer',
    'NODE_PROACTIVE_DEFAULTS', 'NODE_PROACTIVE_KIND', 'NODE_PROACTIVE_SPOKEN_KIND', 'NODE_PROACTIVE_ERRORS',
    'nodeProactiveConsultInvalid', 'nodeProactiveSpokenInvalid', 'createNodeProactiveAuthority',
    'NODE_SESSION_PATHS', 'NODE_SESSION_DEFAULTS', 'nodeSessionTurnRequestInvalid',
    'nodeSessionRecallRequestInvalid', 'createNodeSessionHost',
    'createNodeMemoryHost', 'NODE_MEMORY_KINDS', 'nodeMemoryRecallRequestInvalid',
    'nodeMemoryProposeRequestInvalid', 'nodeMemoryTicketRequestInvalid',
    'createCortexMemoryBackend', 'CORTEX_MEMORY_DEFAULTS',
    'SERVE_DEFAULTS', 'SERVE_SIGNALS', 'parseServeArgs', 'loadServeConfig', 'resolveServeOptions',
    'loadTlsMaterial', 'startServe',
    'createVmCodeCheck', 'SKILL2SKILLS_IMPORT_STAGES', 'createSkill2Skills',
    'RESOURCE2SKILL_IMPORT_STAGES', 'createResource2SkillImport',
    'DISTILL_ADAPTER_DEFAULTS', 'DistillAdapterError', 'createOpenAICompatibleDistillProvider',
    'ModelStoreError', 'createFileModelCache', 'loadModelDescriptors', 'verifyModelCache', 'modelStoreSha256',
    'MODEL_PROXY_DEFAULTS', 'createModelProxy',
    'MODELS_CLI_DEFAULTS', 'parseModelsArguments', 'runModelsCommand',
    'NODE_SKILLS_PATHS', 'NODE_SKILLS_PLANE_DEFAULTS', 'NODE_SKILLS_ENV',
    'createNodeSkillsPlane', 'createNodeSkillsPlaneFromEnv',
    'PACKAGE_ADAPTERS', 'createEnvironmentStore', 'createEnvironmentResolver', 'computeEnvironmentKey'],
  cluster: ['ClusterError', 'CLUSTER_ERRORS', 'PROBLEM_STATUS', 'PROBLEM_CONTENT_TYPE', 'RETRYABLE_CODES',
    'problemOf', 'canonical', 'digestOf', 'ENVELOPE_KEYS', 'createEnvelope', 'isEnvelope', 'SCOPES',
    'SCOPE_CATALOG', 'readHeader', 'authenticate', 'authorize', 'readExpectedLsn', 'createIdempotencyStore',
    'CLUSTER_ROUTES', 'resolveRoute', 'splitTarget', 'parseCursor', 'resumeEvents', 'encodeSseFrame',
    'encodeSseEvents', 'FENCING_TOKEN_HEADER', 'parseClusterFencingToken', 'createClusterFence',
    'createCluster', 'createAccessControl', 'CLUSTER_HTTP_DEFAULTS', 'createClusterServer',
    'CLUSTER_MEMORY_DEFAULTS', 'CLUSTER_MEMORY_VISIBILITIES', 'createClusterMemoryPorts',
    'CLUSTER_CORTEX_DEFAULTS', 'createClusterCortexMemoryBackend',
    'createClusterDecisionLog', 'createClusterDecisionReplica', 'createClusterTransparencyPorts',
    'SERVE_DEFAULTS', 'SERVE_SIGNALS', 'parseServeArgs', 'loadServeConfig', 'resolveServeOptions', 'startServe'],
  federation: ['FederationError', 'FEDERATION_ERRORS', 'FEDERATION_DELEGATE_KIND', 'createFederationAgentDelegate',
    'federationDelegateRequestInvalid', 'canonical', 'hash', 'createReference',
    'verifyReference', 'decisionDigest', 'assertParity', 'createSite', 'SITE_ROLES', 'SITE_CONTRACT',
    'createSiteFence', 'createCausalClock', 'createFederation',
    'FEDERATION_HTTP_DEFAULTS', 'FEDERATION_HTTP_ROUTES', 'createFederationServer',
    'SERVE_DEFAULTS', 'SERVE_SIGNALS', 'parseServeArgs', 'loadServeConfig', 'resolveServeOptions',
    'loadTlsMaterial', 'startServe'],
  playground: ['PLAYGROUND_ERRORS', 'PlaygroundError', 'canonical', 'digest', 'ENVELOPE_KEYS',
    'FORBIDDEN_BODY_KEYS', 'HTTP_METHODS', 'SESSION_HEADER', 'normaliseBaseUrl', 'assertSessionHandle',
    'validateEnvelope', 'problemFrom', 'createTransport', 'SSE_CONTENT_TYPE', 'SseDecoder', 'decodeSseStream',
    'PATCH_OPS', 'applyPatch', 'AGUI_MODEL_KEYS', 'MESSAGE_ROLES_CLIENT_ONLY', 'createAguiModel',
    'applyAguiEvent', 'openInterrupts', 'createAnswer', 'STREAM_EVENTS', 'STREAM_ROUTES',
    'createSessionStream', 'VIEW_KINDS', 'WCAG_CONTRAST', 'ACTION_FIELDS', 'validateView', 'buildPlanTree',
    'buildCandidateLines',
    'buildViewModel', 'nextFocus', 'relativeLuminance', 'contrastRatio', 'meetsContrast',
    'SELECTION_ACTION', 'SELECTION_PATH', 'createSelectionClient', 'RENDER_NODE_KINDS', 'RENDER_TAGS',
    'RENDER_ATTRS', 'TREE_KEYS', 'MAX_DATA_DEPTH', 'buildRenderTree', 'visibleTreeNodes', 'moveTreeFocus',
    'typeAheadTreeFocus', 'PANEL_LIMIT', 'PANEL_KEYS', 'PANEL_ORDER', 'buildPanels', 'movePanelFocus', 'buildPanelBar', 'REVIEW_STATUSES', 'REVIEW_THREAD_STATUSES', 'REVIEW_FILE_STATUSES', 'REVIEW_DRAFT_MAX', 'REVIEW_PENDING_MAX', 'DRAFT_VERSION', 'REVIEW_DECISIONS', 'normalizeReview', 'buildReviewLayout', 'buildReviewTree', 'draftKey', 'replyDraftKey', 'threadDraftKey', 'pendingDraftKey', 'createReviewDrafts', 'DRAFT_SYNC_PATH', 'DRAFT_SYNC_KEY_MAX', 'DRAFT_SYNC_VALUE_MAX', 'createSyncedReviewDrafts', 'BUILD_PHASES', 'BUILD_ACTIONS',
    'actionsFor', 'createBuildEntry', 'LEARN_REFUSALS', 'supportLabel', 'judgeCandidate',
    'createLearnEntry', 'INGEST_KINDS', 'EXTRACTOR_STATUSES', 'GATE_REFUSALS', 'IMPORT_BENEFIT_BOUNDARY',
    'summarizeExtractors', 'createImportEntry', 'EDIT_OPS', 'EDIT_STEP_BOUND', 'DEFAULT_TRIALS',
    'SUPPRESS_AFTER', 'decideAcceptance', 'createImproveEntry',
    'OBSERVABILITY_SCHEMA', 'OBSERVABILITY_PATH', 'OBSERVABILITY_LIMIT', 'OBSERVABILITY_STATUSES',
    'OBSERVABILITY_DECISIONS', 'OBSERVABILITY_METRIC_KEYS', 'normalizeObservability',
    'OBSERVABILITY_PAGE_SCHEMA', 'OBSERVABILITY_EXPORT_SCHEMA', 'OBSERVABILITY_QUERY_KEYS',
    'OBSERVABILITY_EXPORT_FORMATS', 'OBSERVABILITY_PAGE_LIMIT_DEFAULT', 'OBSERVABILITY_PAGE_LIMIT_MAX',
    'OBSERVABILITY_AUDIT_COLUMNS', 'normalizeObservabilityQuery', 'normalizeObservabilityAuditPage',
    'normalizeObservabilityAuditExport', 'normalizeObservabilityAuditReset', 'normalizeObservabilityStreamEnd',
    'OBSERVABILITY_STREAM_SCHEMA', 'OBSERVABILITY_STREAM_EVENTS', 'OBSERVABILITY_STREAM_RESET_REASONS',
    'OBSERVABILITY_STREAM_RETRY_MS', 'OBSERVABILITY_STREAM_HEARTBEAT_MS',
    'OBSERVABILITY_STREAM_POLL_MS_DEFAULT', 'OBSERVABILITY_STREAM_POLL_MS_MAX',
    'buildObservabilityModel', 'buildObservabilityPanel', 'createObservabilityClient',
    'SESSION_ENTRY_PATHS', 'createSessionEntry'],
};
// RESTBench evaluation harnesses moved to benchmarks/restbench; none of these
// symbols may reappear on the product export surface.
const forbiddenProductExports = {
  skills: [
    'normalizeRestBenchPath', 'normalizeRestBenchSolution', 'isSubsequence', 'evaluateRestBench',
    'rankCatalogOperations', 'evaluateRestBenchRecall', 'RESTBENCH_BENCHMARK_SCHEMA',
    'scoreRestBenchTask', 'restBenchRecordsToTasks', 'summarizeRestBench', 'skillSolutionPaths',
    'bootstrapPairedDelta', 'API_SKILL_JUDGE_SCHEMA', 'JUDGE_VERDICTS', 'JUDGE_MODES',
    'buildJudgeMessages', 'parseJudgeVerdict', 'evaluateRestBenchWithJudge', 'JUDGE_PORT_VERSION',
    'JUDGE_PORT_VERDICTS', 'JUDGE_PORT_EVAL_SCHEMA', 'JUDGE_AUDIT_DEFAULTS',
    'JUDGE_CALIBRATION_SCHEMA', 'JudgeError', 'judgePortDigest', 'adoptJudgePort',
    'createHeuristicJudgePort', 'evaluateRestBenchWithJudgePort', 'wilsonUpper', 'auditJudgeEvaluation',
    'measureJudgeCalibration', 'API_SKILL_ANSWER_SCHEMA', 'ANSWER_DEFAULTS',
    'CATALOG_HTTP_EXECUTOR_DEFAULTS', 'RESTBENCH_ANSWER_PROMPT', 'createCatalogHttpExecutor',
    'runRestBenchAnswerEpisode', 'SKILL_TRANSFER_SCHEMA', 'evaluateSkillTransfer', 'RRF_K',
    'reciprocalRankFusion', 'rankCatalogOperationsHybrid', 'evaluateRestBenchHybridRecall',
  ],
};
const runtimeEntry = await import(pathToFileURL(join(root, 'packages', 'runtime', 'dist', 'index.js')).href);
for (const engine of ENGINES) {
  if (!(engine in runtimeEntry) || typeof runtimeEntry[engine] !== 'object') {
    failures.push(`packages/runtime: missing engine namespace ${engine}`);
  }
}
for (const [pkg, names] of Object.entries(forbiddenProductExports)) {
  const mod = runtimeEntry[pkg] ?? {};
  for (const name of names) {
    if (name in mod) failures.push(`packages/runtime.${pkg}: evaluation harness export must live in benchmarks/restbench (${name})`);
  }
}

for (const [pkg, names] of Object.entries(required)) {
  let mod;
  if (ENGINES.includes(pkg)) {
    mod = runtimeEntry[pkg] ?? {};
  } else {
    const manifest = manifests.get(pkg);
    const entry = manifest.exports?.['.']?.default ?? manifest.main;
    mod = await import(pathToFileURL(join(root, 'packages', pkg, entry)).href);
  }
  for (const name of names) {
    if (!(name in mod)) failures.push(`packages/runtime.${pkg}: missing export ${name}`);
  }
}
for (const name of ['createOperonRuntime', 'planToWorkflowDefinition', 'planToOpenWorkflowDocument']) {
  if (!(name in runtimeEntry)) failures.push(`packages/runtime: missing composition export ${name}`);
}
const runtimeEntryBrowser = await import(pathToFileURL(join(root, 'packages', 'runtime', 'dist', 'browser.js')).href);
for (const name of ['createOperonRuntime', 'planToWorkflowDefinition', 'planToOpenWorkflowDocument']) {
  if (name in runtimeEntryBrowser) failures.push(`packages/runtime/browser: composition entry must stay off the browser entry (${name})`);
}
for (const engine of ['oak', 'agent']) {
  if (!(engine in runtimeEntryBrowser) || typeof runtimeEntryBrowser[engine] !== 'object') {
    failures.push(`packages/runtime/browser: missing engine namespace ${engine}`);
  }
}
for (const engine of ['skills', 'workflow', 'sandbox', 'gateway']) {
  if (engine in runtimeEntryBrowser) {
    failures.push(`packages/runtime/browser: must not expose server engine ${engine}`);
  }
}

const oakHttp = await import(pathToFileURL(join(root, 'packages', 'runtime', 'dist', 'oak', 'http.js')).href);
for (const name of ['createOakServer', 'OAK_HTTP_DEFAULTS']) {
  if (!(name in oakHttp)) failures.push(`packages/runtime/oak/http: missing export ${name}`);
  if (!(name in runtimeEntry.oak)) failures.push(`packages/runtime.oak: missing server export ${name}`);
  if (name in runtimeEntryBrowser.oak) failures.push(`packages/runtime/browser.oak: ${name} must stay off the browser entry`);
}
if ('createOakProvider' in runtimeEntry.oak || 'createOakProvider' in runtimeEntryBrowser.oak) {
  failures.push('packages/runtime: createOakProvider must stay unexported (the provider is host-injected)');
}
const pageControl = await import(pathToFileURL(join(root, 'packages', 'browser', 'dist', 'page-control.js')).href);
for (const name of ['createBrowserRuntime', 'createCdpBrowserProvider', 'createWebDriverBrowserProvider',
  'launchBrowserProcess', 'launchWebDriverProcess']) {
  if (!(name in pageControl)) failures.push(`packages/browser/page-control: missing export ${name}`);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log('dependency boundaries and export surface OK');
