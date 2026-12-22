// Render: a client view model becomes a data-only render tree.
//
// The Playground does not build HTML strings and does not interpret a UI DSL
// produced by a model. The gateway projects and redacts on the server; this
// module turns the derived view model into element and text nodes:
//
//   - every text value is a text node, never markup;
//   - every attribute comes from the closed RENDER_ATTRS allowlist;
//   - every label is looked up by the model's derived key in a host catalog
//     (a missing entry falls back to the key, so a partial catalog still
//     renders; a present entry must be a non-empty string);
//   - the plan tree keeps the model's roving tabindex and the ARIA set/level
//     attributes of the WAI-ARIA tree view pattern as a flat tree: every
//     visible treeitem is a direct child of the role="tree" list, its depth
//     comes from aria-level, parents carry aria-expanded (leaves never do),
//     and closed branches drop their descendants so assistive technology
//     cannot reach them. Nesting a group inside a treeitem would fold the
//     children's text into the parent's visible label and trip the WCAG 2.5.3
//     label-in-name rule even though the parent's aria-label is exact;
//   - visibleTreeNodes flattens the open branches in depth-first order,
//     moveTreeFocus applies the tree movement keys (including Left/Right) over
//     that visible set, and typeAheadTreeFocus matches visible label prefixes.
//
// A host binds this tree to a DOM (the example shell does so with
// createElement + textContent + setAttribute). Nothing here touches a DOM.

import { SKILL_REVIEW_FILE } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from './errors.js';
import { isInteger, isNonEmptyString, isPlainObject, isUnknownArray } from './guards.js';
import type { Dict } from './guards.js';
import { buildReviewLayout, buildReviewTree } from './review.js';
import type {
  CandidateModel, PlanTree, PlanTreeNode, RenderElement, RenderNode, RenderOptions, RenderText, ReviewLayoutOptions,
  TreeOptions, TypeAheadOptions, ViewAction, ViewModel, ViewRegion,
} from './types.js';

export const RENDER_NODE_KINDS = Object.freeze(['element', 'text'] as const);
export const RENDER_TAGS = Object.freeze([
  'section', 'nav', 'main', 'aside', 'header', 'h1', 'h2', 'div', 'p',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'textarea', 'button', 'span',
] as const);
export const RENDER_ATTRS = Object.freeze([
  'aria-controls', 'aria-current', 'aria-expanded', 'aria-label', 'aria-level', 'aria-posinset',
  'aria-selected', 'aria-setsize', 'colspan', 'data-action-id', 'data-candidate-line', 'data-candidate-step',
  'data-candidate-threads', 'data-lsn', 'data-panel-tab', 'data-region-id',
  'data-requires', 'data-review-comment', 'data-review-comment-file', 'data-review-composer',
  'data-review-decide', 'data-review-draft', 'data-review-file', 'data-review-open-count',
  'data-review-panel', 'data-review-pending', 'data-review-pending-add', 'data-review-pending-count',
  'data-review-pending-file', 'data-review-pending-item', 'data-review-pending-remove',
  'data-review-pending-submit', 'data-review-reply', 'data-review-reply-send', 'data-review-resolve',
  'data-review-send', 'data-review-status', 'data-review-thread-cancel', 'data-review-thread-draft',
  'data-review-thread-send',
  'data-step-id', 'data-thread-id', 'data-thread-status', 'data-view-id', 'data-view-kind',
  'dir', 'disabled', 'id', 'lang', 'role', 'scope', 'tabindex', 'type',
] as const);
export const TREE_KEYS = Object.freeze([
  'ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowLeft', 'ArrowRight',
] as const);
export const MAX_DATA_DEPTH = 32;

const REGION_ROLES = Object.freeze(['region', 'toolbar', 'note'] as const);

