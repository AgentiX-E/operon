// Host-pushed workflow run state over the nine-method StoragePort seam.
//
// The engine keeps no authoritative run state in process memory. A host
// (`operon-node`, `operon-cluster`, `operon-federation` or any StoragePort
// implementation) owns durability, fencing and compare-and-set; this module
// validates the serializable snapshot, appends it through the injected port
// and folds the latest snapshot for a run back out of the log. The snapshot
// body is JSON-only so every host can store it without a codec.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import type { StoragePort } from '@agentix-e/operon-specs';
import { toPosition } from './position.js';

export const HOST_STATE_SCHEMA = 'operon.workflow.host-snapshot/v1';
export const HOST_STATE_DEFAULTS = Object.freeze({ owner: 'workflow-host', maxSnapshotBytes: 1048576 });

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SNAPSHOT_KEYS = new Set([
  'schema', 'runId', 'kind', 'definitionDigest', 'status', 'step', 'state', 'output',
]);
const OPTION_KEYS = new Set(['owner', 'maxSnapshotBytes']);
const SAVE_KEYS = new Set(['epoch', 'expectedPosition', 'idempotencyKey']);
const SNAPSHOT_KINDS = new Set(['program', 'arazzo']);

export type HostStatePort = Pick<StoragePort, 'append' | 'read' | 'position' | 'fence'>;

export interface HostRunSnapshot {
  readonly schema: typeof HOST_STATE_SCHEMA;
  readonly runId: string;
  readonly kind: 'program' | 'arazzo';
  readonly definitionDigest: string;
  readonly status: string;
  readonly step: number;
  readonly state: Readonly<Record<string, unknown>>;
  readonly output: unknown;
}

export interface StoredHostSnapshot {
  readonly snapshot: HostRunSnapshot;
  readonly position: number;
  readonly digest: string;
}

export interface HostStateOptions {
  readonly owner?: string | undefined;
  readonly maxSnapshotBytes?: number | undefined;
}

export interface HostSaveOptions {
  readonly epoch?: number | undefined;
  readonly expectedPosition?: number | null | undefined;
  readonly idempotencyKey?: string | undefined;
}

export interface HostSaveReceipt {
  readonly position: number;
  readonly digest: string;
  readonly replayed: boolean;
}

export interface HostStateStore {
  readonly owner: string;
  save(snapshot: HostRunSnapshot, options?: HostSaveOptions): Promise<HostSaveReceipt>;
  load(runId: string): Promise<StoredHostSnapshot | null>;
  fence(epoch: number): Promise<{ readonly owner: string; readonly epoch: number; readonly fenced: boolean }>;
  position(): Promise<{ readonly position: number; readonly committedPosition: number; readonly appliedPosition: number; readonly epoch: number }>;
}

function invalid(message: string, details: Record<string, unknown> = {}): WorkflowError {
  return new WorkflowError(WORKFLOW_ERRORS.HOST_STATE_INVALID, message, details);
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value);
}

function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (isPlain(value)) return Object.values(value).every(isJsonValue);
  return false;
}

function validateSnapshot(raw: unknown, maxBytes: number): HostRunSnapshot {
  if (!isPlain(raw)) throw invalid('host snapshot must be an object');
  for (const key of Object.keys(raw)) {
    if (!SNAPSHOT_KEYS.has(key)) throw invalid(`unknown host snapshot field ${key}`);
  }
  if (raw.schema !== HOST_STATE_SCHEMA) throw invalid(`host snapshot schema must be ${HOST_STATE_SCHEMA}`);
  if (!isSafeId(raw.runId)) throw invalid('host snapshot runId must be 1..128 safe characters');
  if (typeof raw.kind !== 'string' || !SNAPSHOT_KINDS.has(raw.kind)) {
    throw invalid('host snapshot kind must be program or arazzo');
  }
  if (typeof raw.definitionDigest !== 'string' || raw.definitionDigest.length === 0) {
    throw invalid('host snapshot definitionDigest must be a non-empty string');
  }
  if (typeof raw.status !== 'string' || !SAFE_ID.test(raw.status)) {
    throw invalid('host snapshot status must be 1..128 safe characters');
  }
  if (!Number.isInteger(raw.step) || (raw.step as number) < 0) {
    throw invalid('host snapshot step must be a non-negative integer');
  }
  if (!isPlain(raw.state)) throw invalid('host snapshot state must be an object');
  const output = raw.output === undefined ? null : raw.output;
  const candidate: Record<string, unknown> = {
    schema: HOST_STATE_SCHEMA,
    runId: raw.runId,
    kind: raw.kind,
    definitionDigest: raw.definitionDigest,
    status: raw.status,
    step: raw.step,
    state: raw.state,
    output,
  };
  if (!isJsonValue(candidate)) throw invalid('host snapshot must contain only JSON values');
  const encoded = JSON.stringify(candidate);
  if (encoded.length > maxBytes) throw invalid(`host snapshot exceeds ${maxBytes} bytes`, { maxBytes });
  const snapshot: HostRunSnapshot = Object.freeze({
    schema: HOST_STATE_SCHEMA,
    runId: raw.runId,
    kind: raw.kind as HostRunSnapshot['kind'],
    definitionDigest: raw.definitionDigest,
    status: raw.status,
    step: raw.step as number,
    state: Object.freeze({ ...(raw.state as Record<string, unknown>) }),
    output,
  });
  return snapshot;
}

function storageCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

function mapStorageError(error: unknown): WorkflowError {
  const code = storageCode(error);
  if (code === 'E_STORAGE_POSITION_CONFLICT') {
    return new WorkflowError(WORKFLOW_ERRORS.HOST_STATE_CONFLICT, 'host state append conflicted with the current position', { cause: code });
  }
  if (code === 'E_STORAGE_EPOCH_FENCED') {
    return new WorkflowError(WORKFLOW_ERRORS.EPOCH_FENCED, 'host state writer epoch is fenced', { cause: code });
  }
  const message = error instanceof Error ? error.message : String(error);
  return invalid(`host state append failed: ${message}`, { cause: code });
}

export function createHostStateStore(port: unknown, options: HostStateOptions = {}): HostStateStore {
  if (!isPlain(port)) throw invalid('host storage port must be an object');
  for (const method of ['append', 'read', 'position', 'fence']) {
    if (typeof (port as Record<string, unknown>)[method] !== 'function') {
      throw invalid(`host storage port must provide ${method}()`);
    }
  }
  if (!isPlain(options)) throw invalid('host state options must be an object');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.has(key)) throw invalid(`unknown host state option ${key}`);
  }
  const owner = options.owner === undefined ? HOST_STATE_DEFAULTS.owner : options.owner;
  if (!isSafeId(owner)) throw invalid('host state owner must be 1..128 safe characters');
  const rawMaxSnapshotBytes = options.maxSnapshotBytes === undefined
    ? HOST_STATE_DEFAULTS.maxSnapshotBytes
    : options.maxSnapshotBytes;
  if (typeof rawMaxSnapshotBytes !== 'number' || !Number.isInteger(rawMaxSnapshotBytes)
    || rawMaxSnapshotBytes < 256 || rawMaxSnapshotBytes > 16777216) {
    throw invalid('host state maxSnapshotBytes must be an integer between 256 and 16777216');
  }
  const maxSnapshotBytes = rawMaxSnapshotBytes;
  const storage = port as HostStatePort;
  let currentEpoch = 0;

  return {
    owner,
    async save(snapshot, saveOptions = {}) {
      if (!isPlain(saveOptions)) throw invalid('host save options must be an object');
      for (const key of Object.keys(saveOptions)) {
        if (!SAVE_KEYS.has(key)) throw invalid(`unknown host save option ${key}`);
      }
      const normalized = validateSnapshot(snapshot, maxSnapshotBytes);
      const rawEpoch = saveOptions.epoch === undefined ? currentEpoch : saveOptions.epoch;
      if (typeof rawEpoch !== 'number' || !Number.isInteger(rawEpoch) || rawEpoch < 0) {
        throw invalid('host save epoch must be a non-negative integer');
      }
      const epoch = rawEpoch;
      const rawPosition = saveOptions.expectedPosition === undefined ? null : saveOptions.expectedPosition;
      if (rawPosition !== null && (typeof rawPosition !== 'number' || !Number.isInteger(rawPosition) || rawPosition < 0)) {
        throw invalid('host save expectedPosition must be null or a non-negative integer');
      }
      const expectedPosition = rawPosition;
      const idempotencyKey = saveOptions.idempotencyKey;
      if (idempotencyKey !== undefined && !isSafeId(idempotencyKey)) {
        throw invalid('host save idempotencyKey must be 1..128 safe characters');
      }
      try {
        const receipt = await storage.append({
          epoch,
          expectedPosition: expectedPosition === null ? null : toPosition(expectedPosition),
          ...(idempotencyKey === undefined ? {} : { idempotency: { key: idempotencyKey, scope: 'content' as const } }),
          body: normalized,
        });
        return Object.freeze({
          position: receipt.position as unknown as number,
          digest: receipt.digest,
          replayed: receipt.replayed,
        });
      } catch (error) {
        throw mapStorageError(error);
      }
    },
    async load(runId) {
      if (!isSafeId(runId)) throw invalid('host state runId must be 1..128 safe characters');
      let result;
      try {
        result = await storage.read({ after: toPosition(0) });
      } catch (error) {
        throw mapStorageError(error);
      }
      let latest: StoredHostSnapshot | null = null;
      for (const record of result.records) {
        const body = record.body as unknown;
        if (!isPlain(body) || body.schema !== HOST_STATE_SCHEMA || body.runId !== runId) continue;
        latest = Object.freeze({
          snapshot: validateSnapshot(body, maxSnapshotBytes),
          position: record.position as unknown as number,
          digest: record.digest,
        });
      }
      return latest;
    },
    async fence(epoch) {
      if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) {
        throw invalid('host state epoch must be a non-negative integer');
      }
      const result = await storage.fence({ owner, epoch });
      if (result.epoch > currentEpoch) currentEpoch = result.epoch;
      return Object.freeze({ owner: result.owner, epoch: result.epoch, fenced: result.fenced });
    },
    async position() {
      const report = await storage.position();
      return Object.freeze({
        position: report.position as unknown as number,
        committedPosition: report.committedPosition as unknown as number,
        appliedPosition: report.appliedPosition as unknown as number,
        epoch: report.epoch,
      });
    },
  };
}
