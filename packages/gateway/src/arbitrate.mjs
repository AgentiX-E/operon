// Which renderer owns a view, and what the others are told.
//
// The gateway fans one run out to more than one client: a browser, a terminal,
// a host's own panel. Three rules, in order:
//
//   1. claim     a renderer that lists the view (or `'*'`) is a candidate;
//   2. rank      higher `priority` wins, ties break on `id` ascending, so the
//                answer does not depend on registration order;
//   3. tell      the candidates that lost are returned with `mode: 'snapshot'`
//                and a reason rather than dropped silently.
//
// `strict` exists for the case where a second owner is a configuration error:
// the conflict is thrown instead of returned.

export const ARBITER_ERRORS = {
  CONFLICT: 'E_GATEWAY_RENDERER_CONFLICT',
  CAPABILITY: 'E_GATEWAY_RENDERER_CAPABILITY',
  INPUT: 'E_GATEWAY_ARBITER_INPUT',
};

/** The three ways a client can be driven. Anything else is a typo, not an extension. */
export const RENDER_CAPABILITIES = Object.freeze(['patch', 'custom', 'trace']);

const fail = (code, message, detail = {}) => Object.assign(new Error(message), { code, ...detail });

export function arbitrate({ renderers = [], viewId, strict = false } = {}) {
  if (typeof viewId !== 'string' || viewId.length === 0) throw fail(ARBITER_ERRORS.INPUT, 'arbitration needs a view id', { viewId });

  for (const renderer of renderers) {
    if (!renderer || typeof renderer.id !== 'string' || renderer.id.length === 0) throw fail(ARBITER_ERRORS.INPUT, 'a renderer needs an id', { renderer });
    for (const capability of renderer.capabilities ?? []) {
      if (!RENDER_CAPABILITIES.includes(capability)) {
        throw fail(ARBITER_ERRORS.CAPABILITY, `renderer ${renderer.id} declares ${JSON.stringify(capability)}, which is not one of ${RENDER_CAPABILITIES.join('/')}`, { renderer: renderer.id, capability });
      }
    }
  }

  const claimants = renderers
    .filter((r) => (Array.isArray(r.views) && r.views.includes(viewId)) || r.views === '*')
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  if (claimants.length === 0) {
    return { owner: null, ownerMode: 'snapshot', losers: [], conflict: false, reason: 'NO_RENDERER' };
  }

  const [winner, ...rest] = claimants;
  const conflict = claimants.length > 1;
  if (conflict && strict) {
    throw fail(ARBITER_ERRORS.CONFLICT, `${claimants.length} renderers claim ${viewId}; exactly one was required`, { viewId, claimants: claimants.map((r) => r.id) });
  }

  return {
    owner: winner.id,
    ownerMode: (winner.capabilities ?? []).includes('patch') ? 'patch' : 'snapshot',
    losers: rest.map((r) => ({
      id: r.id,
      mode: 'snapshot',
      reason: 'SECONDARY_RENDERER',
      capability: (r.capabilities ?? []).includes('patch') ? 'patch-available-but-not-owner' : 'snapshot-only',
    })),
    conflict,
    reason: conflict ? 'PRIORITY' : 'ONLY_CLAIMANT',
  };
}