const isRecord = (value: unknown): value is Dict => isPlainObject(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function element(tag: string, attrs: Record<string, string>, children: readonly RenderNode[]): RenderElement {
  return Object.freeze({
    kind: 'element',
    tag,
    attrs: Object.freeze(attrs),
    children: Object.freeze(children),
  });
}

function text(value: string): RenderText {
  return Object.freeze({ kind: 'text', text: value });
}

function labelOf(labels: Record<string, unknown>, key: string): string {
  if (!Object.prototype.hasOwnProperty.call(labels, key)) return key;
  const value = labels[key];
  if (!isNonEmptyString(value)) {
    fail(PLAYGROUND_ERRORS.VIEW, `label ${key} must be a non-empty string in the catalog`, { key });
  }
  return value;
}

function assertModel(model: unknown): asserts model is ViewModel {
  if (!isPlainObject(model)) fail(PLAYGROUND_ERRORS.VIEW, 'a render tree needs a view model');
  if (!isNonEmptyString(model.viewId)) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries a viewId');
  if (!isNonEmptyString(model.titleKey)) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries a titleKey');
  if (!isNonEmptyString(model.kind)) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries a kind');
  if (!isNonEmptyString(model.locale)) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries a locale');
  if (model.direction !== 'ltr' && model.direction !== 'rtl') {
    fail(PLAYGROUND_ERRORS.VIEW, 'a view model direction is ltr or rtl');
  }
  if (!isInteger(model.lsn) || model.lsn < 0) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries an lsn >= 0');
  if (!isUnknownArray(model.regions)) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries regions');
}

function assertRegion(region: unknown): asserts region is ViewRegion {
  if (!isPlainObject(region) || !isNonEmptyString(region.id) || !isNonEmptyString(region.labelKey)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a region carries an id and a labelKey');
  }
  if (typeof region.role !== 'string' || !(REGION_ROLES as readonly string[]).includes(region.role)) {
    fail(PLAYGROUND_ERRORS.VIEW, `unknown region role ${String(region.role)}`, { roles: [...REGION_ROLES] });
  }
}

function assertAction(action: unknown): asserts action is ViewAction {
  if (!isPlainObject(action) || !isNonEmptyString(action.id) || !isNonEmptyString(action.labelKey)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'an action carries an id and a labelKey');
  }
  if (action.requires !== undefined && action.requires !== null && !isNonEmptyString(action.requires)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'an action requirement is a non-empty string when present');
  }
}

function assertTreeNode(node: unknown): asserts node is PlanTreeNode {
  if (!isPlainObject(node) || !isNonEmptyString(node.id) || !isNonEmptyString(node.labelKey)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a tree node carries an id and a labelKey');
  }
  const record = node as unknown as Dict;
  for (const field of ['level', 'posInSet', 'setSize']) {
    const value = record[field];
    if (!isInteger(value) || value < 1) {
      fail(PLAYGROUND_ERRORS.VIEW, `a tree node carries an integer ${field} >= 1`);
    }
  }
  if (node.parentId !== undefined && node.parentId !== null && !isNonEmptyString(node.parentId)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a tree node parent is a non-empty id or null', { id: node.id });
  }
}

interface TreeIndex {
  readonly nodes: readonly PlanTreeNode[];
  readonly byId: Map<string, PlanTreeNode>;
  readonly children: Map<string, PlanTreeNode[]>;
  readonly roots: PlanTreeNode[];
}

function indexTree(nodes: readonly unknown[]): TreeIndex {
  const byId = new Map<string, PlanTreeNode>();
  const checked: PlanTreeNode[] = [];
  for (const node of nodes) {
    assertTreeNode(node);
    if (byId.has(node.id)) fail(PLAYGROUND_ERRORS.VIEW, 'tree node ids are unique', { id: node.id });
    byId.set(node.id, node);
    checked.push(node);
  }
  const children = new Map<string, PlanTreeNode[]>();
  const roots: PlanTreeNode[] = [];
  for (const node of checked) {
    const parentId = node.parentId ?? null;
    if (parentId === null) {
      roots.push(node);
      continue;
    }
    if (!byId.has(parentId)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a tree node parent exists in the same tree', { id: node.id, parentId });
    }
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId)!.push(node);
  }
  for (const node of checked) {
    const seen = new Set<string>();
    let current: PlanTreeNode | null = node;
    while (current) {
      if (seen.has(current.id)) fail(PLAYGROUND_ERRORS.VIEW, 'tree node parent links are acyclic', { id: node.id });
      seen.add(current.id);
      const parentId: string | null = current.parentId ?? null;
      current = parentId === null ? null : byId.get(parentId)!;
    }
  }
  return { nodes: checked, byId, children, roots };
}

function readTree(model: unknown): TreeIndex | null {
  if (!isPlainObject(model) || !isPlainObject(model.tree) || !isUnknownArray(model.tree.nodes)) return null;
  return indexTree(model.tree.nodes);
}

function readCollapsed(collapsed: unknown): Set<string> {
  if (collapsed === undefined || collapsed === null) return new Set();
  if (!isUnknownArray(collapsed) || collapsed.some((id) => !isNonEmptyString(id))) {
    fail(PLAYGROUND_ERRORS.VIEW, 'collapsed is an array of tree node ids');
  }
  return new Set(collapsed as string[]);
}

