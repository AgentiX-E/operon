// Git remote configuration: provider-neutral contract with GitHub-compatible
// and GitLab-compatible shapes, configurable host and opaque credential refs.
//
// Credentials never live in the configuration: `credentialRef` and
// `webhookSecretRef` are names a host resolves out of band, and a raw token
// shaped reference is refused.

import { NodeError, NODE_ERRORS } from '../errors.js';

export const GIT_PROVIDERS = Object.freeze(['github', 'github-enterprise', 'gitlab', 'gitlab-ee'] as const);

export type GitProvider = (typeof GIT_PROVIDERS)[number];

export interface PrContract {
  readonly method: 'POST';
  readonly path: string;
  readonly authHeader: string;
  readonly authPrefix: string;
  readonly bodyFields: readonly string[];
}

export interface GitRemoteConfigInput {
  readonly provider: string;
  readonly host?: string;
  readonly owner: string;
  readonly repo: string;
  readonly credentialRef: string;
  readonly webhookSecretRef: string;
  readonly mainBranch?: string;
  readonly featurePrefix?: string;
}

export interface GitRemoteConfig {
  readonly provider: GitProvider;
  readonly family: 'github' | 'gitlab';
  readonly host: string;
  readonly apiBaseUrl: string;
  readonly remoteUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly credentialRef: string;
  readonly webhookSecretRef: string;
  readonly mainBranch: string;
  readonly featurePrefix: string;
  readonly prContract: PrContract;
}

const SECRET_SHAPED = /^(?:ghp_|gho_|ghu_|ghs_|github_pat_|glpat-)/;
const OPAQUE_REF = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const BRANCH = /^[A-Za-z0-9._/-]+$/;

const fail = (message: string, details: Record<string, unknown> = {}): NodeError =>
  new NodeError(NODE_ERRORS.GIT_CONFIG_INVALID, message, details);

function opaqueRef(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw fail(`${field} must be a non-empty opaque reference`, { field });
  if (SECRET_SHAPED.test(value)) throw fail(`${field} must be a reference, not a raw token`, { field });
  if (!OPAQUE_REF.test(value)) throw fail(`${field} contains characters outside the opaque-ref alphabet`, { field });
  return value;
}

/** Validate and freeze the remote configuration. */
export function resolveGitConfig(input: GitRemoteConfigInput): GitRemoteConfig {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw fail('git remote config must be an object');
  }
  const provider = input.provider;
  if (typeof provider !== 'string' || !(GIT_PROVIDERS as readonly string[]).includes(provider)) {
    throw fail(`unknown git provider ${String(provider)}`, { provider: String(provider) });
  }
  const typed = provider as GitProvider;
  const family: 'github' | 'gitlab' = typed === 'github' || typed === 'github-enterprise' ? 'github' : 'gitlab';
  const enterprise = typed === 'github-enterprise' || typed === 'gitlab-ee';
  let host = typeof input.host === 'string' && input.host.length > 0 ? input.host : undefined;
  if (host === undefined) {
    if (enterprise) throw fail('enterprise providers require an explicit host', { provider: typed });
    host = family === 'github' ? 'github.com' : 'gitlab.com';
  }
  if (!/^[A-Za-z0-9.-]+(?::\d+)?$/.test(host)) throw fail('host must be a bare hostname with optional port', { host });
  const hostNoPort = host.replace(/:\d+$/, '');
  const owner = input.owner;
  const repo = input.repo;
  if (typeof owner !== 'string' || !SEGMENT.test(owner)) throw fail('owner must be a single path segment', { owner: String(owner) });
  if (typeof repo !== 'string' || !SEGMENT.test(repo)) throw fail('repo must be a single path segment', { repo: String(repo) });
  const credentialRef = opaqueRef('credentialRef', input.credentialRef);
  const webhookSecretRef = opaqueRef('webhookSecretRef', input.webhookSecretRef);
  const mainBranch = input.mainBranch ?? 'main';
  const featurePrefix = input.featurePrefix ?? 'skill/';
  if (!BRANCH.test(mainBranch) || mainBranch.length === 0) throw fail('mainBranch is not a valid branch name', { mainBranch });
  if (!featurePrefix.endsWith('/') || featurePrefix.length < 2 || !BRANCH.test(featurePrefix)) {
    throw fail('featurePrefix must be a branch prefix ending in /', { featurePrefix });
  }
  const apiBaseUrl = family === 'github'
    ? (typed === 'github-enterprise' ? `https://${host}/api/v3` : 'https://api.github.com')
    : `https://${hostNoPort}/api/v4`;
  const remoteUrl = `https://${host}/${owner}/${repo}.git`;
  const prContract: PrContract = family === 'github'
    ? {
      method: 'POST',
      path: `/repos/${owner}/${repo}/pulls`,
      authHeader: 'Authorization',
      authPrefix: 'Bearer',
      bodyFields: Object.freeze(['title', 'head', 'base', 'body']),
    }
    : {
      method: 'POST',
      path: `/projects/${encodeURIComponent(`${owner}/${repo}`)}/merge_requests`,
      authHeader: 'PRIVATE-TOKEN',
      authPrefix: '',
      bodyFields: Object.freeze(['title', 'source_branch', 'target_branch', 'description']),
    };
  return Object.freeze({
    provider: typed,
    family,
    host,
    apiBaseUrl,
    remoteUrl,
    owner,
    repo,
    credentialRef,
    webhookSecretRef,
    mainBranch,
    featurePrefix,
    prContract,
  });
}

export interface PrRequestInput {
  readonly title: string;
  readonly head: string;
  readonly body?: string;
  readonly base?: string;
}

export interface PrRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
}

/** Assert a feature branch obeys the configured prefix and name alphabet. */
export function assertFeatureBranch(config: GitRemoteConfig, branch: string): string {
  if (typeof branch !== 'string' || !BRANCH.test(branch) || !branch.startsWith(config.featurePrefix)
    || branch.length <= config.featurePrefix.length || branch === config.mainBranch) {
    throw new NodeError(NODE_ERRORS.GIT_TOOL_DENIED, `branch ${String(branch)} is not a ${config.featurePrefix} feature branch`, {
      branch: String(branch), featurePrefix: config.featurePrefix,
    });
  }
  return branch;
}

/** Build the provider's pull/merge request request with a resolved token. */
export function buildPrRequest(config: GitRemoteConfig, token: string, input: PrRequestInput): PrRequest {
  if (typeof token !== 'string' || token.length === 0) throw fail('a resolved token is required to build a PR request');
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw fail('PR request input must be an object');
  }
  if (typeof input.title !== 'string' || input.title.length === 0) throw fail('PR title is required');
  const head = assertFeatureBranch(config, input.head);
  const base = input.base ?? config.mainBranch;
  if (!BRANCH.test(base) || base.length === 0) throw fail('base branch is invalid', { base });
  const auth = config.prContract.authHeader;
  const value = config.prContract.authPrefix.length > 0
    ? `${config.prContract.authPrefix} ${token}`
    : token;
  const body = config.family === 'github'
    ? { title: input.title, head, base, body: input.body ?? '' }
    : { title: input.title, source_branch: head, target_branch: base, description: input.body ?? '' };
  return Object.freeze({
    url: `${config.apiBaseUrl}${config.prContract.path}`,
    method: config.prContract.method,
    headers: Object.freeze({ [auth]: value, 'content-type': 'application/json' }),
    body: Object.freeze(body),
  });
}
