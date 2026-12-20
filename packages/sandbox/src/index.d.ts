// @agentix-e/operon-sandbox -- type declarations.

export const SANDBOX_ERRORS: Readonly<Record<string, string>>;
export class SandboxError extends Error {
  code: string;
  details: Record<string, unknown>;
}

export function hash(value: unknown): string;
export function canonical(value: unknown): string;

export const TIERS: readonly ['J', 'J+D', 'J+D+R'];
export function assertTier(name: string): string;
export function resolveAdmission(args: {
  declared: string;
  available: string[];
  profile?: 'production' | 'development';
}): Readonly<{ declaredTier: string; effectiveTier: string; degraded: boolean; profile: string }>;

export interface SandboxProvider {
  run(request: unknown): Promise<Record<string, unknown>>;
}
export function createProviderRegistry(): {
  register(id: string, provider: SandboxProvider): string;
  freeze(): string[];
  isFrozen(): boolean;
  list(): string[];
  get(id: string): SandboxProvider;
};

export const RUN_REQUEST_FIELDS: readonly string[];
export function validateRunRequest(request: Record<string, unknown>): Readonly<Record<string, unknown>>;

export interface EgressRule {
  host: string;
  port: number | null;
  expiresAt: string | null;
  grantedBy: string;
  note: string | null;
  methods?: readonly string[];
  tenant?: string;
}
export interface WhitelistRevokeSelector {
  host: string;
  port: number | null;
  methods?: readonly string[];
  tenant?: string;
}
export interface WhitelistStore {
  read(): { schemaVersion: number; entries: EgressRule[] };
  update(mutator: (state: { schemaVersion: number; entries: EgressRule[] }) => { schemaVersion: number; entries: EgressRule[] }): { schemaVersion: number; entries: EgressRule[] };
  upsert(entry: Record<string, unknown>): { schemaVersion: number; entries: EgressRule[] };
  revoke(selector: WhitelistRevokeSelector): { schemaVersion: number; entries: EgressRule[] };
  pruneExpired(nowMs?: number): { schemaVersion: number; entries: EgressRule[] };
  digest(): string;
}
export function normalizeWhitelistMethods(methods: unknown): readonly string[] | null;
export function normalizeWhitelistTenant(tenant: unknown): string | null;
export function normalizeWhitelistEntry(entry: Record<string, unknown>): Readonly<Record<string, unknown>>;
export function upsertWhitelistEntry(entries: unknown[], entry: Record<string, unknown>): unknown[];
export function revokeWhitelistEntry(entries: unknown[], selector: WhitelistRevokeSelector): unknown[];
export function pruneExpiredWhitelistEntries(entries: unknown[], nowMs: number): unknown[];
export function digestOf(entries: unknown[]): string;
export function createMemoryWhitelistStore(initial?: unknown): WhitelistStore;
export function createFileWhitelistStore(file: string, options?: Record<string, unknown>): WhitelistStore;
export function digestState(state: unknown): string;
export const WHITELIST_SCHEMA_VERSION: number;

export const EGRESS_DECISIONS: readonly ['allow-once', 'deny', 'allow-forever', 'allow-until'];
export function normalizeHost(input: string): string;
export function normalizeUrl(raw: string): { host: string; port: number | null; effectivePort: number; explicitPort: boolean; url: string };
export function isPrivateHost(host: string): boolean;
export function isPrivateAddress(ip: string): boolean;
export function createEgressRule(rule: Record<string, unknown>, nowMs: number): Readonly<EgressRule>;
export function createEgressPolicy(options: {
  store: WhitelistStore;
  ask?: ((request: Record<string, unknown>) => Record<string, unknown>) | null;
  now?: () => number;
}): {
  authorize(args: { runId: string; url: string; method?: string; tenant?: string }): {
    allowed: boolean; via: string; host: string; port: number; method: string;
    rule?: { expiresAt: string | null; grantedBy: string };
  };
  isAllowOnceActive(key: string): boolean;
  deniedHosts(runId: string, tenant?: string): string[];
};

export function createEgressGuard(options: {
  policy: {
    authorize(args: { runId: string; url: string; method?: string }): { allowed: boolean; via: string; host: string; port: number; method: string };
  };
  resolve: (host: string) => Promise<Array<{ address: string }>> | Array<{ address: string }>;
}): {
  authorize(args: { runId: string; url: string; method?: string }): Promise<
    Readonly<{ allowed: boolean; via: string; host: string; port: number; method: string; pinned: ReadonlyArray<{ address: string; family: number }> }>
  >;
};

export interface ApprovalToken {
  interruptId: string;
  commandDigest: string;
  expiresAtTick: number;
  nonce: string;
  signature: string;
}
export function createApprovalAuthority(options: { secret: string }): {
  mint(args: { interruptId: string; commandDigest: string; expiresAtTick: number; nonce: string }): Readonly<ApprovalToken>;
  redeem(args: { token: unknown; commandDigest: string; nowTick: number; claimDir: string }): { ok: boolean; interruptId: string; nonce: string };
};

export function scriptedChannel(answers: unknown[]): { ask(): unknown; remaining(): number };
export function queuedChannel(options?: { timeoutMs?: number | null }): {
  ask(): Promise<unknown>;
  answer(id: string, decision: unknown): boolean;
  pending(): string[];
  close(): void;
};

export function createSandboxGateway(options: Record<string, unknown>): {
  run(request: Record<string, unknown>): Promise<Record<string, unknown>>;
};
