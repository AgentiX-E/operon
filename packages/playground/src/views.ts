// Views: descriptors in, accessible view models out.
//
// The gateway projects data and redacts it on the server; the client does not
// re-project and does not hold copy. What it produces here is a model that
// names every region, action and tree node by a derived message key, orders a
// plan tree for keyboard traversal, and can check the two WCAG contrast
// thresholds the plan commits to (4.5:1 body, 3:1 large text).

import { PLAYGROUND_VIEW_KINDS, SKILL_REVIEW_FILE } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from './errors.js';
import { isInteger, isNonEmptyString, isPlainObject, isUnknownArray } from './guards.js';
import { canonical } from './hash.js';
import { normalizeReview } from './review.js';
import { buildAskView } from './ask.js';
import type {
  CandidateModel, PlanTree, PlanTreeNode, PlaygroundViewKind, ValidatedView, ViewAction, ViewModel, ViewRegion,
} from './types.js';

export const VIEW_KINDS = PLAYGROUND_VIEW_KINDS;
export const WCAG_CONTRAST = Object.freeze({ body: 4.5, large: 3 });
export const ACTION_FIELDS = Object.freeze(['id', 'labelKey', 'requires'] as const);

function validateActions(actions: unknown): readonly ViewAction[] {
  if (actions === undefined) return [];
  if (!isUnknownArray(actions)) fail(PLAYGROUND_ERRORS.VIEW, 'view actions must be an array');
  return actions.map((action) => {
    if (!isPlainObject(action) || !isNonEmptyString(action.id) || !isNonEmptyString(action.labelKey)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'an action carries a non-empty id and labelKey');
    }
    if (action.requires !== undefined && !isNonEmptyString(action.requires)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'an action requirement is a non-empty string when present');
    }
    return Object.freeze({
      id: action.id,
      labelKey: action.labelKey,
      requires: isNonEmptyString(action.requires) ? action.requires : null,
    });
  });
}

/** Validate one view payload as delivered by the gateway or a snapshot endpoint. */
export function validateView(viewId: string, payload: unknown): ValidatedView {
  if (!isNonEmptyString(viewId)) fail(PLAYGROUND_ERRORS.VIEW, 'a view needs a viewId');
  if (!isPlainObject(payload)) fail(PLAYGROUND_ERRORS.VIEW, 'a view payload is an object', { viewId });
  const kind = payload.kind;
  if (typeof kind !== 'string' || !(VIEW_KINDS as readonly string[]).includes(kind)) {
    fail(PLAYGROUND_ERRORS.VIEW, `unknown view kind ${String(kind)}`, { viewId, kinds: [...VIEW_KINDS] });
  }
  const lsn = payload.lsn;
  if (!isInteger(lsn) || lsn < 0) fail(PLAYGROUND_ERRORS.VIEW, 'a view carries an lsn >= 0');
  if (!('data' in payload)) fail(PLAYGROUND_ERRORS.VIEW, 'a view carries data');
  const redacted = payload.redacted ?? [];
  if (!isUnknownArray(redacted) || redacted.some((field) => !isNonEmptyString(field))) {
    fail(PLAYGROUND_ERRORS.VIEW, 'redacted is an array of field names');
  }
  return Object.freeze({
    viewId,
    kind: kind as PlaygroundViewKind,
    lsn,
    data: payload.data,
    actions: Object.freeze(validateActions(payload.actions)),
    redacted: Object.freeze([...(redacted as string[])]),
  });
}

// The plan tree, ordered for keyboard traversal with roving tabindex, derives
// its hierarchy from step paths: the parent is the longest present prefix, so
// missing intermediate segments do not fabricate nodes. aria-posinset and
// aria-setsize are per sibling group, never per whole tree.

interface PlanStep {
  readonly path: string;
  readonly kind: string;
}

