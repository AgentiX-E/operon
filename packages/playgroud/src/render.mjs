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
//     attributes of the WAI-ARIA tree view pattern, and moveTreeFocus applies
//     the movement keys without touching the data.
//
// A host binds this tree to a DOM (the example shell does so with
// createElement + textContent + setAttribute). Nothing here touches a DOM.

import { PLAYGROUND_ERRORS, fail } from './errors.mjs';

export const RENDER_NODE_KINDS = Object.freeze(['element', 'text']);
export const RENDER_TAGS = Object.freeze([
  'section', 'header', 'h1', 'div', 'p', 'ul', 'li', 'ol', 'dl', 'dt', 'dd', 'button',
]);
export const RENDER_ATTRS = Object.freeze([
  'aria-label', 'aria-level', 'aria-posinset', 'aria-setsize',
  'data-action-id', 'data-lsn', 'data-region-id', 'data-requires', 'data-step-id',
  'data-view-id', 'data-view-kind', 'dir', 'lang', 'role', 'tabindex', 'type',
]);
export const TREE_KEYS = Object.freeze(['ArrowDown', 'ArrowUp', 'Home', 'End']);
export const MAX_DATA_DEPTH = 32;

const REGION_ROLES = Object.freeze(['region', 'toolbar', 'note']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRecord = (v) => isPlainObject(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

function element(tag, attrs, children) {
  return Object.freeze({
    kind: 'element',
    tag,
    attrs: Object.freeze(attrs),
    children: Object.freeze(children),
  });
}

function text(value) {
  return Object.freeze({ kind: 'text', text: value });
}

function labelOf(labels, key) {
  if (!Object.prototype.hasOwnProperty.call(labels, key)) return key;
  const value = labels[key];
  if (!nonEmpty(value)) {
    fail(PLAYGROUND_ERRORS.VIEW, `label ${key} must be a non-empty string in the catalog`, { key });
  }
  return value;
}

function assertModel(model) {
  if (!isPlainObject(model)) fail(PLAYGROUND_ERRORS.VIEW, 'a render tree needs a view model');
  if (!nonEmpty(model.viewId)) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries a viewId');
  if (!nonEmpty(model.titleKey)) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries a titleKey');
  if (!nonEmpty(model.kind)) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries a kind');
  if (!nonEmpty(model.locale)) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries a locale');
  if (model.direction !== 'ltr' && model.direction !== 'rtl') {
    fail(PLAYGROUND_ERRORS.VIEW, 'a view model direction is ltr or rtl');
  }
  if (!Number.isInteger(model.lsn) || model.lsn < 0) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries an lsn >= 0');
  if (!Array.isArray(model.regions)) fail(PLAYGROUND_ERRORS.VIEW, 'a view model carries regions');
}

function assertRegion(region) {
  if (!isPlainObject(region) || !nonEmpty(region.id) || !nonEmpty(region.labelKey)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a region carries an id and a labelKey');
  }
  if (!REGION_ROLES.includes(region.role)) {
    fail(PLAYGROUND_ERRORS.VIEW, `unknown region role ${String(region.role)}`, { roles: [...REGION_ROLES] });
  }
}

function assertAction(action) {
  if (!isPlainObject(action) || !nonEmpty(action.id) || !nonEmpty(action.labelKey)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'an action carries an id and a labelKey');
  }
  if (action.requires !== undefined && action.requires !== null && !nonEmpty(action.requires)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'an action requirement is a non-empty string when present');
  }
}

function assertTreeNode(node) {
  if (!isPlainObject(node) || !nonEmpty(node.id) || !nonEmpty(node.labelKey)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a tree node carries an id and a labelKey');
  }
  for (const field of ['level', 'posInSet', 'setSize']) {
    if (!Number.isInteger(node[field]) || node[field] < 1) {
      fail(PLAYGROUND_ERRORS.VIEW, `a tree node carries an integer ${field} >= 1`);
    }
  }
}

function buildDataNode(value, seen, depth) {
  if (depth > MAX_DATA_DEPTH) {
    fail(PLAYGROUND_ERRORS.VIEW, 'view data nests deeper than the renderer follows', { maxDepth: MAX_DATA_DEPTH });
  }
  if (value === null) return text('null');
  const type = typeof value;
  if (type === 'string') return text(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) fail(PLAYGROUND_ERRORS.VIEW, 'view data carries a non-finite number');
    return text(String(value));
  }
  if (type === 'boolean') return text(String(value));
  if (type !== 'object') {
    fail(PLAYGROUND_ERRORS.VIEW, `view data carries an unsupported ${type} value`);
  }
  if (seen.has(value)) fail(PLAYGROUND_ERRORS.VIEW, 'view data contains a cycle');
  seen.add(value);
  let node;
  if (Array.isArray(value)) {
    node = element(
      'ol',
      {},
      value.map((item) => element('li', {}, [buildDataNode(item, seen, depth + 1)])),
    );
  } else if (isRecord(value)) {
    const children = [];
    for (const key of Object.keys(value)) {
      children.push(element('dt', {}, [text(key)]));
      children.push(element('dd', {}, [buildDataNode(value[key], seen, depth + 1)]));
    }
    node = element('dl', {}, children);
  } else {
    fail(PLAYGROUND_ERRORS.VIEW, 'view data carries a non-plain object');
  }
  // Shared references are data, not cycles: forget the path once it is closed.
  seen.delete(value);
  return node;
}

