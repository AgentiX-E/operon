// Example host wiring for the node skills plane.
//
// The host may inject its own wiki and provider seams (distill provider,
// rewriter, vision provider, model selector, advisor, environment store) or
// let the defaults build a fresh SkillWiki. Options stay closed and are
// validated by `createNodeSkillsPlane`, so misconfiguration fails eagerly.

import { skills as __skills } from '@agentix-e/operon-runtime';
import { createNodeSkillsPlane } from '@agentix-e/operon-node';
import type { NodeSkillsPlane, NodeSkillsPlaneOptions } from '@agentix-e/operon-node';
import { HOST_ERRORS, fail } from './errors.js';

const OPTION_KEYS = [
  'wiki', 'platform', 'category', 'author', 'wikiTopK', 'wikiTopKMax', 'advisorTimeoutMs',
  'advisorCacheSize', 'distillProvider', 'providerId', 'registry', 'visionProvider',
  'visionProviders', 'rewriter', 'codeCheck', 'modelSelector', 'advisor', 'distillModels',
  'visionModels', 'rewriteModels', 'approve', 'lift', 'onlineAcquire', 'environment', 'skillsRoot',
];

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

/** Build the node skills plane with a default wiki and injected providers. */
export function createSkillsPlaneHost(options: NodeSkillsPlaneOptions | Record<string, unknown> = {}): NodeSkillsPlane {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'skills plane host options must be an object');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.includes(key)) fail(HOST_ERRORS.INPUT, `skills plane host options carry unknown field ${key}`);
  }
  const withWiki = options.wiki === undefined ? { ...options, wiki: new __skills.SkillWiki() } : options;
  return createNodeSkillsPlane(withWiki as unknown as NodeSkillsPlaneOptions);
}