/** The plan tree, ordered for keyboard traversal with roving tabindex. */
export function buildPlanTree(data: unknown): PlanTree {
  if (!isPlainObject(data) || !isUnknownArray(data.steps)) fail(PLAYGROUND_ERRORS.VIEW, 'a plan view carries steps');
  const seen = new Set<string>();
  const steps: PlanStep[] = data.steps.map((step) => {
    if (!isPlainObject(step) || !isNonEmptyString(step.path) || !isNonEmptyString(step.kind)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a plan step carries a path and a kind');
    }
    const path = step.path;
    if (seen.has(path)) fail(PLAYGROUND_ERRORS.VIEW, 'plan step paths are unique', { path });
    seen.add(path);
    return { path, kind: step.kind };
  });
  const parentOf = new Map<string, string | null>();
  for (const step of steps) {
    const parts = step.path.split('/').filter((part) => part.length > 0);
    let parentId: string | null = null;
    for (let cut = parts.length - 1; cut >= 1; cut -= 1) {
      const candidate = parts.slice(0, cut).join('/');
      if (seen.has(candidate)) {
        parentId = candidate;
        break;
      }
    }
    parentOf.set(step.path, parentId);
  }
  const levels = new Map<string, number>();
  const levelOf = (id: string): number => {
    const known = levels.get(id);
    if (known !== undefined) return known;
    const parentId = parentOf.get(id) as string | null;
    const level = parentId === null ? 1 : levelOf(parentId) + 1;
    levels.set(id, level);
    return level;
  };
  const siblingCounts = new Map<string | null, number>();
  for (const step of steps) {
    const key = parentOf.get(step.path) as string | null;
    siblingCounts.set(key, (siblingCounts.get(key) ?? 0) + 1);
  }
  const siblingIndex = new Map<string | null, number>();
  const firstRootId = steps.find((step) => parentOf.get(step.path) === null)?.path ?? null;
  const nodes: PlanTreeNode[] = steps.map((step) => {
    const parentId = parentOf.get(step.path) as string | null;
    const posInSet = (siblingIndex.get(parentId) ?? 0) + 1;
    siblingIndex.set(parentId, posInSet);
    return Object.freeze({
      id: step.path,
      role: 'treeitem',
      level: levelOf(step.path),
      posInSet,
      setSize: siblingCounts.get(parentId) as number,
      parentId,
      labelKey: `plan.${step.kind}.label`,
      params: Object.freeze({ path: step.path, kind: step.kind }),
      tabIndex: step.path === firstRootId ? 0 : -1,
    });
  });
  return Object.freeze({ role: 'tree', nodes: Object.freeze(nodes) });
}

/** Candidate steps as pointer-addressable, canonical review lines. */
export function buildCandidateLines(data: unknown): CandidateModel {
  if (!isPlainObject(data) || !isUnknownArray(data.steps) || data.steps.length === 0) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a skill candidate carries a non-empty steps array');
  }
  const lines = data.steps.map((step, index) => {
    if (!isPlainObject(step)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a skill candidate step is an object', { index });
    }
    let content: string;
    try {
      content = canonical(step);
    } catch {
      content = fail(PLAYGROUND_ERRORS.VIEW, 'a skill candidate step is canonical JSON', { index });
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
export function buildViewModel(
  viewId: string,
  payload: unknown,
  options: { locale?: string; direction?: 'ltr' | 'rtl' } = {},
): ViewModel {
  const { locale = 'en', direction = 'ltr' } = options;
  const view = validateView(viewId, payload);
  if (!isNonEmptyString(locale)) fail(PLAYGROUND_ERRORS.VIEW, 'locale must be a non-empty string');
  if (direction !== 'ltr' && direction !== 'rtl') fail(PLAYGROUND_ERRORS.VIEW, 'direction is ltr or rtl');
  const regions: ViewRegion[] = [{ id: 'body', role: 'region', labelKey: `view.${view.kind}.body` }];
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
  const ask = view.kind === 'agent.ask' ? buildAskView(view.data) : null;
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
    ask,
  });
}

/** Move keyboard focus to the next focusable element, wrapping around. */
export function nextFocus(model: ViewModel, currentId: string | null = null): string | null {
  const focusables = [
    ...(model.tree ? model.tree.nodes.map((node) => node.id) : []),
    ...model.regions.flatMap((region) => (region.actions ?? []).map((action) => action.id)),
  ];
  if (focusables.length === 0) return null;
  if (currentId === null) return focusables[0]!;
  const at = focusables.indexOf(currentId);
  if (at === -1) return focusables[0]!;
  return focusables[(at + 1) % focusables.length]!;
}

function channels(hex: unknown): [number, number, number] {
  if (typeof hex !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a colour is a hex string', { hex: hex ?? null });
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(hex);
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  const parts = short ? [short[1]! + short[1]!, short[2]! + short[2]!, short[3]! + short[3]!] : long?.slice(1);
  if (!parts || parts[0] === undefined || parts[1] === undefined || parts[2] === undefined) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a colour is #rgb or #rrggbb', { hex });
  }
  return [
    Number.parseInt(parts[0], 16) / 255,
    Number.parseInt(parts[1], 16) / 255,
    Number.parseInt(parts[2], 16) / 255,
  ];
}

/** WCAG relative luminance of an sRGB hex colour. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [
    number, number, number,
  ];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two hex colours. */
export function contrastRatio(foreground: string, background: string): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  const [high, low] = a >= b ? [a, b] : [b, a];
  return (high + 0.05) / (low + 0.05);
}

/** The plan's two contrast thresholds: 4.5:1 for body text, 3:1 for large text. */
export function meetsContrast(foreground: string, background: string, options: { large?: boolean } = {}): boolean {
  const { large = false } = options;
  return contrastRatio(foreground, background) >= (large ? WCAG_CONTRAST.large : WCAG_CONTRAST.body);
}
