// Views: descriptors in, accessible view models out.
//
// The gateway projects data and redacts it on the server; the client does not
// re-project and does not hold copy. What it produces here is a model that
// names every region, action and tree node by a derived message key, orders a
// plan tree for keyboard traversal, and can check the two WCAG contrast
// thresholds the plan commits to (4.5:1 body, 3:1 large text).

import { PLAYGROUND_VIEW_KINDS, SKILL_REVIEW_FILE } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from './errors.mjs';
import { canonical } from './hash.mjs';
import { normalizeReview } from './review.mjs';

export const VIEW_KINDS = PLAYGROUND_VIEW_KINDS;
export const WCAG_CONTRAST = Object.freeze({ body: 4.5, large: 3 });
export const ACTION_FIELDS = Object.freeze(['id', 'labelKey', 'requires']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

function validateActions(actions) {
  if (actions === undefined) return [];
  if (!Array.isArray(actions)) fail(PLAYGROUND_ERRORS.VIEW, 'view actions must be an array');
  return actions.map((action) => {
    if (!isPlainObject(action) || !nonEmpty(action.id) || !nonEmpty(action.labelKey)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'an action carries a non-empty id and labelKey');
    }
    if (action.requires !== undefined && !nonEmpty(action.requires)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'an action requirement is a non-empty string when present');
    }
    return Object.freeze({ id: action.id, labelKey: action.labelKey, requires: action.requires ?? null });
  });
}

/** Validate one view payload as delivered by the gateway or a snapshot endpoint. */
export function validateView(viewId, payload) {
  if (!nonEmpty(viewId)) fail(PLAYGROUND_ERRORS.VIEW, 'a view needs a viewId');
  if (!isPlainObject(payload)) fail(PLAYGROUND_ERRORS.VIEW, 'a view payload is an object', { viewId });
  if (!VIEW_KINDS.includes(payload.kind)) {
    fail(PLAYGROUND_ERRORS.VIEW, `unknown view kind ${payload.kind}`, { viewId, kinds: [...VIEW_KINDS] });
  }
  if (!Number.isInteger(payload.lsn) || payload.lsn < 0) fail(PLAYGROUND_ERRORS.VIEW, 'a view carries an lsn >= 0');
  if (!('data' in payload)) fail(PLAYGROUND_ERRORS.VIEW, 'a view carries data');
  const redacted = payload.redacted ?? [];
  if (!Array.isArray(redacted) || redacted.some((field) => !nonEmpty(field))) {
    fail(PLAYGROUND_ERRORS.VIEW, 'redacted is an array of field names');
  }
  return Object.freeze({
    viewId,
    kind: payload.kind,
    lsn: payload.lsn,
    data: payload.data,
    actions: Object.freeze(validateActions(payload.actions)),
    redacted: Object.freeze([...redacted]),
  });
}

// The plan tree, ordered for keyboard traversal with roving tabindex, derives
// its hierarchy from step paths: the parent is the longest present prefix, so
// missing intermediate segments do not fabricate nodes. aria-posinset and
// aria-setsize are per sibling group, never per whole tree.

/** The plan tree, ordered for keyboard traversal with roving tabindex. */
export function buildPlanTree(data) {
  if (!isPlainObject(data) || !Array.isArray(data.steps)) fail(PLAYGROUND_ERRORS.VIEW, 'a plan view carries steps');
  const seen = new Set();
  const steps = data.steps.map((step) => {
    if (!isPlainObject(step) || !nonEmpty(step.path) || !nonEmpty(step.kind)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a plan step carries a path and a kind');
    }
    if (seen.has(step.path)) fail(PLAYGROUND_ERRORS.VIEW, 'plan step paths are unique', { path: step.path });
    seen.add(step.path);
    return step;
  });
  const parentOf = new Map();
  for (const step of steps) {
    const parts = step.path.split('/').filter((part) => part.length > 0);
    let parentId = null;
    for (let cut = parts.length - 1; cut >= 1; cut -= 1) {
      const candidate = parts.slice(0, cut).join('/');
      if (seen.has(candidate)) {
        parentId = candidate;
        break;
      }
    }
    parentOf.set(step.path, parentId);
  }
  const levels = new Map();
  const levelOf = (id) => {
    if (levels.has(id)) return levels.get(id);
    const parentId = parentOf.get(id);
    const level = parentId === null ? 1 : levelOf(parentId) + 1;
    levels.set(id, level);
    return level;
  };
  const siblingCounts = new Map();
  for (const step of steps) {
    const key = parentOf.get(step.path);
    siblingCounts.set(key, (siblingCounts.get(key) ?? 0) + 1);
  }
  const siblingIndex = new Map();
  const firstRootId = steps.find((step) => parentOf.get(step.path) === null)?.path ?? null;
  const nodes = steps.map((step) => {
    const parentId = parentOf.get(step.path);
    const posInSet = (siblingIndex.get(parentId) ?? 0) + 1;
    siblingIndex.set(parentId, posInSet);
    return Object.freeze({
      id: step.path,
      role: 'treeitem',
      level: levelOf(step.path),
      posInSet,
      setSize: siblingCounts.get(parentId),
      parentId,
      labelKey: `plan.${step.kind}.label`,
      params: Object.freeze({ path: step.path, kind: step.kind }),
      tabIndex: step.path === firstRootId ? 0 : -1,
    });
  });
  return Object.freeze({ role: 'tree', nodes: Object.freeze(nodes) });
}

