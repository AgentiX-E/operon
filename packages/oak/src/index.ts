// Compiled semantic kernel: content-addressed frozen kernels over a typed
// semantic schema, nine pure operators, composed typed functions, an evidence
// graph snapshot, signed generation patches, a hash-chained audit trail, a
// bounded read model and a transport-free provider seam any host can inject.

export { OAK_ERRORS, OAK_CONTRACT_VERSION, OakError, fail } from './errors.js';
export {
  codePointCompare, canonicalJson, sha256Hex, digestOf, deepFreeze, stableSortBy,
} from './canonical.js';
export {
  XSD, NUMERIC_XSD, QUERY_ALIASES, checkDL, assertSemantic, classIndex, propertyVisibleOn,
  isNumericProperty, isBooleanProperty, validateQuery, repairQuery, projectOntologyDocument,
  projectToOws, schemaDigest,
} from './schema.js';
export type {
  OakClassDef, OakPropertyDef, OakRestrictionDef, OakSchema, OakDiagnostic, OakDlResult,
  OakQueryFilter, OakRelatedJoin, OakQuery, OakRepairChange, OakQueryCheck, OakRepairResult,
  OakOntologyDocument, OakOwsProjection, OakSchemaIndex,
} from './schema.js';
export {
  OAK_OPERATORS, runOperator, operatorContext, assertKnownOperator,
} from './operators.js';
export type {
  OakOperatorName, OakOperatorContext, OakOperatorResult,
} from './operators.js';
export {
  OAK_TYPES, OPERATOR_SIGNATURES, checkDsl, composeFunction, executeFunction, trialFunction,
  FunctionCatalog,
} from './functions.js';
export type {
  OakFunctionStep, OakFunctionSpec, OakComposeInput, OakTraceStep, OakExecution,
  OakTrialTarget, OakTrialOptions, OakTrialVerdict, OakExecuteOptions,
} from './functions.js';
export {
  inspectRecord, buildGraphSnapshot, graphIndex, entityKey, gateGraph, gateRows,
  filterRowsByGate, assertGraphGate,
} from './graph.js';
export type {
  OakRecord, OakDeriveRule, OakGraphEntity, OakGraphEdge, OakGraphSnapshot, OakGraphIndex,
  OakGateVerdict, OakRow, OakGraphBuildInput,
} from './graph.js';
export {
  EVALUATOR_RULES, createEvaluator, reconcile, assertEvaluatorPinned, summarize,
} from './evaluator.js';
export type {
  OakScorableVerdict, OakScore, OakEvaluator, OakScoredRow, OakEvaluatorSummary,
} from './evaluator.js';
export {
  OAK_MAX_ROUNDS, OAK_SAMPLE_FRACTION, compileKernel, verifyKernelDigest, mutateKernel,
  parseSigma, proposePatch, signApproval, applyPatch, KernelLineage, planQuery, effectiveQuery,
  finalizeResult, naiveSelect, executeKernel, kernelFromCorpus,
} from './kernel.js';
export type {
  OakQueryPatch, OakPolicy, OakPolicyResolved, OakEvaluatorRecord, OakKernel, OakCompileInput,
  OakSigma, OakPatch, OakApprovalRecord, OakPatchRecord, OakAnchor, OakFinalizerResult, OakVerdict,
} from './kernel.js';
export {
  AUDIT_DOMAIN, GENESIS_DIGEST, AUDIT_OPERATIONS, AUDIT_RESULTS, AUDIT_SEVERITIES,
  chainPreimage, chainDigest, sealEntry, verifyTrail, AuditTrail, buildBundle, verifyBundle,
} from './audit.js';
export type {
  OakAuditSeal, OakAuditEntry, OakAuditEvent, OakAuditInput, OakTrailFailure, OakTrailVerdict,
  OakAuditAnchor, OakBundleKernel, OakBundleVerdict, OakBundle, OakBundleInput,
} from './audit.js';
export {
  OAK_OPERATOR_SET, spanForVerdict, projectMetrics, readModel, labelCardinality,
} from './observe.js';
export type {
  OakSpanEvent, OakSpan, OakMetrics, OakReadModel, OakLineageLike, OakTrailLike,
} from './observe.js';
export {
  OAK_PROVIDER_CONTRACT, assertOakProvider, kernelView, createOakProvider,
} from './provider.js';
export type {
  OakCompileRequest, OakCompiledSummary, OakKernelView, OakLineageView, OakAuditHead,
  OakPatchProposeOptions, OakPatchApproveInput, OakPatchApprovalSummary, OakKernelProvider,
  OakProviderOptions,
} from './provider.js';
export { OAK_ROUTES, createOakRouter } from './router.js';
export type { OakRequest, OakResponse, OakRouter, OakRouterOptions } from './router.js';
export { OAK_HTTP_DEFAULTS, createOakServer } from './http.js';
export type {
  OakBoundAddress, OakTlsMaterial, OakHttpServerOptions, OakHttpServer,
} from './http.js';
