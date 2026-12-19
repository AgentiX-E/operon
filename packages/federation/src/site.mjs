// Home and mirror sites.
//
// A site owns a log of immutable references. The epoch fence is decided inside
// the state machine (`epoch < maxEpoch`) rather than by a client flag, so a
// demoted home is refused by the log itself even if it believes it is still
// primary. Mirrors accept references only in the order the home committed
// them; a duplicate delivery of the same reference folds instead of applying
// twice, and a different reference at an occupied lsn is a conflict.

import { FederationError, FEDERATION_ERRORS } from './errors.mjs';
import { hash } from './hash.mjs';
import { createReference, verifyReference } from './reference.mjs';

export const SITE_ROLES = Object.freeze(['home', 'mirror']);
export const SITE_CONTRACT = Object.freeze(['read', 'append', 'accept', 'entries', 'assumeHome', 'assumeMirror']);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code, message, details = {}) => new FederationError(code, message, details);

export function createSite(options = {}) {
  if (!isPlainObject(options)) throw fail(FEDERATION_ERRORS.SCHEMA, 'site options must be an object');
  const epoch = options.epoch ?? 1;
  const role = options.role ?? 'home';
  if (!Number.isInteger(epoch) || epoch < 1) throw fail(FEDERATION_ERRORS.SCHEMA, 'epoch must be a positive integer', { epoch });
  if (!SITE_ROLES.includes(role)) throw fail(FEDERATION_ERRORS.SCHEMA, `role must be one of ${SITE_ROLES.join(', ')}`, { role });
  const state = { role, epoch, maxEpoch: epoch, entries: [] };
  const snapshot = () => Object.freeze({
    role: state.role,
    epoch: state.epoch,
    maxEpoch: state.maxEpoch,
    lsn: state.entries.length,
  });

  return Object.freeze({
    read: snapshot,

    append(content) {
      if (state.epoch < state.maxEpoch) {
        throw fail(FEDERATION_ERRORS.EPOCH_FENCED, `site epoch ${state.epoch} is fenced by ${state.maxEpoch}`, {
          epoch: state.epoch,
          maxEpoch: state.maxEpoch,
        });
      }
      if (state.role !== 'home') throw fail(FEDERATION_ERRORS.NOT_HOME, 'only the home site accepts writes', { role: state.role });
      const reference = createReference({ epoch: state.epoch, lsn: state.entries.length + 1, content });
      state.entries.push({ reference, content });
      return reference;
    },

    accept(reference, content) {
      const verified = verifyReference(reference);
      if (hash(content) !== verified.contentDigest) {
        throw fail(FEDERATION_ERRORS.REFERENCE_INVALID, 'content does not match the reference contentDigest', { lsn: verified.lsn });
      }
      if (verified.epoch < state.maxEpoch) {
        throw fail(FEDERATION_ERRORS.EPOCH_FENCED, `reference epoch ${verified.epoch} is fenced by ${state.maxEpoch}`, {
          epoch: verified.epoch,
          maxEpoch: state.maxEpoch,
        });
      }
      if (state.role !== 'mirror') {
        throw fail(FEDERATION_ERRORS.NOT_MIRROR, 'only the mirror site accepts replicated references', { role: state.role });
      }
      const existing = state.entries[verified.lsn - 1];
      if (existing !== undefined) {
        if (existing.reference.contentDigest === verified.contentDigest) {
          return Object.freeze({ applied: false, duplicate: true, lsn: verified.lsn, watermark: state.entries.length });
        }
        throw fail(FEDERATION_ERRORS.REPLICATION_CONFLICT, `lsn ${verified.lsn} already holds different content`, { lsn: verified.lsn });
      }
      if (verified.lsn !== state.entries.length + 1) {
        throw fail(FEDERATION_ERRORS.SEQUENCE, `expected lsn ${state.entries.length + 1} but received ${verified.lsn}`, {
          expected: state.entries.length + 1,
          actual: verified.lsn,
        });
      }
      state.entries.push({ reference: verified, content });
      if (verified.epoch > state.epoch) state.epoch = verified.epoch;
      return Object.freeze({ applied: true, duplicate: false, lsn: verified.lsn, watermark: state.entries.length });
    },

    entries() {
      return Object.freeze(state.entries.map((entry) => Object.freeze({ reference: entry.reference, content: entry.content })));
    },

    assumeHome(nextEpoch) {
      if (!Number.isInteger(nextEpoch) || nextEpoch < state.epoch) {
        throw fail(FEDERATION_ERRORS.PROMOTION, `home epoch must be an integer not below ${state.epoch}`, {
          epoch: nextEpoch,
          current: state.epoch,
        });
      }
      state.role = 'home';
      state.epoch = nextEpoch;
      state.maxEpoch = Math.max(state.maxEpoch, nextEpoch);
      return snapshot();
    },

    assumeMirror(nextMaxEpoch) {
      if (!Number.isInteger(nextMaxEpoch) || nextMaxEpoch < state.maxEpoch) {
        throw fail(FEDERATION_ERRORS.PROMOTION, `mirror fence must be an integer not below ${state.maxEpoch}`, {
          maxEpoch: nextMaxEpoch,
          current: state.maxEpoch,
        });
      }
      state.role = 'mirror';
      state.maxEpoch = nextMaxEpoch;
      return snapshot();
    },
  });
}