/** Candidate steps as pointer-addressable, canonical review lines. */
export function buildCandidateLines(data) {
  if (!isPlainObject(data) || !Array.isArray(data.steps) || data.steps.length === 0) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a skill candidate carries a non-empty steps array');
  }
  const lines = data.steps.map((step, index) => {
    if (!isPlainObject(step)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a skill candidate step is an object', { index });
    }
    let content;
    try {
      content = canonical(step);
    } catch {
      fail(PLAYGROUND_ERRORS.VIEW, 'a skill candidate step is canonical JSON', { index });
    }
    return Object.freeze({ pointer: `/steps/${index}`, line: index + 1, content });
  });
  return Object.freeze({
    file: SKILL_REVIEW_FILE,
    count: lines.length,
    lines: Object.freeze(lines),
  });
}

/** Build the view model: regions with roles and derived label keys, no copy. */
export function buildViewModel(viewId, payload, { locale = 'en', direction = 'ltr' } = {}) {
  const view = validateView(viewId, payload);
  if (!nonEmpty(locale)) fail(PLAYGROUND_ERRORS.VIEW, 'locale must be a non-empty string');
  if (direction !== 'ltr' && direction !== 'rtl') fail(PLAYGROUND_ERRORS.VIEW, 'direction is ltr or rtl');
  const regions = [{ id: 'body', role: 'region', labelKey: `view.${view.kind}.body` }];
  if (view.actions.length > 0) {
    regions.push({
      id: 'actions',
      role: 'toolbar',
      labelKey: 'view.actions',
      actions: view.actions.map((action) => Object.freeze({ ...action, enabled: true })),
    });
  }
  if (view.redacted.length > 0) {
    regions.push({
      id: 'redaction',
      role: 'note',
      labelKey: 'view.redaction',
      params: Object.freeze({ fields: view.redacted }),
    });
  }
  const review = isPlainObject(view.data) && Object.prototype.hasOwnProperty.call(view.data, 'review')
    ? normalizeReview(view.data.review)
    : null;
  const candidate = view.kind === 'skill.candidate' ? buildCandidateLines(view.data) : null;
  return Object.freeze({
    viewId: view.viewId,
    kind: view.kind,
    lsn: view.lsn,
    data: view.data,
    locale,
    direction,
    titleKey: `view.${view.kind}.title`,
    regions: Object.freeze(regions.map((region) => Object.freeze(region))),
    tree: view.kind === 'agent.plan' ? buildPlanTree(view.data) : null,
    candidate,
    review,
  });
}

/** Move keyboard focus to the next focusable element, wrapping around. */
export function nextFocus(model, currentId = null) {
  const focusables = [
    ...(model.tree ? model.tree.nodes.map((node) => node.id) : []),
    ...model.regions.flatMap((region) => (region.actions ?? []).map((action) => action.id)),
  ];
  if (focusables.length === 0) return null;
  if (currentId === null) return focusables[0];
  const at = focusables.indexOf(currentId);
  if (at === -1) return focusables[0];
  return focusables[(at + 1) % focusables.length];
}

function channels(hex) {
  if (typeof hex !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a colour is a hex string', { hex: hex ?? null });
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(hex);
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  const parts = short ? [short[1] + short[1], short[2] + short[2], short[3] + short[3]] : long?.slice(1);
  if (!parts) fail(PLAYGROUND_ERRORS.VIEW, 'a colour is #rgb or #rrggbb', { hex });
  return parts.map((part) => Number.parseInt(part, 16) / 255);
}

/** WCAG relative luminance of an sRGB hex colour. */
export function relativeLuminance(hex) {
  const [r, g, b] = channels(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two hex colours. */
export function contrastRatio(foreground, background) {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  const [high, low] = a >= b ? [a, b] : [b, a];
  return (high + 0.05) / (low + 0.05);
}

/** The plan's two contrast thresholds: 4.5:1 for body text, 3:1 for large text. */
export function meetsContrast(foreground, background, { large = false } = {}) {
  return contrastRatio(foreground, background) >= (large ? WCAG_CONTRAST.large : WCAG_CONTRAST.body);
}
