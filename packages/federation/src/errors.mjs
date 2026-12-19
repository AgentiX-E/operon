// @agentix-e/operon-federation -- error vocabulary.
//
// Every refusal carries one closed code: the home/mirror role split, the epoch
// fence that outlives a promotion, reference integrity, replication ordering
// and the cross-DC decision parity check.

export const FEDERATION_ERRORS = Object.freeze({
  REFERENCE_INVALID: 'E_FEDERATION_REFERENCE_INVALID',
  NOT_HOME: 'E_FEDERATION_NOT_HOME',
  NOT_MIRROR: 'E_FEDERATION_NOT_MIRROR',
  EPOCH_FENCED: 'E_FEDERATION_EPOCH_FENCED',
  PROMOTION: 'E_FEDERATION_PROMOTION',
  REPLICATION_CONFLICT: 'E_FEDERATION_REPLICATION_CONFLICT',
  SEQUENCE: 'E_FEDERATION_SEQUENCE',
  PARITY: 'E_FEDERATION_PARITY',
  SCHEMA: 'E_FEDERATION_SCHEMA',
  JOB_INVALID: 'E_FEDERATION_JOB_INVALID',
});

export class FederationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'FederationError';
    this.code = code;
    this.details = details;
  }
}
