// @agentix-e/operon-playground -- public export surface.
//
// A static, dependency-free client for the four product entries:
//
//   Transport:  createTransport, validateEnvelope, problemFrom, ENVELOPE_KEYS
//   SSE:        SseDecoder, decodeSseStream
//   AG-UI:      createAguiModel, applyAguiEvent, createAnswer, openInterrupts, applyPatch
//   Stream:     createSessionStream, STREAM_EVENTS, STREAM_ROUTES
//   Views:      validateView, buildViewModel, buildPlanTree, buildCandidateLines, nextFocus, contrastRatio, meetsContrast
//   Render:     buildRenderTree, moveTreeFocus, RENDER_TAGS, RENDER_ATTRS
//   Panels:     buildPanels, movePanelFocus, buildPanelBar, PANEL_LIMIT, PANEL_KEYS, PANEL_ORDER
//   Review:     normalizeReview, buildReviewLayout, buildReviewTree, createReviewDrafts, draftKey,
//               replyDraftKey, threadDraftKey, pendingDraftKey, noteDraftKey, createSyncedReviewDrafts,
//               REVIEW_DECISIONS, REVIEW_PENDING_MAX
//   Bus:        createSelectionClient, SELECTION_ACTION
//   Ask:        buildAskPanel, validateAskAnswer, buildAskTree, buildAskView, createAskAnswer, buildAskViewTree
//   Entries:    createBuildEntry, createLearnEntry, createImportEntry, createImproveEntry,
//               createAuditEntry, AUDIT_TRACE_STATUSES, createTaskRunEntry, TASK_RUN_STATUSES,
//               createSessionEntry, SESSION_ENTRY_PATHS
//   Observability: normalizeObservability, buildObservabilityModel, buildObservabilityPanel,
//               createObservabilityClient, normalizeObservabilityAuditPage, normalizeObservabilityAuditExport
//   Content:    canonical, digest

export { PLAYGROUND_ERRORS, PlaygroundError } from './errors.js';
export type { PlaygroundErrorCode } from './errors.js';
export { canonical, digest } from './hash.js';
export {
  ENVELOPE_KEYS, FORBIDDEN_BODY_KEYS, HTTP_METHODS, SESSION_HEADER,
  normaliseBaseUrl, assertSessionHandle, validateEnvelope, problemFrom, createTransport,
} from './http.js';
export { SSE_CONTENT_TYPE, SseDecoder, decodeSseStream } from './sse.js';
export { PATCH_OPS, applyPatch } from './agui/patch.js';
export {
  AGUI_MODEL_KEYS, MESSAGE_ROLES_CLIENT_ONLY,
  createAguiModel, applyAguiEvent, openInterrupts, createAnswer,
} from './agui/model.js';
export { STREAM_EVENTS, STREAM_ROUTES, createSessionStream } from './stream.js';
export {
  VIEW_KINDS, WCAG_CONTRAST, ACTION_FIELDS,
  validateView, buildPlanTree, buildCandidateLines, buildViewModel, nextFocus, relativeLuminance, contrastRatio, meetsContrast,
} from './views.js';
export {
  RENDER_NODE_KINDS, RENDER_TAGS, RENDER_ATTRS, TREE_KEYS, MAX_DATA_DEPTH,
  buildRenderTree, visibleTreeNodes, moveTreeFocus, typeAheadTreeFocus,
} from './render.js';
export {
  PANEL_LIMIT, PANEL_KEYS, PANEL_ORDER, buildPanels, movePanelFocus, buildPanelBar,
} from './panels.js';
export {
  buildAskPanel, validateAskAnswer, buildAskTree, buildAskView, createAskAnswer, buildAskViewTree,
} from './ask.js';
export type { AskPanel, AskPanelRow, AskAnswerCheck, AskTreeOptions, AskAnswerSubmission } from './ask.js';

export {
  REVIEW_STATUSES, REVIEW_THREAD_STATUSES, REVIEW_FILE_STATUSES, REVIEW_DRAFT_MAX, REVIEW_PENDING_MAX,
  DRAFT_VERSION, REVIEW_DECISIONS, normalizeReview, buildReviewLayout, buildReviewTree, draftKey,
  replyDraftKey, threadDraftKey, pendingDraftKey, noteDraftKey, createReviewDrafts,
} from './review.js';
export {
  DRAFT_SYNC_PATH, DRAFT_SYNC_KEY_MAX, DRAFT_SYNC_VALUE_MAX, createSyncedReviewDrafts,
} from './draft-sync.js';
export { SELECTION_ACTION, SELECTION_PATH, createSelectionClient } from './bus.js';
export { BUILD_PHASES, BUILD_ACTIONS, actionsFor, createBuildEntry } from './entries/build.js';
export { AUDIT_TRACE_STATUSES, createAuditEntry } from './entries/audit.js';
export { TASK_RUN_STATUSES, createTaskRunEntry } from './entries/task-run.js';
export { SESSION_ENTRY_PATHS, createSessionEntry } from './entries/session.js';
export { LEARN_REFUSALS, supportLabel, judgeCandidate, createLearnEntry } from './entries/learn.js';
export {
  INGEST_KINDS, EXTRACTOR_STATUSES, GATE_REFUSALS, IMPORT_BENEFIT_BOUNDARY, summarizeExtractors, createImportEntry,
} from './entries/import.js';
export {
  EDIT_OPS, EDIT_STEP_BOUND, DEFAULT_TRIALS, SUPPRESS_AFTER,
  decideAcceptance, createImproveEntry,
} from './entries/improve.js';

export {
  OBSERVABILITY_SCHEMA, OBSERVABILITY_PATH, OBSERVABILITY_LIMIT, OBSERVABILITY_STATUSES,
  OBSERVABILITY_DECISIONS, OBSERVABILITY_METRIC_KEYS,
  OBSERVABILITY_PAGE_SCHEMA, OBSERVABILITY_EXPORT_SCHEMA, OBSERVABILITY_EXPORT_FORMATS,
  OBSERVABILITY_QUERY_KEYS, OBSERVABILITY_PAGE_LIMIT_DEFAULT, OBSERVABILITY_PAGE_LIMIT_MAX,
  OBSERVABILITY_AUDIT_COLUMNS, normalizeObservabilityQuery,
  OBSERVABILITY_STREAM_SCHEMA, OBSERVABILITY_STREAM_EVENTS, OBSERVABILITY_STREAM_RESET_REASONS,
  OBSERVABILITY_STREAM_RETRY_MS, OBSERVABILITY_STREAM_HEARTBEAT_MS,
  OBSERVABILITY_STREAM_POLL_MS_DEFAULT, OBSERVABILITY_STREAM_POLL_MS_MAX,
  normalizeObservability, buildObservabilityModel, buildObservabilityPanel, createObservabilityClient,
  normalizeObservabilityAuditPage, normalizeObservabilityAuditExport,
  normalizeObservabilityAuditReset, normalizeObservabilityStreamEnd,
} from './observability.js';

export type * from './types.js';