function visibleNodes(index: TreeIndex, collapsedSet: Set<string>): PlanTreeNode[] {
  const out: PlanTreeNode[] = [];
  const stack = [...index.roots].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    out.push(node);
    if (collapsedSet.has(node.id)) continue;
    const kids = index.children.get(node.id) ?? [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]!);
  }
  return out;
}

function resolveTreeFocus(index: TreeIndex, collapsedSet: Set<string>, focusId: unknown): string | null {
  const visible = visibleNodes(index, collapsedSet);
  if (visible.length === 0) return null;
  if (isNonEmptyString(focusId) && visible.some((node) => node.id === focusId)) return focusId;
  const preferred = visible.find((node) => node.tabIndex === 0);
  return preferred ? preferred.id : visible[0]!.id;
}

function buildDataNode(value: unknown, seen: Set<object>, depth: number): RenderNode {
  if (depth > MAX_DATA_DEPTH) {
    fail(PLAYGROUND_ERRORS.VIEW, 'view data nests deeper than the renderer follows', { maxDepth: MAX_DATA_DEPTH });
  }
  if (value === null) return text('null');
  const type = typeof value;
  if (type === 'string') return text(value as string);
  if (type === 'number') {
    if (!Number.isFinite(value)) fail(PLAYGROUND_ERRORS.VIEW, 'view data carries a non-finite number');
    return text(String(value));
  }
  if (type === 'boolean') return text(String(value));
  if (type !== 'object') {
    fail(PLAYGROUND_ERRORS.VIEW, `view data carries an unsupported ${type} value`);
  }
  const objectValue = value as object;
  if (seen.has(objectValue)) fail(PLAYGROUND_ERRORS.VIEW, 'view data contains a cycle');
  seen.add(objectValue);
  let node: RenderElement;
  if (isUnknownArray(value)) {
    node = element(
      'ol',
      {},
      value.map((item) => element('li', {}, [buildDataNode(item, seen, depth + 1)])),
    );
  } else if (isRecord(value)) {
    const children: RenderNode[] = [];
    for (const key of Object.keys(value)) {
      children.push(element('dt', {}, [text(key)]));
      children.push(element('dd', {}, [buildDataNode(value[key], seen, depth + 1)]));
    }
    node = element('dl', {}, children);
  } else {
    fail(PLAYGROUND_ERRORS.VIEW, 'view data carries a non-plain object');
  }
  // Shared references are data, not cycles: forget the path once it is closed.
  seen.delete(objectValue);
  return node;
}

function buildTreeElement(
  tree: PlanTree,
  labels: Record<string, unknown>,
  focusId: unknown,
  collapsedSet: Set<string>,
  treeLabel: string,
): RenderElement {
  const index = indexTree(tree.nodes);
  const active = resolveTreeFocus(index, collapsedSet, focusId);
  const items: RenderNode[] = [];
  const renderNode = (node: PlanTreeNode): void => {
    const kidNodes = index.children.get(node.id) ?? [];
    const isParent = kidNodes.length > 0;
    const closed = isParent && collapsedSet.has(node.id);
    const label = labelOf(labels, node.labelKey);
    const attrs: Record<string, string> = {
      role: 'treeitem',
      'aria-level': String(node.level),
      'aria-posinset': String(node.posInSet),
      'aria-setsize': String(node.setSize),
      'aria-label': label,
      tabindex: String(node.id === active ? 0 : -1),
      'data-step-id': node.id,
    };
    if (isParent) attrs['aria-expanded'] = closed ? 'false' : 'true';
    items.push(element('li', attrs, [element('span', {}, [text(label)])]));
    if (isParent && !closed) {
      for (const kid of kidNodes) renderNode(kid);
    }
  };
  for (const rootNode of index.roots) renderNode(rootNode);
  return element('ul', { role: 'tree', 'aria-label': treeLabel }, items);
}

// When a view carries a review projection or a candidate step table, that
// projection is rendered by its dedicated surface and not echoed a second
// time as generic data.
function bodyData(model: ViewModel): unknown {
  if (!model.review && !model.candidate) return model.data;
  if (!isPlainObject(model.data)) return null;
  const rest: Dict = {};
  for (const key of Object.keys(model.data)) {
    if (key === 'review' || (model.candidate && key === 'steps')) continue;
    // A view key is data: define it so `__proto__` stays an own entry instead
    // of replacing the object's prototype and dropping the value.
    Object.defineProperty(rest, key, {
      value: model.data[key], enumerable: true, writable: true, configurable: true,
    });
  }
  return Object.keys(rest).length === 0 ? null : rest;
}

