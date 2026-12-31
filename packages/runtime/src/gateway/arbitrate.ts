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

import { gatewayError as fail } from './errors.js';

export const ARBITER_ERRORS = Object.freeze({
  CONFLICT: 'E_GATEWAY_RENDERER_CONFLICT',
  CAPABILITY: 'E_GATEWAY_RENDERER_CAPABILITY',
  INPUT: 'E_GATEWAY_ARBITER_INPUT',
} as const);

/** The three ways a client can be driven. Anything else is a typo, not an extension. */
export const RENDER_CAPABILITIES = Object.freeze(['patch', 'custom', 'trace'] as const);

export interface Renderer {
  id?: unknown;
  priority?: unknown;
  capabilities?: unknown;
  views?: unknown;
}

export interface ArbitrateInput {
  renderers?: unknown;
  viewId?: unknown;
  strict?: unknown;
}

export interface LosingRenderer {
  id: string;
  mode: 'snapshot';
  reason: 'SECONDARY_RENDERER';
  capability: string;
}

export interface ArbitrationResult {
  owner: string | null;
  ownerMode: 'patch' | 'snapshot';
  losers: LosingRenderer[];
  conflict: boolean;
  reason: 'NO_RENDERER' | 'PRIORITY' | 'ONLY_CLAIMANT';
}

export function arbitrate(input: ArbitrateInput = {}): ArbitrationResult {
  const { renderers = [], viewId, strict = false } = input;
  if (typeof viewId !== 'string' || viewId.length === 0) throw fail(ARBITER_ERRORS.INPUT, 'arbitration needs a view id', { viewId });

  const list = renderers as Renderer[];
  for (const renderer of list) {
    if (!renderer || typeof renderer.id !== 'string' || renderer.id.length === 0) throw fail(ARBITER_ERRORS.INPUT, 'a renderer needs an id', { renderer });
    for (const capability of (renderer.capabilities as unknown[] | undefined) ?? []) {
      if (!(RENDER_CAPABILITIES as readonly string[]).includes(capability as string)) {
        throw fail(ARBITER_ERRORS.CAPABILITY, `renderer ${String(renderer.id)} declares ${JSON.stringify(capability)}, which is not one of ${RENDER_CAPABILITIES.join('/')}`, { renderer: renderer.id, capability });
      }
    }
  }

  const claimants = list
    .filter((renderer) => (Array.isArray(renderer.views) && (renderer.views as unknown[]).includes(viewId)) || renderer.views === '*')
    .sort((a, b) => ((b.priority as number | undefined) ?? 0) - ((a.priority as number | undefined) ?? 0) || ((a.id as string) < (b.id as string) ? -1 : (a.id as string) > (b.id as string) ? 1 : 0));

  if (claimants.length === 0) {
    return { owner: null, ownerMode: 'snapshot', losers: [], conflict: false, reason: 'NO_RENDERER' };
  }

  const winner = claimants[0] as Renderer;
  const rest = claimants.slice(1);
  const conflict = claimants.length > 1;
  if (conflict && strict) {
    throw fail(ARBITER_ERRORS.CONFLICT, `${claimants.length} renderers claim ${String(viewId)}; exactly one was required`, { viewId, claimants: claimants.map((renderer) => renderer.id) });
  }

  const winnerCapabilities = (winner.capabilities as unknown[] | undefined) ?? [];
  return {
    owner: winner.id as string,
    ownerMode: winnerCapabilities.includes('patch') ? 'patch' : 'snapshot',
    losers: rest.map((renderer) => {
      const capabilities = (renderer.capabilities as unknown[] | undefined) ?? [];
      return {
        id: renderer.id as string,
        mode: 'snapshot',
        reason: 'SECONDARY_RENDERER',
        capability: capabilities.includes('patch') ? 'patch-available-but-not-owner' : 'snapshot-only',
      };
    }),
    conflict,
    reason: conflict ? 'PRIORITY' : 'ONLY_CLAIMANT',
  };
}
