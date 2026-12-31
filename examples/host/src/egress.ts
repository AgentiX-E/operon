// Reference host egress wiring: a guarded fetcher behind the sandbox tools.
//
// A host that offers `web_search` or `api_call` has to supply an EgressFetcher:
// every network hop is authorized by the host's guard and dialled by the host's
// hop transport. This module composes that fetcher with the sandbox toolkit in
// one call so a host does not hand-wire the same three objects for every tool.

import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createEgressFetch, createSandboxToolkit } = __sandbox;

export interface HostEgressOptions {
  /** Egress guard deciding one hop (`authorize(request)`). */
  readonly guard: unknown;
  /** Hop transport that dials one authorized request. */
  readonly hop: unknown;
  readonly maxRedirects?: number;
  readonly maxBytes?: number;
}

export interface HostSandboxToolkitOptions {
  readonly egress: HostEgressOptions;
  readonly webSearch?: unknown;
  readonly apiClient?: unknown;
  readonly services?: unknown;
}

/**
 * Build the guarded fetcher from host-supplied guard and hop. The fetcher
 * refuses any request the guard refuses and bounds redirects and bytes.
 */
export function createHostEgressFetch(options: HostEgressOptions) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('host egress options must be an object');
  }
  return createEgressFetch({
    guard: options.guard as never,
    hop: options.hop as never,
    ...(options.maxRedirects === undefined ? {} : { maxRedirects: options.maxRedirects }),
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  });
}

/**
 * Build the sandbox toolkit whose `web_search` and `api_call` tools all share
 * the guarded fetcher. Tool switches and configuration pass through unchanged.
 */
export function createHostSandboxToolkit(options: HostSandboxToolkitOptions) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('host sandbox toolkit options must be an object');
  }
  const fetch = createHostEgressFetch(options.egress);
  return createSandboxToolkit({
    fetch,
    ...(options.webSearch === undefined ? {} : { webSearch: options.webSearch }),
    ...(options.apiClient === undefined ? {} : { apiClient: options.apiClient }),
    ...(options.services === undefined ? {} : { services: options.services }),
  });
}