function resolveTreeFocus(nodes, focusId) {
  if (nonEmpty(focusId) && nodes.some((node) => node.id === focusId)) return focusId;
  const preferred = nodes.find((node) => node.tabIndex === 0);
  if (preferred) return preferred.id;
  return nodes.length > 0 ? nodes[0].id : null;
}

function buildTreeElement(model, labels, focusId) {
  if (!isPlainObject(model.tree) || !Array.isArray(model.tree.nodes)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a plan tree carries nodes');
  }
  const nodes = model.tree.nodes;
  const seen = new Set();
  for (const node of nodes) {
    assertTreeNode(node);
    if (seen.has(node.id)) fail(PLAYGROUND_ERRORS.VIEW, 'tree node ids are unique', { id: node.id });
    seen.add(node.id);
  }
  const active = resolveTreeFocus(nodes, focusId);
  const items = nodes.map((node) => element(
    'li',
    {
      role: 'treeitem',
      'aria-level': String(node.level),
      'aria-posinset': String(node.posInSet),
      'aria-setsize': String(node.setSize),
      tabindex: String(node.id === active ? 0 : -1),
      'data-step-id': node.id,
    },
    [text(labelOf(labels, node.labelKey))],
  ));
  return element('ul', { role: 'tree' }, items);
}

function buildRegionChildren(region, model, labels, focusId) {
  if (region.id === 'body') {
    if (model.tree !== null && model.tree !== undefined) return [buildTreeElement(model, labels, focusId)];
    return [buildDataNode(model.data, new Set(), 0)];
  }
  if (region.role === 'toolbar') {
    if (!Array.isArray(region.actions)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a toolbar region carries actions');
    }
    return region.actions.map((action) => {
      assertAction(action);
      const attrs = { type: 'button', 'data-action-id': action.id };
      if (nonEmpty(action.requires)) attrs['data-requires'] = action.requires;
      return element('button', attrs, [text(labelOf(labels, action.labelKey))]);
    });
  }
  if (region.role === 'note') {
    const fields = region.params?.fields;
    if (!Array.isArray(fields) || fields.some((field) => !nonEmpty(field))) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a redaction note carries field names');
    }
    return [element('p', {}, [text(fields.join(', '))])];
  }
  return [];
}

/**
 * Build a data-only render tree for one view model.
 *
 * `labels` is a host-supplied catalog keyed by the model's label keys.
 * `options.focusId` moves the roving tabindex to another tree node without
 * mutating the model.
 */
export function buildRenderTree(model, labels = {}, options = {}) {
  assertModel(model);
  if (!isPlainObject(labels)) fail(PLAYGROUND_ERRORS.VIEW, 'a label catalog is an object');
  const { focusId = null } = options ?? {};
  if (focusId !== null && !nonEmpty(focusId)) fail(PLAYGROUND_ERRORS.VIEW, 'a focus id is a non-empty string or null');

  const title = labelOf(labels, model.titleKey);
  const regions = model.regions.map((region) => {
    assertRegion(region);
    return element(
      'div',
      {
        role: region.role,
        'aria-label': labelOf(labels, region.labelKey),
        'data-region-id': region.id,
      },
      buildRegionChildren(region, model, labels, focusId),
    );
  });

  return element(
    'section',
    {
      role: 'region',
      'aria-label': title,
      lang: model.locale,
      dir: model.direction,
      'data-view-id': model.viewId,
      'data-view-kind': model.kind,
      'data-lsn': String(model.lsn),
    },
    [
      element('header', {}, [element('h1', {}, [text(title)])]),
      ...regions,
    ],
  );
}

/**
 * The WAI-ARIA tree view movement keys over the model's flattened plan tree.
 *
 * Returns the next focused node id, or null when there is no tree or the key
 * is not a movement key. Movement clamps at both ends and an unknown current
 * id starts from the first node.
 */
export function moveTreeFocus(model, key, currentId = null) {
  if (!isPlainObject(model) || !isPlainObject(model.tree) || !Array.isArray(model.tree.nodes)) return null;
  if (!TREE_KEYS.includes(key)) return null;
  const nodes = model.tree.nodes;
  if (nodes.length === 0) return null;
  const current = nodes.findIndex((node) => node.id === currentId);
  const at = current === -1 ? 0 : current;
  if (key === 'Home') return nodes[0].id;
  if (key === 'End') return nodes[nodes.length - 1].id;
  if (key === 'ArrowDown') return nodes[Math.min(at + 1, nodes.length - 1)].id;
  return nodes[Math.max(at - 1, 0)].id;
}