function assertCandidate(candidate: unknown): asserts candidate is CandidateModel {
  if (!isPlainObject(candidate) || candidate.file !== SKILL_REVIEW_FILE
    || !isUnknownArray(candidate.lines) || candidate.lines.length === 0
    || candidate.count !== candidate.lines.length) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a candidate model carries its review file and one line per step');
  }
  candidate.lines.forEach((line, index) => {
    if (!isPlainObject(line) || line.pointer !== `/steps/${index}` || line.line !== index + 1
      || typeof line.content !== 'string') {
      fail(PLAYGROUND_ERRORS.VIEW, 'a candidate step line carries its pointer, line number and content', { index });
    }
  });
}

function candidateElement(
  model: ViewModel,
  candidate: unknown,
  labels: Record<string, unknown>,
): RenderElement {
  assertCandidate(candidate);
  const openByLine = new Map<number, number>();
  if (model.review) {
    for (const thread of model.review.threads) {
      if (thread.status !== 'open' || thread.anchor.file !== SKILL_REVIEW_FILE) continue;
      openByLine.set(thread.anchor.line, (openByLine.get(thread.anchor.line) ?? 0) + 1);
    }
  }
  const header = ['candidate.column.line', 'candidate.column.pointer', 'candidate.column.step',
    'candidate.column.threads'].map((key) => element('th', { scope: 'col' }, [text(labelOf(labels, key))]));
  const rows = candidate.lines.map((line) => {
    const open = openByLine.get(line.line) ?? 0;
    return element('tr', {
      'data-candidate-step': line.pointer,
      'data-candidate-line': String(line.line),
      'data-candidate-threads': String(open),
    }, [
      element('td', {}, [text(String(line.line))]),
      element('td', {}, [text(line.pointer)]),
      element('td', {}, [text(line.content)]),
      element('td', {}, [text(String(open))]),
    ]);
  });
  return element('table', { 'aria-label': labelOf(labels, 'candidate.table') }, [
    element('thead', {}, [element('tr', {}, header)]),
    element('tbody', {}, rows),
  ]);
}

function buildRegionChildren(
  region: ViewRegion,
  model: ViewModel,
  labels: Record<string, unknown>,
  focusId: unknown,
  collapsedSet: Set<string>,
  regionLabel: string,
): RenderNode[] {
  if (region.id === 'body') {
    if (model.candidate !== null && model.candidate !== undefined) {
      const children: RenderNode[] = [candidateElement(model, model.candidate, labels)];
      const rest = bodyData(model);
      if (rest !== null) children.push(buildDataNode(rest, new Set(), 0));
      return children;
    }
    if (model.tree !== null && model.tree !== undefined) {
      const tree: unknown = model.tree;
      if (!isPlainObject(tree) || !isUnknownArray(tree.nodes)) {
        fail(PLAYGROUND_ERRORS.VIEW, 'a plan tree carries nodes');
      }
      return [buildTreeElement(tree as unknown as PlanTree, labels, focusId, collapsedSet, regionLabel)];
    }
    const data = bodyData(model);
    if (data === null) return [];
    return [buildDataNode(data, new Set(), 0)];
  }
  if (region.role === 'toolbar') {
    const actions: unknown = (region as unknown as Dict).actions;
    if (!isUnknownArray(actions)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a toolbar region carries actions');
    }
    return actions.map((action) => {
      assertAction(action);
      const attrs: Record<string, string> = { type: 'button', 'data-action-id': action.id };
      if (isNonEmptyString(action.requires)) attrs['data-requires'] = action.requires;
      return element('button', attrs, [text(labelOf(labels, action.labelKey))]);
    });
  }
  if (region.role === 'note') {
    const params: unknown = (region as unknown as Dict).params;
    const fields: unknown = isPlainObject(params) ? params.fields : undefined;
    if (!isUnknownArray(fields) || fields.some((field) => !isNonEmptyString(field))) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a redaction note carries field names');
    }
    return [element('p', {}, [text((fields as string[]).join(', '))])];
  }
  return [];
}

/**
 * Build a data-only render tree for one view model.
 *
 * `labels` is a host-supplied catalog keyed by the model's label keys.
 * `options.focusId` moves the roving tabindex to another visible tree node
 * without mutating the model; `options.collapsed` lists closed parent ids
 * (omitted or null means all branches are open).
 */
