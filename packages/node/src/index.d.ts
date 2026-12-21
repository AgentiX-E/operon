// @agentix-e/operon-node -- type declarations.

import type {
  StoragePort, StorageRequest, StorageReceipt, ReadRequest, ReadResult,
  PositionReport, FoldRequest, FoldResult, CheckpointRequest, CheckpointResult,
  FenceRequest, FenceResult, MirrorRequest, MirrorResult, ViewRequest,
  ViewResult, PromoteRequest, PromoteResult, JsonValue,
} from '@agentix-e/operon-specs';

export {
  STORAGE_METHODS, STORAGE_ERRORS, STORAGE_IDEMPOTENCY_SCOPES,
} from '@agentix-e/operon-specs';

export const NODE_ERRORS: Readonly<{
  CAPABILITY_UNKNOWN: 'E_CAPABILITY_UNKNOWN';
  CAPABILITY_MISSING: 'E_CAPABILITY_MISSING';
  CAPABILITY_PROFILE_UNKNOWN: 'E_CAPABILITY_PROFILE_UNKNOWN';
  ASSEMBLY_SCHEMA: 'E_NODE_ASSEMBLY_SCHEMA';
  STORAGE_PORT: 'E_NODE_STORAGE_PORT';
  STOPPED: 'E_NODE_STOPPED';
  JOB_INVALID: 'E_NODE_JOB_INVALID';
  CONFIG: 'E_NODE_CONFIG';
  REQUEST_INVALID: 'E_NODE_REQUEST_INVALID';
  ROUTE_UNKNOWN: 'E_NODE_ROUTE_UNKNOWN';
  METHOD_NOT_ALLOWED: 'E_NODE_METHOD_NOT_ALLOWED';
  INTERNAL: 'E_NODE_INTERNAL';
}>;

export class NodeError extends Error {
  constructor(code: string, message: string, details?: Record<string, unknown>);
  readonly code: string;
  readonly details: Record<string, unknown>;
}

export class StorageError extends Error {
  constructor(code: string, message: string, details?: Record<string, unknown>);
  readonly code: string;
  readonly details: Record<string, unknown>;
}

export const STORAGE_ERROR_CODES: Readonly<Record<string, string>>;

export function canonical(value: unknown): string;
export function hash(value: unknown): string;

export type CapabilityBit = 'agent' | 'gateway' | 'sandbox' | 'skills';
export const CAPABILITY_BITS: readonly CapabilityBit[];
export interface ProcessRole {
  readonly role: string;
  readonly bin: string;
  readonly processes: number;
}
export interface BitProcessRole extends ProcessRole {
  readonly bit: CapabilityBit;
}
export const PROFILES: Readonly<Record<'core' | 'memory' | 'full', readonly CapabilityBit[]>>;
export const PROCESS_ROLES: Readonly<Record<CapabilityBit, readonly ProcessRole[]>>;
export const BASE_BINS: readonly ProcessRole[];
export const CLOCKS: readonly ['logical', 'injected'];
export const SANDBOX_TIERS: readonly ['S0', 'S1', 'S2', 'S3', 'S4'];

export function isBit(name: string): name is CapabilityBit;
export function processesUnder(bits: Iterable<CapabilityBit>): BitProcessRole[];
export function processCount(bits: Iterable<CapabilityBit>): number;
export interface Deployment {
  readonly bits: readonly CapabilityBit[];
  readonly processes: readonly BitProcessRole[];
  readonly count: number;
  readonly declared?: readonly string[];
  readonly off?: readonly CapabilityBit[];
}
export function resolveCapabilities(
  input?: string | Partial<Record<CapabilityBit, boolean>> | null,
  options?: { defaultProfile?: string },
): Deployment;
export function capabilityEcho(bits: Iterable<CapabilityBit>): Readonly<Record<CapabilityBit, boolean>>;
export function assertEcho(echo: unknown): Readonly<Record<CapabilityBit, boolean>>;
export function ambiguousBins(roles?: Readonly<Record<string, readonly { bin: string }[]>>): Array<{ bin: string; bits: string[] }>;
export function allBins(): Array<ProcessRole & { bit: CapabilityBit | null }>;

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
export function createNodeStorage(options?: NodeStorageOptions): NodeStorage;

export function validateStoragePort(storage: unknown): StoragePort;

export interface AssemblyOptions {
  capabilities?: string | Partial<Record<CapabilityBit, boolean>> | null;
  storage: StoragePort;
  clock?: 'logical' | 'injected';
  sandboxTier?: 'S0' | 'S1' | 'S2' | 'S3' | 'S4';
  onReady?: (info: { capabilities: Readonly<Record<CapabilityBit, boolean>>; clock: string; sandboxTier: string }) => void | Promise<void>;
  onClose?: () => void | Promise<void>;
}

export interface OperonAssembly {
  readonly capabilities: Readonly<Record<CapabilityBit, boolean>>;
  readonly deployment: Readonly<{ bits: readonly CapabilityBit[]; processes: readonly BitProcessRole[]; count: number }>;
  readonly storage: StoragePort;
  readonly clock: 'logical' | 'injected';
  readonly sandboxTier: 'S0' | 'S1' | 'S2' | 'S3' | 'S4';
  readonly state: 'created' | 'ready' | 'closed';
  ready(): Promise<Readonly<Record<CapabilityBit, boolean>>>;
  close(): Promise<boolean>;
  assertEcho(provided: unknown): Readonly<Record<CapabilityBit, boolean>>;
}
export function createAssembly(options?: AssemblyOptions): OperonAssembly;

export const NODE_HTTP_DEFAULTS: Readonly<{ host: string; port: number; maxBodyBytes: number }>;
export const NODE_HTTP_ROUTES: readonly string[];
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
export function createNodeServer(options?: {
  storage: Pick<NodeStorage, 'position' | 'append'>;
  host?: string;
  port?: number;
  tls?: Partial<NodeTlsMaterial> | null;
  maxBodyBytes?: number;
}): NodeHttpServer;

export const SERVE_DEFAULTS: Readonly<{ host: string; port: number; shutdownTimeoutMs: number; file: string | null }>;
export const SERVE_SIGNALS: readonly ['SIGTERM', 'SIGINT'];
export interface ServeArgs {
  readonly config: string | null;
  readonly overrides: Readonly<Record<string, string>>;
}
export function parseServeArgs(argv?: readonly string[]): ServeArgs;
export function loadServeConfig(path: string): Record<string, unknown>;
export interface ServeOptions {
  readonly host: string;
  readonly port: number;
  readonly shutdownTimeoutMs: number;
  readonly file: string | null;
  readonly tls: Readonly<{ key: string; cert: string; ca: string | null }> | null;
}
export function resolveServeOptions(input?: {
  overrides?: Record<string, string>;
  env?: Record<string, string | undefined>;
  file?: Record<string, unknown> | null;
}): ServeOptions;
export function loadTlsMaterial(tls?: { key?: string; cert?: string; ca?: string | null } | null): NodeTlsMaterial | null;
export function startServe(input?: {
  service: string;
  server: Pick<NodeHttpServer, 'listen' | 'close' | 'closeNow'>;
  options: Pick<ServeOptions, 'shutdownTimeoutMs'>;
  signals?: Pick<NodeJS.Process, 'on' | 'off'>;
  stdout?: Pick<NodeJS.WritableStream, 'write'>;
}): Promise<{
  readonly service: string;
  readonly address: { host: string; port: number; url: string };
  readonly stopped: Promise<Readonly<{ signal: string; forced: boolean }>>;
}>;
