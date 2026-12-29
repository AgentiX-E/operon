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
  SANDBOX_TIER: 'E_NODE_SANDBOX_TIER',
  STOPPED: 'E_NODE_STOPPED',
  JOB_INVALID: 'E_NODE_JOB_INVALID',
  CONFIG: 'E_NODE_CONFIG',
  REQUEST_INVALID: 'E_NODE_REQUEST_INVALID',
  ROUTE_UNKNOWN: 'E_NODE_ROUTE_UNKNOWN',
  DELEGATE_INPUT: 'E_NODE_DELEGATE_INPUT',
  DELEGATE_RESULT: 'E_NODE_DELEGATE_RESULT',
  DELEGATE_FAILED: 'E_NODE_DELEGATE_FAILED',
  DELEGATE_STORAGE: 'E_NODE_DELEGATE_STORAGE',
  DELEGATE_RECORD: 'E_NODE_DELEGATE_RECORD',
  DELEGATE_UNWIRED: 'E_NODE_DELEGATE_UNWIRED',
  MEMORY_UNWIRED: 'E_NODE_MEMORY_UNWIRED',
  MEMORY_INPUT: 'E_NODE_MEMORY_INPUT',
  MEMORY_FAILED: 'E_NODE_MEMORY_FAILED',
  METHOD_NOT_ALLOWED: 'E_NODE_METHOD_NOT_ALLOWED',
  INTERNAL: 'E_NODE_INTERNAL',
  PACKAGE_PLANE_INVALID: 'E_NODE_PACKAGE_PLANE_INVALID',
  PACKAGE_RESOLVE: 'E_NODE_PACKAGE_RESOLVE',
  SUPPLY_CHAIN_INVALID: 'E_NODE_SUPPLY_CHAIN_INVALID',
  GIT_CONFIG_INVALID: 'E_NODE_GIT_CONFIG_INVALID',
  GIT_TOOL_DENIED: 'E_NODE_GIT_TOOL_DENIED',
  CALLBACK_INVALID: 'E_NODE_CALLBACK_INVALID',
  CALLBACK_SIGNATURE: 'E_NODE_CALLBACK_SIGNATURE',
  CALLBACK_CONFLICT: 'E_NODE_CALLBACK_CONFLICT',
  CALLBACK_UNWIRED: 'E_NODE_CALLBACK_UNWIRED',
  SKILL_IMPORT_INPUT: 'E_NODE_SKILL_IMPORT_INPUT',
  SKILL_IMPORT_SOURCE: 'E_NODE_SKILL_IMPORT_SOURCE',
  SKILL_WORKFLOW_INPUT: 'E_NODE_SKILL_WORKFLOW_INPUT',
  SKILL_WORKFLOW_READONLY: 'E_NODE_SKILL_WORKFLOW_READONLY',
  SKILL_WORKFLOW_AUDIT: 'E_NODE_SKILL_WORKFLOW_AUDIT',
  SKILL_WORKFLOW_PR: 'E_NODE_SKILL_WORKFLOW_PR',
  SKILL_EVOLUTION_INPUT: 'E_NODE_SKILL_EVOLUTION_INPUT',
  SKILL_EVOLUTION_STATE: 'E_NODE_SKILL_EVOLUTION_STATE',
} as const);

export class NodeError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'NodeError';
    this.code = code;
    this.details = details;
  }
}

export class StorageError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.details = details;
  }
}

export const STORAGE_ERROR_CODES = STORAGE_ERRORS;