export function buildRenderTree(
  model: ViewModel,
  labels: Record<string, unknown> = {},
  options: RenderOptions | null = {},
): RenderElement {
  const rawModel: unknown = model;
  assertModel(rawModel);
  if (!isPlainObject(labels)) fail(PLAYGROUND_ERRORS.VIEW, 'a label catalog is an object');
  const { focusId = null, collapsed } = options ?? {};
  if (focusId !== null && !isNonEmptyString(focusId)) fail(PLAYGROUND_ERRORS.VIEW, 'a focus id is a non-empty string or null');
  const collapsedSet = readCollapsed(collapsed);

  const title = labelOf(labels, rawModel.titleKey);
  const regions = rawModel.regions.map((region) => {
    assertRegion(region);
    const label = labelOf(labels, region.labelKey);
    return element(
      'div',
      {
        role: region.role,
        'aria-label': label,
        'data-region-id': region.id,
      },
      buildRegionChildren(region, rawModel, labels, focusId, collapsedSet, label),
    );
  });

  const children: RenderNode[] = [
    element('header', {}, [element('h1', {}, [text(title)])]),
    ...regions,
  ];
  if (rawModel.review) {
    const reviewOptions: ReviewLayoutOptions = options?.review === undefined ? {} : options.review;
    children.push(buildReviewTree(buildReviewLayout(rawModel.review, reviewOptions), labels));
  }

  return element(
    'section',
    {
      role: 'region',
      'aria-label': title,
      lang: rawModel.locale,
      dir: rawModel.direction,
      'data-view-id': rawModel.viewId,
      'data-view-kind': rawModel.kind,
      'data-lsn': String(rawModel.lsn),
    },
    children,
  );
}

/**
 * The nodes currently visible in a tree model, in depth-first order.
 *
 * A collapsed parent stays visible while its descendants are omitted. A model
 * without a tree yields an empty frozen array.
 */
export function visibleTreeNodes(model: ViewModel, options: TreeOptions | null = {}): readonly PlanTreeNode[] {
  const index = readTree(model);
  if (index === null) return Object.freeze([]);
  const collapsedSet = readCollapsed(options?.collapsed);
  return Object.freeze(visibleNodes(index, collapsedSet));
}

/**
 * The WAI-ARIA tree view movement keys over the visible tree nodes.
 *
 * ArrowDown/ArrowUp/Home/End move over visible nodes; Right on an open parent
 * moves to its first child; Left on a leaf or closed parent moves to its
 * parent. Opening a closed parent and closing an open parent change collapse
 * state, so those two cases return null and the host updates `collapsed`.
 */
export function moveTreeFocus(
  model: ViewModel,
  key: string,
  currentId: string | null = null,
  options: TreeOptions | null = {},
): string | null {
  if (!(TREE_KEYS as readonly string[]).includes(key)) return null;
  const index = readTree(model);
  if (index === null) return null;
  const collapsedSet = readCollapsed(options?.collapsed);
  const visible = visibleNodes(index, collapsedSet);
  if (visible.length === 0) return null;
  const at = visible.findIndex((node) => node.id === currentId);
  const position = at === -1 ? 0 : at;
  if (key === 'Home') return visible[0]!.id;
  if (key === 'End') return visible[visible.length - 1]!.id;
  if (key === 'ArrowDown') return visible[Math.min(position + 1, visible.length - 1)]!.id;
  if (key === 'ArrowUp') return visible[Math.max(position - 1, 0)]!.id;
  const current = visible[position]!;
  const kidNodes = index.children.get(current.id) ?? [];
  if (key === 'ArrowRight') {
    if (kidNodes.length === 0 || collapsedSet.has(current.id)) return null;
    return kidNodes[0]!.id;
  }
  if (kidNodes.length > 0 && !collapsedSet.has(current.id)) return null;
  return current.parentId ?? null;
}

/**
 * The next visible node whose catalog label starts with `query`
 * (case-insensitive), searching after the current node and wrapping.
 *
 * A missing catalog entry falls back to the derived key, matching labelOf.
 * Returns null when the query is empty, the tree is absent or nothing matches.
 */
export function typeAheadTreeFocus(
  model: ViewModel,
  query: string,
  currentId: string | null = null,
  options: TypeAheadOptions | null = {},
): string | null {
  if (!isNonEmptyString(query)) return null;
  const index = readTree(model);
  if (index === null) return null;
  const labels: unknown = options?.labels ?? {};
  if (!isPlainObject(labels)) fail(PLAYGROUND_ERRORS.VIEW, 'a label catalog is an object');
  const collapsedSet = readCollapsed(options?.collapsed);
  const visible = visibleNodes(index, collapsedSet);
  if (visible.length === 0) return null;
  const needle = query.toLowerCase();
  const at = visible.findIndex((node) => node.id === currentId);
  const start = at === -1 ? 0 : at + 1;
  for (let offset = 0; offset < visible.length; offset += 1) {
    const node = visible[(start + offset) % visible.length]!;
    if (labelOf(labels, node.labelKey).toLowerCase().startsWith(needle)) return node.id;
  }
  return null;
}
