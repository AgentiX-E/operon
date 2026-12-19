// @agentix-e/operon-node -- error vocabulary.
//
// Node errors name assembly and capability mistakes; storage refusals carry
// the closed `E_STORAGE_*` codes defined in @agentix-e/operon-specs so a host
// can branch on one vocabulary across every StoragePort implementation.

import { STORAGE_ERRORS } from '@agentix-e/operon-specs';

export const NODE_ERRORS = Object.freeze({
  CAPABILITY_UNKNOWN: 'E_CAPABILITY_UNKNOWN',
  CAPABILITY_MISSING: 'E_CAPABILITY_MISSING',
  CAPABILITY_PROFILE_UNKNOWN: 'E_CAPABILITY_PROFILE_UNKNOWN',
  ASSEMBLY_SCHEMA: 'E_NODE_ASSEMBLY_SCHEMA',
  STORAGE_PORT: 'E_NODE_STORAGE_PORT',
  STOPPED: 'E_NODE_STOPPED',
  JOB_INVALID: 'E_NODE_JOB_INVALID',
});

export class NodeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'NodeError';
    this.code = code;
    this.details = details;
  }
}

export class StorageError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.details = details;
  }
}

export const STORAGE_ERROR_CODES = STORAGE_ERRORS;
