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
//               replyDraftKey, threadDraftKey, pendingDraftKey, createSyncedReviewDrafts,
//               REVIEW_DECISIONS, REVIEW_PENDING_MAX
//   Bus:        createSelectionClient, SELECTION_ACTION
//   Entries:    createBuildEntry, createLearnEntry, createImportEntry, createImproveEntry
//   Content:    canonical, digest

export { PLAYGROUND_ERRORS, PlaygroundError } from './errors.mjs';
export { canonical, digest } from './hash.mjs';
export {
  ENVELOPE_KEYS, FORBIDDEN_BODY_KEYS, HTTP_METHODS, SESSION_HEADER,
  normaliseBaseUrl, assertSessionHandle, validateEnvelope, problemFrom, createTransport,
} from './http.mjs';
export { SSE_CONTENT_TYPE, SseDecoder, decodeSseStream } from './sse.mjs';
export { PATCH_OPS, applyPatch } from './agui/patch.mjs';
export {
  AGUI_MODEL_KEYS, MESSAGE_ROLES_CLIENT_ONLY,
  createAguiModel, applyAguiEvent, openInterrupts, createAnswer,
} from './agui/model.mjs';
export { STREAM_EVENTS, STREAM_ROUTES, createSessionStream } from './stream.mjs';
export {
  VIEW_KINDS, WCAG_CONTRAST, ACTION_FIELDS,
  validateView, buildPlanTree, buildCandidateLines, buildViewModel, nextFocus, relativeLuminance, contrastRatio, meetsContrast,
} from './views.mjs';
export {
  RENDER_NODE_KINDS, RENDER_TAGS, RENDER_ATTRS, TREE_KEYS, MAX_DATA_DEPTH,
  buildRenderTree, visibleTreeNodes, moveTreeFocus, typeAheadTreeFocus,
} from './render.mjs';
export {
  PANEL_LIMIT, PANEL_KEYS, PANEL_ORDER, buildPanels, movePanelFocus, buildPanelBar,
} from './panels.mjs';
export {
  REVIEW_STATUSES, REVIEW_THREAD_STATUSES, REVIEW_FILE_STATUSES, REVIEW_DRAFT_MAX, REVIEW_PENDING_MAX,
  DRAFT_VERSION, REVIEW_DECISIONS, normalizeReview, buildReviewLayout, buildReviewTree, draftKey,
  replyDraftKey, threadDraftKey, pendingDraftKey, createReviewDrafts,
} from './review.mjs';
export {
  DRAFT_SYNC_PATH, DRAFT_SYNC_KEY_MAX, DRAFT_SYNC_VALUE_MAX, createSyncedReviewDrafts,
} from './draft-sync.mjs';
export { SELECTION_ACTION, SELECTION_PATH, createSelectionClient } from './bus.mjs';
export { BUILD_PHASES, BUILD_ACTIONS, actionsFor, createBuildEntry } from './entries/build.mjs';
export { LEARN_REFUSALS, supportLabel, judgeCandidate, createLearnEntry } from './entries/learn.mjs';
export {
  INGEST_KINDS, EXTRACTOR_STATUSES, GATE_REFUSALS, IMPORT_BENEFIT_BOUNDARY, summarizeExtractors, createImportEntry,
} from './entries/import.mjs';
export {
  EDIT_OPS, EDIT_STEP_BOUND, DEFAULT_TRIALS, SUPPRESS_AFTER,
  decideAcceptance, createImproveEntry,
} from './entries/improve.mjs';
