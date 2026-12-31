// Public structural types for @agentix-e/operon-node.
// Runtime implementations live in their own modules and re-export these names.

import type {
  StoragePort, JsonValue,
} from '@agentix-e/operon-specs';
import type { ReadResult } from '@agentix-e/operon-specs';

export type CapabilityBit = 'agent' | 'gateway' | 'sandbox' | 'skills';

export interface ProcessRole {
  readonly role: string;
  readonly bin: string;
  readonly processes: number;
}

export interface BitProcessRole extends ProcessRole {
  readonly bit: CapabilityBit;
}

export interface Deployment {
  readonly bits: readonly CapabilityBit[];
  readonly processes: readonly BitProcessRole[];
  readonly count: number;
  readonly declared?: readonly string[];
  readonly off?: readonly CapabilityBit[];
}

export type ProjectionFn = (state: JsonValue, record: { readonly position: number; readonly digest: string; readonly body: JsonValue }) => JsonValue;

export interface ProjectionSpec {
  readonly initial?: JsonValue;
  readonly step: ProjectionFn;
}

export type ViewFn = (input: { records: ReadResult['records']; params: Record<string, JsonValue> }) => JsonValue[];

export interface NodeStorageOptions {
  file?: string | null;
  readOnly?: boolean;
  autoApply?: boolean;
  projections?: Record<string, ProjectionFn | ProjectionSpec>;
  views?: Record<string, ViewFn>;
  source?: Pick<StoragePort, 'read'> | null;
}

export interface NodeStorage extends StoragePort {
  /** Local apply step of the reference host, outside the nine-method port. */
  apply(position: number): Promise<{ appliedPosition: number }>;
}

export interface AssemblyOptions {
  capabilities?: string | Partial<Record<CapabilityBit, boolean>> | null;
  storage: StoragePort;
  clock?: 'logical' | 'injected';
  sandboxTier?: 'S0' | 'S1' | 'S2' | 'S3' | 'S4';
  sandboxAdmission?: SandboxAdmissionOptions;
  onReady?: (info: { capabilities: Readonly<Record<CapabilityBit, boolean>>; clock: string; sandboxTier: string }) => void | Promise<void>;
  onClose?: () => void | Promise<void>;
}

export interface SandboxAdmissionArgs {
  readonly declared: string;
  readonly available: string[];
  readonly profile: 'production' | 'development';
}

export interface SandboxTierAdmission {
  readonly declaredTier: string;
  readonly effectiveTier: string;
  readonly degraded: boolean;
  readonly profile: string;
  readonly isolationTier: string;
  readonly providerTier: string;
}

/**
 * Injection point for the sandbox package's tier admission. The node assembly
 * root never imports the private sandbox package: the host passes the
 * implementation (for example `resolveIsolationAdmission`) and the assembly
 * calls it once with the requested `sandboxTier` before the first request.
 */
export interface SandboxAdmissionPort {
  readonly resolve: (args: SandboxAdmissionArgs) => SandboxTierAdmission;
}

export interface SandboxAdmissionOptions {
  readonly resolve: SandboxAdmissionPort['resolve'];
  readonly available: readonly string[];
  readonly profile?: 'production' | 'development';
}

export interface OperonAssembly {
  readonly capabilities: Readonly<Record<CapabilityBit, boolean>>;
  readonly deployment: Readonly<{ bits: readonly CapabilityBit[]; processes: readonly BitProcessRole[]; count: number }>;
  readonly storage: StoragePort;
  readonly clock: 'logical' | 'injected';
  readonly sandboxTier: 'S0' | 'S1' | 'S2' | 'S3' | 'S4';
  readonly sandboxAdmission: Readonly<SandboxTierAdmission> | null;
  readonly state: 'created' | 'ready' | 'closed';
  ready(): Promise<Readonly<Record<CapabilityBit, boolean>>>;
  close(): Promise<boolean>;
  assertEcho(provided: unknown): Readonly<Record<CapabilityBit, boolean>>;
}

export interface NodeTlsMaterial {
  readonly key: string;
  readonly cert: string;
  readonly ca: string | null;
}

export interface NodeHttpServer {
  readonly server: import('node:http').Server | import('node:https').Server;
  listen(): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
  closeNow(): Promise<void>;
}

export interface ServeArgs {
  readonly config: string | null;
  readonly overrides: Readonly<Record<string, string>>;
}

export interface ServeOptions {
  readonly host: string;
  readonly port: number;
  readonly shutdownTimeoutMs: number;
  readonly file: string | null;
  readonly tls: Readonly<{ key: string; cert: string; ca: string | null }> | null;
  readonly cors: Readonly<{ origins: readonly string[] }> | null;
}
